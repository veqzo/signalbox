import path from "node:path";
import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookContext,
  PluginTurnOutcome,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { guardSettings } from "./shared/settings.ts";
import { readHandoffOptions, readStatus, refreshStatus, sendTest } from "./shared/rpc.ts";
import { Guard, policySettings, type ExecFn, type FetchFn, type Settings } from "./server/guard.ts";
import {
  DELEGATION_META,
  PERMISSION_CHECK_DELAY_MS,
  ParentReports,
  PermissionFollowUps,
  isForwardableMetadata,
  recoverForwardedDelegation,
  terminalMessage,
} from "./server/delegation.ts";
import { HANDOFF_META, HandoffManager } from "./server/handoff.ts";
import { createNotifier, type Alert } from "./server/notify.ts";
import { createEventLog, extractRoutingLabels, type EventLog, type RoutingLabels } from "./server/event-log.ts";
import {
  READ_ONLY_META,
  extractShellCommand,
  implementerPermissionDecision,
  isShellRequest,
  readOnlyPermissionDecision,
  withReadOnlyFlag,
} from "./server/readonly.ts";
import { routerPermissionDecision } from "./server/router-permissions.ts";
import { openCodeLaunchError, pinOpenCodeApproval } from "./server/opencode-launch.ts";
import { ROUTING_REASON_META } from "./server/routing-guard.ts";
import {
  CLAUDE,
  GEMINI,
  OPENCODE,
  decide,
  isOpenCodeGoModel,
  mergeAgentConfig,
  overCap,
  pollWindowMs,
} from "./server/policy.ts";
import {
  ROLE_META,
  matchProfile,
  roleOfProfileId,
  type ProfileLike,
  type ProfileMatchConfig,
  type Role,
} from "./server/roles.ts";
import { isLimitMessage, markLimited } from "./server/usage.ts";
import { defaultPaseoHome, migrateHostSettingsFile } from "./server/settings-migration.ts";
import {
  checkWorkerBlock,
  readWorkspaceRepo,
  readWorkspaceShellContext,
} from "./server/workspace-context.ts";
import { createUsagePoller } from "./server/usage-polling.ts";
import { createOpenGuard } from "./server/open-guard.ts";
import { createPermissionTracker } from "./server/permission-tracking.ts";
import { buildHandoffOptions } from "./server/handoff-options.ts";
import { registerAntigravityUsageSource } from "./server/usage-sources.ts";

const META = {
  model: "agent-policy.model",
  fallbackFrom: "agent-policy.fallbackFrom",
  reason: "agent-policy.reason",
  profile: "agent-policy.profile",
} as const;
const NAMES: Record<string, string> = { [GEMINI]: "Antigravity", [CLAUDE]: "Claude", [OPENCODE]: "OpenCode Go" };

/** Limit messages are the whole reply. Long text only quotes one, e.g. while editing this plugin. */
const MAX_LIMIT_TEXT = 400;

