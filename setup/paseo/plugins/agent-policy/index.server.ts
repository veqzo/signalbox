import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookContext,
  PluginTurnOutcome,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { windowFromUsedPct } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { guardSettings } from "./shared/settings.ts";
import {
  readHandoffOptions,
  readStatus,
  refreshStatus,
  sendTest,
  type HandoffModelOption,
  type HandoffProfileOption,
} from "./shared/rpc.ts";
import { Guard, policySettings, withTimeout, type ExecFn, type Settings } from "./server/guard.ts";
import {
  DELEGATION_META,
  FORWARD_RESULT_LABEL,
  PERMISSION_CHECK_DELAY_MS,
  ParentReports,
  PermissionFollowUps,
  recoverForwardedDelegation,
  savedDelegationId,
  terminalMessage,
} from "./server/delegation.ts";
import { HANDOFF_META, HandoffManager } from "./server/handoff.ts";
import { createNotifier, type Alert } from "./server/notify.ts";
import {
  READ_ONLY_META,
  implementerPermissionDecision,
  repoFromRemoteUrl,
  isShellRequest,
  parseCheckCommand,
  readOnlyPermissionDecision,
  withReadOnlyFlag,
} from "./server/readonly.ts";
import {
  CLAUDE,
  GEMINI,
  capCheck,
  decide,
  isFreshNumbers,
  mergeAgentConfig,
  overCap,
  pollWindowMs,
  type Caps,
  type Usage,
} from "./server/policy.ts";
import {
  ROLE_META,
  matchProfile,
  roleOfProfileId,
  workerBlockReason,
  type ProfileLike,
  type ProfileMatchConfig,
  type Role,
  type WorkerAction,
} from "./server/roles.ts";
import {
  collectPaceAlerts,
  collectSwitchHints,
  detectThirdPartyIncrease,
  isLimitMessage,
  markLimited,
} from "./server/usage.ts";
import { defaultPaseoHome, migrateHostSettingsFile } from "./server/settings-migration.ts";

const META = {
  model: "agent-policy.model",
  fallbackFrom: "agent-policy.fallbackFrom",
  reason: "agent-policy.reason",
} as const;
const NAMES: Record<string, string> = { [GEMINI]: "Antigravity", [CLAUDE]: "Claude" };

/** Limit messages are the whole reply. Long text only quotes one, e.g. while editing this plugin. */
const MAX_LIMIT_TEXT = 400;

const MODEL_LIST_TIMEOUT_MS = 5_000;

function resolveCreationRole(
  config: ProfileMatchConfig,
  metadata: Readonly<Record<string, unknown>> | undefined,
  profiles: readonly ProfileLike[],
  handoff: HandoffManager,
): Role {
  const matched = matchProfile(config, profiles);
  if (matched) return roleOfProfileId(matched.id);

  const fromAgentId = metadata?.[HANDOFF_META.fromAgentId];
  const handoffProfile = metadata?.[HANDOFF_META.profile];
  if (
    typeof fromAgentId === "string" &&
    handoff.isPendingFrom(fromAgentId) &&
    typeof handoffProfile === "string" &&
    (profiles.length === 0 || profiles.some((profile) => profile.id === handoffProfile))
  ) {
    return roleOfProfileId(handoffProfile);
  }
  return "unknown";
}

async function readPaseoJsonCheck(dir: string): Promise<string | null> {
  const filePath = path.join(dir, "paseo.json");
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") {
      console.warn(
        `[agent-policy] failed to read ${filePath}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
  return parseCheckCommand(raw);
}

async function readWorkspaceShellContext(
  agent: Pick<PluginHookAgent, "cwd" | "workspaceId">,
  paseo: PluginHookContext["paseo"],
): Promise<{ checkCommand: string | null; workspaceDir: string }> {
  const fromCwd = await readPaseoJsonCheck(agent.cwd);
  if (!agent.workspaceId) return { checkCommand: fromCwd, workspaceDir: agent.cwd };
  const ws = await paseo.workspaces
    ?.ref(agent.workspaceId)
    ?.refresh?.()
    .catch((error) => {
      console.warn(
        `[agent-policy] failed to refresh workspace ${agent.workspaceId}:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    });
  const wsDir = typeof ws?.workspaceDirectory === "string" && ws.workspaceDirectory ? ws.workspaceDirectory : null;
  if (fromCwd) return { checkCommand: fromCwd, workspaceDir: wsDir ?? agent.cwd };
  if (!wsDir || wsDir === agent.cwd) return { checkCommand: null, workspaceDir: agent.cwd };
  return { checkCommand: await readPaseoJsonCheck(wsDir), workspaceDir: wsDir };
}