export default function contribute(
  server: PluginServerContext,
  deps?: {
    exec?: ExecFn;
    fetch?: FetchFn;
    openCodeApiKey?: string;
    now?: () => number;
    paseoHome?: string;
    host?: string;
    permissionCheckDelayMs?: number;
    eventLog?: EventLog;
  },
) {
  try {
    migrateHostSettingsFile(deps?.paseoHome);
  } catch (error) {
    console.warn(
      "[agent-policy] settings migration failed:",
      error instanceof Error ? error.message : String(error),
    );
  }
  const settings = server.registerSettings(guardSettings);
  const clock = deps?.now ?? Date.now;
  const nowDate = () => new Date(clock());
  const guard = new Guard(deps?.exec, clock, {
    fetch: deps?.fetch,
    openCodeApiKey: deps?.openCodeApiKey,
  });
  const handoff = new HandoffManager({ now: clock });
  const optedInAgents = new Map<string, string>();
  const activeDelegationTurns = new Set<string>();
  const parentReports = new ParentReports();
  const permissionFollowUps = new PermissionFollowUps(
    deps?.permissionCheckDelayMs ?? PERMISSION_CHECK_DELAY_MS,
    parentReports,
  );
  const paseoHome = deps?.paseoHome ?? defaultPaseoHome();
  const pluginSettingsDir = path.join(paseoHome, "plugin-settings", "agent-policy");
  const eventLog =
    deps?.eventLog ??
    createEventLog({
      dir: pluginSettingsDir,
      host: deps?.host,
      now: clock,
    });
  const agentLabels = new Map<string, RoutingLabels>();
  const agentRuns = new Map<
    string,
    {
      startedAt: number;
      turns: number;
      finalState?: string;
      openCodeStart?: { fiveHourPct: number | null; weeklyPct: number | null; monthlyPct?: number | null };
    }
  >();
  const labelsFor = (agentId: string | undefined, metadata?: Readonly<Record<string, unknown>>): RoutingLabels | undefined =>
    extractRoutingLabels(
      metadata,
      agentId ? (agentLabels.get(agentId) as Readonly<Record<string, unknown>> | undefined) : undefined,
    );
  const permissionTracker = createPermissionTracker(eventLog, labelsFor);

  const notifier = createNotifier(server, clock, {
    stateFile: path.join(pluginSettingsDir, "cap-state.json"),
    onDeliver: (alert, delivery) => {
      eventLog.write({
        type: "notification",
        ...(alert.agentId ? { agentId: alert.agentId } : {}),
        ...(alert.agentId && agentLabels.get(alert.agentId) ? { labels: agentLabels.get(alert.agentId) } : {}),
        title: alert.title,
        body: alert.body,
        key: alert.key,
        priority: alert.priority,
        tags: alert.tags,
        push: delivery.push,
        ntfy: delivery.ntfy,
      });
    },
  });
  let current: Settings | null = null;
  let lastPaseo: PluginHandlerContext["paseo"] | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const rememberPaseo = (paseo: PluginHandlerContext["paseo"]) => {
    lastPaseo = paseo;
  };

  const notify = (alert: Alert) => {
    if (!current || disposed) return;
    void notifier.send(alert, current.ntfy);
  };

  const stopTimer = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  const startTimer = (values: Settings) => {
    if (disposed) return;
    stopTimer();
    timer = setInterval(() => {
      if (current && !disposed) void pollAll(current);
    }, values.pollSeconds * 1000);
    timer.unref?.();
  };

  const { openCodeUsageSnapshot, announceCaps, pollClaudeLogged, pollOpenCodeGoLogged, pollGemini, pollAll } =
    createUsagePoller({
      guard,
      eventLog,
      notifier,
      notify,
      clock,
      nowDate,
      agentLabels,
      providerNames: NAMES,
      isDisposed: () => disposed,
      getLastPaseo: () => lastPaseo,
    });

  const apply = (values: Settings) => {
    if (disposed) return;
    const previous = current;
    current = values;
    if (!previous || previous.pollSeconds !== values.pollSeconds || !timer) {
      startTimer(values);
    }
    if (
      values.providerMode !== "claude-only" &&
      !guard.authBlocked &&
      (!previous || previous.geminiUsageGroups !== values.geminiUsageGroups || previous.providerMode === "claude-only")
    ) {
      void pollGemini(values);
    }
  };

  const unsubscribe = settings.subscribe((state) => {
    if (state.status === "ready") apply(state.values);
    else console.warn("[agent-policy] settings are invalid; the guard keeps its last valid settings");
  });
  void settings.read().then((state) => {
    if (state.status === "ready" && !current && !disposed) apply(state.values);
  });

  const values = async (): Promise<Settings> => {
    if (current) return current;
    const state = await settings.read();
    if (state.status !== "ready") throw new Error("Agent policy settings are invalid. Fix them in Settings.");
    apply(state.values);
    return state.values;
  };

  registerAntigravityUsageSource(server, {
    guard,
    loadSettings: values,
    nowDate,
    pollGemini,
  });

  server.addHook("agent.create.before", async ({ request: incoming }, { paseo }) => {
    rememberPaseo(paseo);
    const incomingLabels = extractRoutingLabels(incoming.metadata);
    const launchError = incoming.config.internal ? null : openCodeLaunchError(incoming.config);
    if (launchError) {
      eventLog.write({
        type: "create_agent",
        ...(incomingLabels ? { labels: incomingLabels } : {}),
        decision: "blocked",
        provider: incoming.config.provider,
        ...(incoming.config.model ? { model: incoming.config.model } : {}),
        reason: launchError,
      });
      throw new Error(launchError);
    }
    const request = { ...incoming, config: pinOpenCodeApproval(incoming.config) };
    const { [DELEGATION_META]: _callerDelegation, [META.model]: _callerModel, ...callerMetadata } = request.metadata ?? {};
    // Internal helpers (commit messages, titles) stay as configured.
    if (request.config.internal) {
      eventLog.write({
        type: "create_agent",
        ...(incomingLabels ? { labels: incomingLabels } : {}),
        decision: "allow",
        provider: request.config.provider,
        ...(request.config.model ? { model: request.config.model } : {}),
        internal: true,
      });
      return { ...request, metadata: withReadOnlyFlag(callerMetadata, {}) };
    }

    const daemonConfig = await paseo.config.get().catch(() => null);
    const profiles = daemonConfig?.config.agentProfiles ?? [];
    const matchedProfile = matchProfile(request.config, profiles);
    const fromAgentId = request.metadata?.[HANDOFF_META.fromAgentId];
    const handoffProfile = request.metadata?.[HANDOFF_META.profile];
    const isPendingHandoff =
      typeof fromAgentId === "string" &&
      handoff.isPendingFrom(fromAgentId) &&
      typeof handoffProfile === "string" &&
      (profiles.length === 0 || profiles.some((profile) => profile.id === handoffProfile));
    const role = matchedProfile
      ? roleOfProfileId(matchedProfile.id)
      : isPendingHandoff
        ? roleOfProfileId(handoffProfile)
        : "unknown";
    const profileId = matchedProfile?.id ?? (isPendingHandoff ? handoffProfile : null);
    // Always overwrite any role the caller sent.
    const baseMetadata: NonNullable<typeof request.metadata> = {
      ...callerMetadata,
      [ROLE_META]: role,
      ...(profileId ? { [META.profile]: profileId } : {}),
      ...(isPendingHandoff ? { [ROUTING_REASON_META]: "usage-handoff" } : {}),
    };

    const provider = request.config.provider;
    const isGoRequest = provider === OPENCODE && isOpenCodeGoModel(request.config.model);
    if (provider !== GEMINI && provider !== CLAUDE && !isGoRequest) {
      eventLog.write({
        type: "create_agent",
        ...(incomingLabels ? { labels: incomingLabels } : {}),
        decision: "allow",
        role,
        provider,
        ...(request.config.model ? { model: request.config.model } : {}),
        ...(profileId ? { profile: profileId } : {}),
        ...(isPendingHandoff ? { reason: "usage-handoff" } : {}),
      });
      return { ...request, metadata: withReadOnlyFlag(baseMetadata, request.config) };
    }
    const settingsNow = await values();
    const checkedAt = nowDate();
    const pollGeminiUpfront =
      !isGoRequest &&
      settingsNow.providerMode !== "claude-only" &&
      (!guard.gemini ||
        ((provider === GEMINI || settingsNow.providerMode === "antigravity-only") && guard.canRecheckAuth(checkedAt)));
    const pollClaudeUpfront =
      !isGoRequest && settingsNow.providerMode !== "antigravity-only" && guard.claudeStale(settingsNow, checkedAt);
    const pollOpenCodeUpfront = isGoRequest && guard.opencodeStale(settingsNow, checkedAt);
    const listOpenCodeModels =
      isGoRequest && typeof paseo.providers?.listModels === "function"
        ? paseo.providers
            .listModels("opencode", request.config.cwd ? { cwd: request.config.cwd } : undefined)
            .then((res) => res?.models)
            .catch(() => undefined)
        : Promise.resolve(undefined);
    const [, , , openCodeModels] = await Promise.all([
      pollClaudeUpfront ? pollClaudeLogged(paseo) : undefined,
      pollGeminiUpfront ? pollGemini(settingsNow) : undefined,
      pollOpenCodeUpfront ? pollOpenCodeGoLogged() : undefined,
      listOpenCodeModels,
    ]);
    if (
      !pollGeminiUpfront &&
      provider === CLAUDE &&
      settingsNow.providerMode === "auto" &&
      settingsNow.fallback.enabled
    ) {
      const afterClaude = nowDate();
      const claudeUsage = guard.snapshot(settingsNow, afterClaude).claude;
      const claudeOver = overCap(
        claudeUsage,
        settingsNow.caps.claude,
        afterClaude,
        pollWindowMs(settingsNow.pollSeconds),
      );
      if (claudeOver && guard.canRecheckAuth(afterClaude)) {
        await pollGemini(settingsNow);
      }
    }
    const now = nowDate();
    const decision = decide({
      config: request.config,
      role,
      profiles,
      settings: policySettings(settingsNow),
      ...guard.snapshot(settingsNow, now),
      openCodeModels,
      geminiSignedOut: guard.authBlocked,
      now,
    });
    announceCaps(settingsNow);
    const finalConfig = mergeAgentConfig(request.config, decision.config);
    // Reviewer profiles (plan mode, read-only system prompt) get the read-only flag on the final
    // config, so a reviewer falling back to reviewer-claude keeps it. Caller flags are dropped.
    const metadata: NonNullable<typeof request.metadata> = withReadOnlyFlag(baseMetadata, finalConfig);
    const replacement = handoff.replacementDelegation(request.metadata);
    if (replacement && isForwardableMetadata(metadata)) metadata[DELEGATION_META] = replacement;
    if (decision.config.model) metadata[META.model] = decision.config.model;
    const event = decision.event;
    if (event?.kind === "fallback") {
      metadata[META.fallbackFrom] = event.from;
      metadata[META.reason] = event.reason;
    }
    if (event?.kind === "model") {
      notify({
        title: finalConfig.provider === OPENCODE ? "OpenCode Go model replaced" : "Antigravity model replaced",
        body: event.from ? `Replaced ${event.from} with ${event.to}.` : `Set model to ${event.to}.`,
        key: `model:${event.from ?? "none"}:${event.to}`,
        cooldownMs: 0,
        priority: 3,
        tags: ["warning"],
      });
    }
    const decisionLabels = extractRoutingLabels(metadata);
    const decisionKind =
      event?.kind === "blocked"
        ? "blocked"
        : event?.kind === "fallback"
          ? "fallback"
          : event?.kind === "model"
            ? "model"
            : "allow";
    eventLog.write({
      type: "create_agent",
      ...(decisionLabels ? { labels: decisionLabels } : {}),
      decision: decisionKind,
      role,
      provider: finalConfig.provider,
      ...(finalConfig.model ? { model: finalConfig.model } : {}),
      ...(profileId ? { profile: profileId } : {}),
      ...(event?.kind === "fallback" ? { fromProvider: event.from, reason: event.reason } : {}),
      ...(event?.kind === "model" ? { fromModel: event.from } : {}),
      ...(event?.kind === "blocked" ? { reason: event.reason } : {}),
      ...(event?.kind !== "fallback" && event?.kind !== "blocked" && isPendingHandoff
        ? { reason: "usage-handoff" }
        : {}),
    });
    if (event?.kind === "blocked") {
      throw new Error(event.reason);
    }
    return {
      ...request,
      config: finalConfig,
      env: { ...request.env, ...decision.env },
      metadata,
    };
  });

  const openGuard = createOpenGuard({
    guard,
    handoff,
    eventLog,
    agentLabels,
    optedInAgents,
    profileMetaKey: META.profile,
    clock,
    getCurrentSettings: () => current,
    loadSettings: values,
    notify,
  });

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    rememberPaseo(paseo);
    return openGuard.handleOpenBefore(request, paseo);
  });

  server.addHook("workspace.create.before", async ({ request }, { paseo }) => {
    rememberPaseo(paseo);
    const callerId = request.callerAgentId;
    if (!callerId) return request;
    const reason = await checkWorkerBlock(callerId, "create_workspace", paseo);
    if (!reason) return request;
    if (!current) await values().catch(() => null);
    notify({
      title: "Blocked worker workspace creation",
      body: reason,
      key: `worker-guard:create-workspace:${callerId}`,
      cooldownMs: 0,
      priority: 4,
      tags: ["no_entry"],
      agentId: callerId,
    });
    throw new Error(reason);
  });

  // Read-only agents: answer every permission request at once so none waits for a human.
  // Implementer agents: auto-allow single `gh issue comment` commands so progress updates don't block on the parent.
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    rememberPaseo(paseo);
    const readOnly = agent.metadata[READ_ONLY_META] === true;
    const isRouter = !readOnly && agent.metadata[ROLE_META] === "router";
    const isImplementer = !readOnly && !isRouter && agent.metadata[ROLE_META] === "implementer";
    const rule = readOnly ? "read-only" : isRouter ? "router" : isImplementer ? "implementer" : "passthrough";
    const toolName = request.kind === "tool" ? request.name : undefined;
    const command = extractShellCommand(request);
    const pendingEntry = (pendingRule: string) => ({
      rule: pendingRule,
      kind: request.kind,
      ...(toolName ? { tool: toolName } : {}),
      ...(command ? { command } : {}),
    });
    if (!readOnly && !isRouter && !isImplementer) {
      permissionTracker.recordPending(request.id, pendingEntry(rule));
      return;
    }
    const followUp = agent.parentAgentId && !disposed
      ? permissionFollowUps.track(agent.id, request.id, agent.parentAgentId, paseo)
      : undefined;
    const delegation = followUp ? recoverForwardedDelegation(agent, optedInAgents, paseo) : null;
    // Paseo 0.20.0's OpenCode v2 shell requests lack structured command and cwd data.
    if (isImplementer && (agent.provider === OPENCODE || !isShellRequest(request))) {
      permissionTracker.recordPending(request.id, pendingEntry("passthrough"));
      if (followUp && (await delegation)) followUp.schedule();
      else followUp?.cancel();
      return;
    }
    const shellCtx = isShellRequest(request) ? await readWorkspaceShellContext(agent, paseo) : null;
    const workspaceDir = shellCtx?.workspaceDir ?? agent.cwd;
    const response = readOnly
      ? readOnlyPermissionDecision(request, {
          readOnly: true,
          checkCommand: shellCtx?.checkCommand ?? null,
          workspaceId: agent.workspaceId,
          workspaceDir,
        })
      : isRouter
        ? routerPermissionDecision(request, {
            router: true,
            workspaceDir,
            ownedAgentIds: openGuard.routerChildAgents.get(agent.id),
            ownedWorkspaceIds: openGuard.routerChildWorkspaces.get(agent.id),
          })
        : implementerPermissionDecision(request, { workspaceDir, repo: await readWorkspaceRepo(workspaceDir) });
    if (!response) {
      permissionTracker.recordPending(request.id, pendingEntry("passthrough"));
      if (followUp && (await delegation)) followUp.schedule();
      else followUp?.cancel();
      return;
    }
    let responseFailed = false;
    try {
      await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
    } catch (error) {
      console.warn(
        "[agent-policy] permission response failed:",
        error instanceof Error ? error.message : String(error),
      );
      responseFailed = true;
    }
    permissionTracker.recordDecided(agent, request.id, pendingEntry(rule), responseFailed ? "error" : response.behavior);
    if (!followUp) return;
    if (!await delegation) followUp.cancel();
    else if (responseFailed) await followUp.check();
    else followUp.schedule();
  });

  server.addHook("agent.permission.after", async ({ agent, requestId, resolution }) => {
    permissionFollowUps.cancel(agent.id, requestId);
    parentReports.cancelPermissions(agent.id, requestId);
    permissionTracker.resolvePermission(agent, requestId, resolution.behavior);
  });

  server.addHook("agent.close.after", async ({ agent }) => {
    permissionFollowUps.cancelAgent(agent.id);
    parentReports.cancelPermissions(agent.id);
    const run = agentRuns.get(agent.id);
    agentRuns.delete(agent.id);
    const endLabels = labelsFor(agent.id, agent.metadata);
    agentLabels.delete(agent.id);
    const openCodeEnd = agent.provider === OPENCODE ? openCodeUsageSnapshot() : undefined;
    eventLog.write({
      type: "agent",
      phase: "end",
      agentId: agent.id,
      ...(endLabels ? { labels: endLabels } : {}),
      provider: agent.provider,
      durationMs: run ? Math.max(0, clock() - run.startedAt) : 0,
      turns: run?.turns ?? 0,
      finalState: run?.finalState ?? "closed",
      ...(run?.openCodeStart ? { openCodeUsageStart: run.openCodeStart } : {}),
      ...(openCodeEnd ? { openCodeUsageEnd: openCodeEnd } : {}),
    });
  });

  // The agent ID exists only after creation, so the fallback alert opens the agent from here.
  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    rememberPaseo(paseo);
    const startLabels = labelsFor(agent.id, agent.metadata);
    if (startLabels) agentLabels.set(agent.id, startLabels);
    const openCodeStart = agent.provider === OPENCODE ? openCodeUsageSnapshot() : undefined;
    agentRuns.set(agent.id, {
      startedAt: clock(),
      turns: 0,
      ...(openCodeStart ? { openCodeStart } : {}),
    });
    eventLog.write({
      type: "agent",
      phase: "start",
      agentId: agent.id,
      ...(startLabels ? { labels: startLabels } : {}),
      provider: agent.provider,
      ...(openCodeStart ? { openCodeUsage: openCodeStart } : {}),
    });
    if (!current || disposed) return;
    const from = agent.metadata[META.fallbackFrom];
    if (typeof from !== "string") return;
    const reason = agent.metadata[META.reason];
    void notifier.fallback(
      {
        fromProvider: from,
        title: `Fallback: ${NAMES[from] ?? from} > ${NAMES[agent.provider] ?? agent.provider}`,
        body: `${agent.title ?? "New agent"} runs on ${NAMES[agent.provider] ?? agent.provider}. ${typeof reason === "string" ? reason : ""}`.trim(),
        key: `fallback:${agent.id}`,
        agentId: agent.id,
      },
      current.ntfy,
    );
  });

  const handleTurnLimit = async (
    agent: PluginHookAgent,
    settingsNow: Settings,
    paseo: PluginHookContext["paseo"],
    delegationId?: string,
  ) => {
    const provider = agent.provider;
    if (provider !== GEMINI && provider !== CLAUDE && provider !== OPENCODE) return undefined;

    const now = nowDate();
    if (provider === CLAUDE) {
      guard.claude = markLimited(guard.claude, now);
    } else if (provider === OPENCODE) {
      guard.opencodeGo = markLimited(guard.opencodeGo, now);
    } else {
      guard.gemini = markLimited(guard.gemini, now);
    }
    announceCaps(settingsNow, { provider, agentId: agent.id });

    if (settingsNow.providerMode !== "auto") return undefined;
    const handoffResult = await handoff
      .handleLimit({
        agent,
        delegationId,
        settings: settingsNow,
        paseo,
        refreshTargetUsage: async (targetProvider) => {
          const checkAt = nowDate();
          if (targetProvider === CLAUDE && guard.claudeStale(settingsNow, checkAt)) {
            await pollClaudeLogged(paseo);
            announceCaps(settingsNow);
          } else if (
            targetProvider === GEMINI &&
            (guard.canRecheckAuth(checkAt) || (!guard.authBlocked && guard.geminiStale(settingsNow, checkAt)))
          ) {
            await pollGemini(settingsNow);
          }
          return {
            ...guard.snapshot(settingsNow, nowDate()),
            geminiSignedOut: guard.authBlocked,
          };
        },
        notify,
      })
      .catch((error) => {
        console.warn("[agent-policy] handoff failed:", error instanceof Error ? error.message : String(error));
        return { status: "failed" } as const;
      });
    if (handoffResult.status !== "disabled" && handoffResult.status !== "skipped") {
      const handoffLabels = labelsFor(agent.id, agent.metadata);
      eventLog.write({
        type: "handoff",
        agentId: agent.id,
        ...(handoffLabels ? { labels: handoffLabels } : {}),
        action: "handoff",
        status: handoffResult.status,
        fromProvider: provider,
        ...("ticket" in handoffResult && handoffResult.ticket ? { ticket: handoffResult.ticket } : {}),
        ...("newAgentId" in handoffResult && handoffResult.newAgentId ? { newAgentId: handoffResult.newAgentId } : {}),
      });
    }
    return handoffResult;
  };

  const inspectTurn = async (
    agent: PluginHookAgent,
    turnId: string | null,
    outcome: PluginTurnOutcome,
    delegationId: string | undefined,
    paseo: PluginHookContext["paseo"],
  ) => {
    const { provider } = agent;
    const forward = delegationId !== undefined;
    const agentModel = agent.metadata[META.model];
    const isGoAgent = provider === OPENCODE && typeof agentModel === "string" && isOpenCodeGoModel(agentModel);
    const usesQuotaPolicy = provider === GEMINI || provider === CLAUDE || isGoAgent;
    const settingsNow = current ?? (forward && usesQuotaPolicy ? await values().catch(() => null) : null);
    if (!forward && (!usesQuotaPolicy || !settingsNow)) return null;
    if (
      settingsNow &&
      provider === CLAUDE &&
      settingsNow.providerMode !== "antigravity-only" &&
      guard.claudeStale(settingsNow, nowDate())
    ) {
      await pollClaudeLogged(paseo);
      announceCaps(settingsNow);
    }

    let quotaText = outcome.kind === "failed" ? outcome.error.message : "";
    let reply = "";
    const needsReply = forward && outcome.kind === "completed";
    const checkTimelineForLimit = usesQuotaPolicy && !isLimitMessage(provider, quotaText);
    if (turnId && (needsReply || checkTimelineForLimit)) {
      const page = await paseo.agents
        .ref(agent.id)
        .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const items = page?.entries.filter((entry) => entry.turnId === turnId).map((entry) => entry.item);
      const assistant = items?.findLast((item) => item.type === "assistant_message");
      reply = assistant?.type === "assistant_message" ? assistant.text : "";
      const last = forward ? assistant : items?.at(-1);
      quotaText = last && "text" in last && typeof last.text === "string" ? last.text : "";
    }
    const limit = usesQuotaPolicy && quotaText.length <= MAX_LIMIT_TEXT && isLimitMessage(provider, quotaText);
    const handoffResult = limit && settingsNow ? await handleTurnLimit(agent, settingsNow, paseo, delegationId) : undefined;
    return { reply, quotaText, limit, handoffResult };
  };

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    rememberPaseo(paseo);
    permissionFollowUps.cancelAgent(agent.id);
    parentReports.cancelPermissions(agent.id);
    const run = agentRuns.get(agent.id);
    if (run) {
      run.turns += 1;
      run.finalState = outcome.kind;
    }
    const delegation = await recoverForwardedDelegation(agent, optedInAgents, paseo);
    if (!delegation) {
      if (outcome.kind !== "canceled") await inspectTurn(agent, turnId, outcome, undefined, paseo);
      return;
    }
    if (activeDelegationTurns.has(agent.id) || handoff.hasHandedOff(agent.id)) {
      return;
    }

    // Let a replacement report even if it finishes before its create call returns to the source hook.
    activeDelegationTurns.add(agent.id);
    try {
      const messageId = `agent-policy:delegation:${delegation.id}`;
      if (await parentReports.replay(paseo, messageId)) return;
      const turn = outcome.kind === "canceled" ? null : await inspectTurn(agent, turnId, outcome, delegation.id, paseo);
      if (turn?.handoffResult?.status === "handed_off") return;
      const limit = turn?.limit ? { text: turn.quotaText, handoffStatus: turn.handoffResult?.status } : null;
      const message = terminalMessage(agent.id, outcome, turn?.reply ?? "", limit);
      await parentReports.report(paseo, { messageId, parentId: delegation.parentId, agentId: agent.id, message });
    } finally {
      activeDelegationTurns.delete(agent.id);
    }
  });

  server.handle(readHandoffOptions, async (_input, { paseo }) => {
    rememberPaseo(paseo);
    return buildHandoffOptions(await values(), paseo);
  });

  server.handle(readStatus, async () => guard.status(await values(), nowDate()));

  server.handle(refreshStatus, async (_input, { paseo }) => {
    rememberPaseo(paseo);
    const settingsNow = await values();
    await Promise.all([
      settingsNow.providerMode !== "claude-only" ? pollGemini(settingsNow, { manual: true }) : undefined,
      settingsNow.providerMode !== "antigravity-only" ? pollClaudeLogged(paseo) : undefined,
      pollOpenCodeGoLogged(),
    ]);
    announceCaps(settingsNow);
    if (!timer) {
      startTimer(settingsNow);
    }
    return guard.status(settingsNow, nowDate());
  });

  server.handle(sendTest, async () => {
    const settingsNow = await values();
    return notifier.send(
      {
        title: "Agent policy test",
        body: "Notifications from agent-policy reach this device.",
        key: `test:${clock()}`,
        cooldownMs: 0,
        priority: 3,
        tags: ["white_check_mark"],
      },
      settingsNow.ntfy,
    );
  });

  return async () => {
    disposed = true;
    permissionFollowUps.dispose();
    parentReports.dispose();
    unsubscribe();
    stopTimer();
    await eventLog.flush();
  };
}