/** "owner/name" of the workspace's GitHub origin, or null when git fails or the remote is not GitHub. */
function readWorkspaceRepo(dir: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "remote", "get-url", "origin"], { timeout: 3000, encoding: "utf8" }, (error, stdout) => {
      resolve(error ? null : repoFromRemoteUrl(stdout));
    });
  });
}

async function checkWorkerBlock(
  agentId: string,
  action: WorkerAction,
  paseo: PluginHookContext["paseo"],
): Promise<string | null> {
  try {
    const refreshed = await paseo.agents.ref(agentId).refresh();
    if (!refreshed) return null;
    return workerBlockReason(refreshed.agent.metadata?.[ROLE_META], action);
  } catch (error) {
    console.warn(
      `[agent-policy] worker guard failed for ${agentId}:`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

export default function contribute(
  server: PluginServerContext,
  deps?: { exec?: ExecFn; now?: () => number; paseoHome?: string; permissionCheckDelayMs?: number },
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
  const guard = new Guard(deps?.exec, clock);
  const handoff = new HandoffManager({ now: clock });
  const optedInAgents = new Map<string, string>();
  const activeDelegationTurns = new Set<string>();
  const parentReports = new ParentReports();
  const permissionFollowUps = new PermissionFollowUps(
    deps?.permissionCheckDelayMs ?? PERMISSION_CHECK_DELAY_MS,
    parentReports,
  );
  const paseoHome = deps?.paseoHome ?? defaultPaseoHome();
  const notifier = createNotifier(server, clock, {
    stateFile: path.join(paseoHome, "plugin-settings", "agent-policy", "cap-state.json"),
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

  const announceProviderCap = (
    provider: typeof GEMINI | typeof CLAUDE,
    usage: Usage | undefined,
    caps: Caps,
    values: Settings,
    now: Date,
    agentId?: string,
  ) => {
    const maxAgeMs = pollWindowMs(values.pollSeconds);
    const status = capCheck(usage, caps, now, maxAgeMs);
    if (status) {
      const other = provider === GEMINI ? CLAUDE : GEMINI;
      const singleProvider = values.providerMode !== "auto";
      const resetIso = status.resetsAtMs !== null ? new Date(status.resetsAtMs).toISOString() : null;
      const resetNote = resetIso ? ` Resets at ${resetIso}.` : "";
      const limitUntil = singleProvider ? resetIso : usage?.limitUntil;
      const summary =
        status.reason === "limit message" && limitUntil
          ? `Capped until about ${limitUntil}.`
          : `${status.reason}.${singleProvider ? resetNote : ""}`;
      const action = singleProvider
        ? `New starts are blocked (${values.providerMode}).`
        : `New ${NAMES[provider]} agents fall back to ${NAMES[other]}.`;
      const body = `${summary} ${action}`;
      void notifier.cap(
        {
          provider,
          title: `${NAMES[provider]} is over its cap`,
          body,
          resetsAtMs: status.resetsAtMs,
          priority: 4,
          tags: status.reason === "limit message" ? ["rotating_light"] : ["warning"],
          ...(agentId ? { agentId } : {}),
        },
        values.ntfy,
      );
      return;
    }
    const fresh = Boolean(
      usage &&
        !usage.error &&
        !usage.estimate &&
        (usage.fiveHourPct !== null || usage.weeklyPct !== null) &&
        isFreshNumbers(usage, now.getTime(), maxAgeMs),
    );
    notifier.syncCap(provider, fresh);
  };

  /** Sends one cap alert per provider per capped period, shared by poll, limit message, and agent paths. */
  const announceCaps = (values: Settings, source?: { provider: typeof GEMINI | typeof CLAUDE; agentId?: string }) => {
    if (disposed) return;
    const now = nowDate();
    const policy = policySettings(values);
    const { gemini, claude } = guard.snapshot(values, now);
    if (values.providerMode !== "claude-only") {
      announceProviderCap(
        GEMINI,
        gemini,
        policy.caps.gemini,
        values,
        now,
        source?.provider === GEMINI ? source.agentId : undefined,
      );
    }
    if (values.providerMode !== "antigravity-only") {
      announceProviderCap(
        CLAUDE,
        claude,
        policy.caps.claude,
        values,
        now,
        source?.provider === CLAUDE ? source.agentId : undefined,
      );
    }
  };

  const pollGemini = async (values: Settings, options?: { manual?: boolean }) => {
    const report = await guard.pollGemini(values, options);
    if (report.authError) {
      return report;
    }
    if (report.gemini.error === null) {
      for (const hint of collectSwitchHints(guard.gemini, values.switchHintPct, guard.sentSwitchHints)) {
        notify({
          title: "Google account near limit",
          body: "Consider switching: run /logout and /login in agy.",
          key: hint.key,
          cooldownMs: 0,
          priority: 3,
          tags: ["warning"],
        });
      }
      for (const alert of collectPaceAlerts(guard.gemini, values.paceMarginPct, guard.sentPaceAlerts, clock())) {
        notify({
          title: "Gemini ahead of weekly pace",
          body: `Gemini week at ${Math.round(alert.usedPct)}% vs ${Math.round(alert.expectedPct)}% expected. Let builds wait or use implementer-claude.`,
          key: alert.key,
          cooldownMs: 0,
          priority: 3,
          tags: ["warning"],
        });
      }
      const increase = detectThirdPartyIncrease(guard.lastSuccessfulThirdParty, report.thirdParty);
      if (increase) {
        notify({
          title: "Antigravity used Claude/GPT quota",
          body: `Third-party quota increased (${increase}).`,
          key: `third-party:${report.gemini.fetchedAt ?? clock()}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["rotating_light"],
        });
      }
      guard.lastSuccessfulThirdParty = report.thirdParty;
    }
    announceCaps(values);
    return report;
  };

  const pollAll = async (values: Settings) => {
    const now = nowDate();
    const shouldPollGemini =
      values.providerMode !== "claude-only" && (!guard.authBlocked || guard.canRecheckAuthOnTimer(values, now));
    const shouldPollClaude = values.providerMode !== "antigravity-only" && Boolean(lastPaseo);
    await Promise.all([
      shouldPollGemini ? pollGemini(values) : undefined,
      shouldPollClaude && lastPaseo ? guard.pollClaude(lastPaseo) : undefined,
    ]);
    announceCaps(values);
  };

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

  server.registerUsageSource({
    id: "agent-policy.antigravity",
    label: "Antigravity",
    providers: [GEMINI],
    input: z.object({}),
    async discover(scope) {
      if (scope.kind === "session" && scope.provider !== GEMINI) return [];
      const settingsNow = await values().catch(() => null);
      if (settingsNow?.providerMode === "claude-only") return [];
      return [{ key: "active", label: "Antigravity", provider: GEMINI, input: {} }];
    },
    async fetch() {
      const settingsNow = await values();
      if (settingsNow.providerMode === "claude-only") {
        return { status: "error", error: "Antigravity is disabled (claude-only mode)" };
      }
      if (!guard.authBlocked && guard.geminiStale(settingsNow, nowDate())) {
        await pollGemini(settingsNow);
      }
      const usage = guard.gemini;
      if (!usage) {
        return { status: "error", error: "No Antigravity usage data yet" };
      }
      if (usage.error && usage.fiveHourPct === null && usage.weeklyPct === null) {
        return { status: "error", error: usage.error };
      }
      return {
        status: "available",
        ...(usage.fetchedAt ? { observedAt: usage.fetchedAt } : {}),
        windows: [
          windowFromUsedPct({
            id: "five_hour",
            label: "5-hour",
            shortLabel: "5h",
            summary: true,
            utilizationPct: usage.fiveHourPct,
            durationSeconds: 5 * 3600,
            resetsAt: usage.fiveHourResetsAt ?? null,
          }),
          windowFromUsedPct({
            id: "weekly",
            label: "Weekly",
            shortLabel: "wk",
            summary: true,
            utilizationPct: usage.weeklyPct,
            durationSeconds: 7 * 86400,
            resetsAt: usage.weeklyResetsAt ?? null,
          }),
        ],
      };
    },
  });

  server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    rememberPaseo(paseo);
    const { [DELEGATION_META]: _callerDelegation, ...callerMetadata } = request.metadata ?? {};
    // Internal helpers (commit messages, titles) stay as configured.
    if (request.config.internal) return { ...request, metadata: withReadOnlyFlag(callerMetadata, {}) };

    const daemonConfig = await paseo.config.get().catch(() => null);
    const profiles = daemonConfig?.config.agentProfiles ?? [];
    const role = resolveCreationRole(request.config, request.metadata, profiles, handoff);
    // Always overwrite any role the caller sent.
    const baseMetadata: NonNullable<typeof request.metadata> = { ...callerMetadata, [ROLE_META]: role };

    const provider = request.config.provider;
    if (provider !== GEMINI && provider !== CLAUDE) {
      return { ...request, metadata: withReadOnlyFlag(baseMetadata, request.config) };
    }
    const settingsNow = await values();
    const checkedAt = nowDate();
    const pollGeminiUpfront =
      settingsNow.providerMode !== "claude-only" &&
      (!guard.gemini ||
        ((provider === GEMINI || settingsNow.providerMode === "antigravity-only") && guard.canRecheckAuth(checkedAt)));
    const pollClaudeUpfront = settingsNow.providerMode !== "antigravity-only" && guard.claudeStale(settingsNow, checkedAt);
    await Promise.all([
      pollClaudeUpfront ? guard.pollClaude(paseo) : undefined,
      pollGeminiUpfront ? pollGemini(settingsNow) : undefined,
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
      geminiSignedOut: guard.authBlocked,
      now,
    });
    announceCaps(settingsNow);
    const finalConfig = mergeAgentConfig(request.config, decision.config);
    // Reviewer profiles (plan mode, read-only system prompt) get the read-only flag on the final
    // config, so a reviewer falling back to reviewer-claude keeps it. Caller flags are dropped.
    const metadata: NonNullable<typeof request.metadata> = withReadOnlyFlag(baseMetadata, finalConfig);
    const replacement = handoff.replacementDelegation(request.metadata);
    if (replacement && metadata[READ_ONLY_META] === true) metadata[DELEGATION_META] = replacement;
    if (decision.config.model) metadata[META.model] = decision.config.model;
    const event = decision.event;
    if (event?.kind === "fallback") {
      metadata[META.fallbackFrom] = event.from;
      metadata[META.reason] = event.reason;
    }
    if (event?.kind === "model") {
      notify({
        title: "Antigravity model replaced",
        body: event.from ? `Replaced ${event.from} with ${event.to}.` : `Set model to ${event.to}.`,
        key: `model:${event.from ?? "none"}:${event.to}`,
        cooldownMs: 0,
        priority: 3,
        tags: ["warning"],
      });
    }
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

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    rememberPaseo(paseo);
    if (request.reason !== "create" && request.reason !== "resume" && request.reason !== "refresh") return;
    const parentId = request.labels["paseo.parent-agent-id"];
    if (!parentId) return undefined;
    const reason = request.reason === "create" ? await checkWorkerBlock(parentId, "create_agent", paseo) : null;
    if (!reason) {
      if (request.labels[FORWARD_RESULT_LABEL] === "true" && request.metadata[READ_ONLY_META] === true) {
        optedInAgents.set(request.agentId, savedDelegationId(request.metadata) ?? request.agentId);
      }
      return undefined;
    }
    if (!current) await values().catch(() => null);
    notify({
      title: "Blocked worker agent creation",
      body: reason,
      key: `worker-guard:create-agent:${parentId}`,
      cooldownMs: 0,
      priority: 4,
      tags: ["no_entry"],
      agentId: parentId,
    });
    throw new Error(reason);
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
    const isImplementer = !readOnly && agent.metadata[ROLE_META] === "implementer";
    if (!readOnly && !isImplementer) return;
    if (isImplementer && !isShellRequest(request)) return;
    const followUp = readOnly && agent.parentAgentId && !disposed
      ? permissionFollowUps.track(agent.id, request.id, agent.parentAgentId, paseo)
      : undefined;
    const delegation = followUp ? recoverForwardedDelegation(agent, optedInAgents, paseo) : null;
    const shellCtx = isShellRequest(request) ? await readWorkspaceShellContext(agent, paseo) : null;
    const workspaceDir = shellCtx?.workspaceDir ?? agent.cwd;
    const response = readOnly
      ? readOnlyPermissionDecision(request, {
          readOnly: true,
          checkCommand: shellCtx?.checkCommand ?? null,
          workspaceId: agent.workspaceId,
          workspaceDir,
        })
      : implementerPermissionDecision(request, { workspaceDir, repo: await readWorkspaceRepo(workspaceDir) });
    if (!response) {
      followUp?.cancel();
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
    if (!followUp) return;
    if (!await delegation) followUp.cancel();
    else if (responseFailed) await followUp.check();
    else followUp.schedule();
  });

  server.addHook("agent.permission.after", async ({ agent, requestId }) => {
    permissionFollowUps.cancel(agent.id, requestId);
    parentReports.cancelPermissions(agent.id, requestId);
  });

  server.addHook("agent.close.after", async ({ agent }) => {
    permissionFollowUps.cancelAgent(agent.id);
    parentReports.cancelPermissions(agent.id);
  });

  // The agent ID exists only after creation, so the fallback alert opens the agent from here.
  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    rememberPaseo(paseo);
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
    if (provider !== GEMINI && provider !== CLAUDE) return undefined;

    const now = nowDate();
    if (provider === CLAUDE) {
      guard.claude = markLimited(guard.claude, now);
    } else {
      guard.gemini = markLimited(guard.gemini, now);
    }
    announceCaps(settingsNow, { provider, agentId: agent.id });

    if (settingsNow.providerMode !== "auto") return undefined;
    return handoff
      .handleLimit({
        agent,
        delegationId,
        settings: settingsNow,
        paseo,
        refreshTargetUsage: async (targetProvider) => {
          const checkAt = nowDate();
          if (targetProvider === CLAUDE && guard.claudeStale(settingsNow, checkAt)) {
            await guard.pollClaude(paseo);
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
    const usesQuotaPolicy = provider === GEMINI || provider === CLAUDE;
    const settingsNow = current ?? (forward && usesQuotaPolicy ? await values().catch(() => null) : null);
    if (!forward && (!usesQuotaPolicy || !settingsNow)) return null;
    if (
      settingsNow &&
      provider === CLAUDE &&
      settingsNow.providerMode !== "antigravity-only" &&
      guard.claudeStale(settingsNow, nowDate())
    ) {
      await guard.pollClaude(paseo);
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
    const limit = quotaText.length <= MAX_LIMIT_TEXT && isLimitMessage(provider, quotaText);
    const handoffResult = limit && settingsNow ? await handleTurnLimit(agent, settingsNow, paseo, delegationId) : undefined;
    return { reply, quotaText, limit, handoffResult };
  };

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    rememberPaseo(paseo);
    permissionFollowUps.cancelAgent(agent.id);
    parentReports.cancelPermissions(agent.id);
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
    const settingsNow = await values();
    const [daemonConfig, claudeModelsRes, geminiModelsRes] = await Promise.all([
      paseo.config.get().catch(() => null),
      withTimeout(paseo.providers.listModels(CLAUDE), MODEL_LIST_TIMEOUT_MS, "Claude models").catch(() => null),
      withTimeout(paseo.providers.listModels(GEMINI), MODEL_LIST_TIMEOUT_MS, "Antigravity models").catch(() => null),
    ]);

    const rawProfiles = daemonConfig?.config.agentProfiles ?? [];
    const toProfileOption = (profile: (typeof rawProfiles)[number]): HandoffProfileOption => ({
      id: profile.id,
      name: profile.name,
      provider: profile.provider,
      model: profile.model ?? null,
      modeId: profile.modeId ?? null,
      thinkingOptionId: profile.thinkingOptionId ?? null,
    });

    const claudeModelList: HandoffModelOption[] = [];
    const seenClaudeModels = new Set<string>();
    for (const model of claudeModelsRes?.models ?? []) {
      if (model.isSelectable === false || seenClaudeModels.has(model.id)) continue;
      seenClaudeModels.add(model.id);
      claudeModelList.push({ id: model.id, label: model.label || model.id });
    }
    if (!seenClaudeModels.has(settingsNow.fallback.claudeModel)) {
      claudeModelList.push({ id: settingsNow.fallback.claudeModel, label: settingsNow.fallback.claudeModel });
    }

    const geminiLabelMap = new Map(
      (geminiModelsRes?.models ?? []).map((entry) => [entry.id, entry.label || entry.id]),
    );
    const geminiModelList: HandoffModelOption[] = [...new Set(settingsNow.geminiModels)].map((id) => ({
      id,
      label: geminiLabelMap.get(id) ?? id,
    }));

    return {
      profiles: {
        claude: rawProfiles.filter((profile) => profile.provider === CLAUDE).map(toProfileOption),
        gemini: rawProfiles.filter((profile) => profile.provider === GEMINI).map(toProfileOption),
      },
      models: {
        claude: claudeModelList,
        gemini: geminiModelList,
      },
    };
  });

  server.handle(readStatus, async () => guard.status(await values(), nowDate()));

  server.handle(refreshStatus, async (_input, { paseo }) => {
    rememberPaseo(paseo);
    const settingsNow = await values();
    await Promise.all([
      settingsNow.providerMode !== "claude-only" ? pollGemini(settingsNow, { manual: true }) : undefined,
      settingsNow.providerMode !== "antigravity-only" ? guard.pollClaude(paseo) : undefined,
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

  return () => {
    disposed = true;
    permissionFollowUps.dispose();
    parentReports.dispose();
    unsubscribe();
    stopTimer();
  };
}
