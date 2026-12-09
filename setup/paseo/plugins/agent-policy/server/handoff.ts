import { randomUUID } from "node:crypto";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { DELEGATION_META } from "./delegation.ts";
import type { Settings } from "./guard.ts";
import type { Alert } from "./notify.ts";
import { CLAUDE, GEMINI, OPENCODE, allowedGeminiModel, overCap, pollWindowMs, type Usage } from "./policy.ts";
import { READ_ONLY_META, isReadOnlyConfig } from "./readonly.ts";
import { ROLE_META } from "./roles.ts";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgentCreateOptions = Parameters<PaseoApi["agents"]["create"]>[0];
type PaseoWorkspaceAgentCreateOptions = Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
type PaseoTimelineRefetchOptions = Parameters<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>[0];

const COOLDOWN_MS = 30 * 60_000;
const TICKET_HANDOFF_COOLDOWN_MS = 15 * 60_000;
const MAX_HANDOFF_BRIEF_LENGTH = 16_000;
const TICKET_REF_RE = /(?:([\w.-]+\/[\w.-]+))?#(\d+)/;
const TRAILING_REPO_RE = /^\s+in\s+([\w.-]+\/[\w-]+(?:\.[\w-]+)*)(?![/\w-])/;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const NAMES: Record<string, string> = { [GEMINI]: "Antigravity", [CLAUDE]: "Claude", [OPENCODE]: "OpenCode" };

export const HANDOFF_META = {
  fromAgentId: "agent-policy.handoffFrom",
  fromProvider: "agent-policy.handoffFromProvider",
  ticket: "agent-policy.handoffTicket",
  profile: "agent-policy.handoffProfile",
  depth: "agent-policy.handoffDepth",
} as const;

export interface TicketRef {
  readonly repo?: string;
  readonly number: number;
}

export interface HandoffProfileInput {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly model?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
  readonly systemPrompt?: string;
  readonly featureValues?: Record<string, unknown>;
  readonly options?: Record<string, unknown>;
}

export type ResolveTargetResult =
  | {
      readonly ok: true;
      readonly provider: typeof GEMINI | typeof CLAUDE;
      readonly profileId: string;
      readonly profileName: string;
      readonly model: string;
      readonly modeId?: string;
      readonly thinkingOptionId?: string;
      readonly systemPrompt?: string;
      readonly options?: Record<string, unknown>;
    }
  | { readonly ok: false; readonly reason: string };

export interface HandoffTargetUsageState {
  readonly gemini: Usage | undefined;
  readonly claude: Usage | undefined;
  readonly geminiSignedOut: boolean;
}

export interface HandoffPaseoPort {
  readonly agents: {
    ref(agent: string): {
      refresh(): Promise<{ agent: { internal?: boolean; currentModeId: string | null; metadata?: Record<string, unknown> } } | null>;
      readonly timeline: {
        refetch(options?: PaseoTimelineRefetchOptions): Promise<{
          readonly entries: ReadonlyArray<{
            readonly item: { readonly type: string; readonly text?: string };
          }>;
        }>;
      };
    };
    create(options: PaseoAgentCreateOptions): Promise<{ readonly id: string }>;
  };
  readonly workspaces: {
    ref(workspace: string): {
      readonly agents: {
        create(options: PaseoWorkspaceAgentCreateOptions): Promise<{ readonly id: string }>;
      };
    };
  };
  readonly config: {
    get(): Promise<{ readonly config: { readonly agentProfiles?: readonly HandoffProfileInput[] } }>;
  };
}

export type HandoffOutcome =
  | { readonly status: "disabled" | "skipped" | "no_ticket" }
  | { readonly status: "failed" | "original_brief_unavailable"; readonly ticket?: string }
  | {
      readonly status: "loop_blocked" | "target_unavailable" | "profile_missing" | "create_failed";
      readonly ticket: string;
    }
  | { readonly status: "handed_off"; readonly ticket: string; readonly newAgentId: string };

/** Extracts the first GitHub ticket ref (`#12`, `owner/repo#12`, or `#12 in owner/repo`) from text. */
export function parseTicketRef(text: string): TicketRef | null {
  const match = TICKET_REF_RE.exec(text);
  if (!match?.[2]) return null;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;

  let repo = match[1];
  if (!repo) {
    const after = text.slice(match.index + match[0].length);
    const trailing = TRAILING_REPO_RE.exec(after);
    if (trailing?.[1]) {
      repo = trailing[1];
    }
  }
  return repo ? { repo, number } : { number };
}

/** Formats a ticket ref as `#12` or `owner/repo#12`. */
export function formatTicketRef(ref: TicketRef): string {
  return ref.repo ? `${ref.repo}#${ref.number}` : `#${ref.number}`;
}

/** Builds the continuation prompt for a replacement agent on the given ticket. */
export function buildHandoffPrompt(ref: TicketRef, brief?: string | null): string {
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) {
    throw new Error("Invalid ticket number for handoff prompt.");
  }
  if (ref.repo !== undefined && !REPO_RE.test(ref.repo)) {
    throw new Error("Invalid repository for handoff prompt.");
  }
  const prompt = `Continue ${formatTicketRef(ref)}. Read the ticket comments and the branch diff.`;
  if (!brief?.trim()) return prompt;
  const excerpt = brief.length > MAX_HANDOFF_BRIEF_LENGTH
    ? `${brief.slice(0, MAX_HANDOFF_BRIEF_LENGTH)}\n[Original brief truncated.]`
    : brief;
  return `${prompt}\n\nOriginal delegation brief\n\n${excerpt}`;
}

function clampHandoffMode(
  targetProvider: typeof GEMINI | typeof CLAUDE,
  sourceModeId: string | null,
  profileModeId: string | undefined,
): string | undefined {
  if (sourceModeId === "plan") return "plan";
  if (profileModeId === "full-access" || profileModeId === "bypassPermissions") {
    return targetProvider === CLAUDE ? "acceptEdits" : "accept-edits";
  }
  return profileModeId;
}

/** Resolves the replacement profile, model, and safe mode for a handoff target. */
export function resolveHandoffTarget(input: {
  readonly targetProvider: typeof GEMINI | typeof CLAUDE;
  readonly sourceModeId: string | null;
  readonly profiles: readonly HandoffProfileInput[];
  readonly settings: Settings;
  readonly preserveReadOnly?: boolean;
}): ResolveTargetResult {
  const { targetProvider, sourceModeId, profiles, settings } = input;
  const readOnly = sourceModeId === "plan";
  const configuredName =
    targetProvider === CLAUDE ? settings.handoff.claudeProfile : settings.handoff.geminiProfile;
  const providerProfiles = profiles.filter(
    (profile) => profile.provider === targetProvider && (!input.preserveReadOnly || isReadOnlyConfig(profile)),
  );
  const findConfigured = () =>
    providerProfiles.find((profile) => profile.id === configuredName || profile.name === configuredName);

  let profile: HandoffProfileInput | undefined;
  if (input.preserveReadOnly) {
    const preferred = targetProvider === CLAUDE ? "reviewer-claude" : "reviewer";
    profile = findConfigured() ?? providerProfiles.find((entry) => entry.id === preferred) ?? providerProfiles[0];
  } else if (readOnly) {
    const preferredReadOnly = targetProvider === CLAUDE ? "reviewer-claude" : "reviewer";
    profile =
      providerProfiles.find(
        (entry) => entry.modeId === "plan" && (entry.id === preferredReadOnly || entry.name === preferredReadOnly),
      ) ??
      providerProfiles.find((entry) => entry.modeId === "plan") ??
      findConfigured();
  } else {
    profile = findConfigured();
  }

  if (!profile) {
    return {
      ok: false,
      reason: input.preserveReadOnly
        ? `No read-only ${NAMES[targetProvider]} profile found in daemon config.`
        : `No ${NAMES[targetProvider]} profile "${configuredName}" found in daemon config.`,
    };
  }

  const policy = {
    caps: settings.caps,
    fallback: settings.fallback,
    geminiModels: settings.geminiModels,
  };
  const overrideModel =
    targetProvider === CLAUDE ? settings.handoff.claudeModel : settings.handoff.geminiModel;
  const fallbackModel =
    targetProvider === CLAUDE ? settings.fallback.claudeModel : allowedGeminiModel(policy);
  let model = overrideModel?.trim() || profile.model?.trim() || fallbackModel;

  if (targetProvider === GEMINI && !settings.geminiModels.includes(model)) {
    model = allowedGeminiModel(policy);
  }

  const modelChanged = model !== profile.model?.trim();
  const profileOptions = profile.options ?? profile.featureValues;

  return {
    ok: true,
    provider: targetProvider,
    profileId: profile.id,
    profileName: profile.name,
    model,
    modeId: clampHandoffMode(targetProvider, sourceModeId, profile.modeId),
    thinkingOptionId: modelChanged ? undefined : profile.thinkingOptionId,
    ...(input.preserveReadOnly ? { systemPrompt: profile.systemPrompt } : {}),
    options: modelChanged ? undefined : profileOptions,
  };
}

function safeErrorText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : "unknown error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ticketFromMetadataOrTitle(agent: PluginHookAgent, metadata: Record<string, unknown>): TicketRef | null {
  const rawMetaTicket = metadata[HANDOFF_META.ticket];
  if (typeof rawMetaTicket === "string") {
    const parsed = parseTicketRef(rawMetaTicket);
    if (parsed) return parsed;
  }

  return typeof agent.title === "string" ? parseTicketRef(agent.title) : null;
}

async function readOriginalPrompt(agentId: string, paseo: HandoffPaseoPort): Promise<string | null> {
  const page = await paseo.agents
    .ref(agentId)
    .timeline.refetch({ direction: "after", limit: 10 })
    .catch(() => null);
  const firstUser = page?.entries.find(
    (entry) => entry.item.type === "user_message" && typeof entry.item.text === "string",
  );
  return firstUser?.item.text ?? null;
}

export interface HandoffManagerOptions {
  readonly now?: () => number;
}

/** Coordinates replacement agent creation when a provider hits a limit mid-turn. */
export class HandoffManager {
  private readonly now: () => number;

  private readonly activeAgents = new Set<string>();
  private readonly completedAgents = new Set<string>();
  private readonly pendingCreates = new Map<string, { token: string; id: string } | null>();
  private readonly recentTicketHandoffs = new Map<string, number>();

  constructor(options: HandoffManagerOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /** True while this manager is creating a replacement agent for the given source agent id. */
  isPendingFrom(agentId: string): boolean {
    return this.pendingCreates.has(agentId);
  }

  /** Resolve forwarding metadata only from a replacement this manager is currently creating. */
  replacementDelegation(metadata: Readonly<Record<string, unknown>> | undefined): string | undefined {
    const from = metadata?.[HANDOFF_META.fromAgentId];
    if (typeof from !== "string") return undefined;
    const pending = this.pendingCreates.get(from);
    return pending && pending.token === metadata?.[DELEGATION_META] ? pending.id : undefined;
  }

  hasHandedOff(agentId: string): boolean {
    return this.completedAgents.has(agentId);
  }

  private pruneRecentTickets(nowMs: number): void {
    for (const [ticket, timestamp] of this.recentTicketHandoffs) {
      if (nowMs - timestamp >= TICKET_HANDOFF_COOLDOWN_MS) {
        this.recentTicketHandoffs.delete(ticket);
      }
    }
  }

  async handleLimit(input: {
    readonly agent: PluginHookAgent;
    readonly delegationId?: string;
    readonly settings: Settings;
    readonly paseo: HandoffPaseoPort;
    readonly refreshTargetUsage: (targetProvider: typeof GEMINI | typeof CLAUDE) => Promise<HandoffTargetUsageState>;
    readonly notify: (alert: Alert) => void;
  }): Promise<HandoffOutcome> {
    const { agent, delegationId, settings, paseo, refreshTargetUsage, notify } = input;
    const role = agent.metadata[ROLE_META];
    const readOnlyAgent = agent.metadata[READ_ONLY_META] === true || role === "reviewer";

    if (!settings.handoff.enabled) {
      return { status: "disabled" };
    }
    const goImplementer = agent.provider === OPENCODE && role === "implementer" && !readOnlyAgent;
    if ((agent.provider !== GEMINI && agent.provider !== CLAUDE && !goImplementer) || agent.background || role === "router") {
      return { status: "skipped" };
    }
    if (this.activeAgents.has(agent.id) || this.completedAgents.has(agent.id)) {
      return { status: "skipped" };
    }

    this.activeAgents.add(agent.id);
    try {
      const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
      // A failed refresh falls through to the "could not verify agent mode" alert below.
      const wrongGoMode = goImplementer && refreshed !== null && refreshed.agent.currentModeId !== "implementer-fast";
      if (refreshed?.agent.internal === true || wrongGoMode) {
        return { status: "skipped" };
      }

      const metadata = isRecord(refreshed?.agent.metadata)
        ? { ...agent.metadata, ...refreshed.agent.metadata }
        : agent.metadata;

      const knownTicket = ticketFromMetadataOrTitle(agent, metadata);
      const originalPrompt = readOnlyAgent || !knownTicket ? await readOriginalPrompt(agent.id, paseo) : null;
      const ticketRef = knownTicket ?? (originalPrompt ? parseTicketRef(originalPrompt) : null);
      if (readOnlyAgent && !originalPrompt?.trim()) {
        notify({
          title: "Handoff skipped: original brief unavailable",
          body: "Inspect the original child and supply its review or exploration brief to start a replacement.",
          key: `handoff:missing-brief:${agent.id}`,
          cooldownMs: COOLDOWN_MS,
          priority: 4,
          tags: ["warning"],
          agentId: agent.id,
        });
        return { status: "original_brief_unavailable", ticket: ticketRef ? formatTicketRef(ticketRef) : undefined };
      }
      if (!ticketRef) {
        notify({
          title: "Handoff skipped: no ticket ref",
          body: `${agent.title?.trim() || agent.id} hit the limit and has no ticket ref.`,
          key: `handoff:no-ticket:${agent.id}`,
          cooldownMs: COOLDOWN_MS,
          priority: 3,
          tags: ["warning"],
          agentId: agent.id,
        });
        return { status: "no_ticket" };
      }

      const ticket = formatTicketRef(ticketRef);
      const ticketText = `ticket ${ticket}`;

      if (!refreshed) {
        notify({
          title: `Handoff skipped for ${ticketText}`,
          body: "Could not verify agent mode before handoff.",
          key: `handoff:refresh:${ticket}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["warning"],
          agentId: agent.id,
        });
        return { status: "failed", ticket };
      }

      const rawDepth = metadata[HANDOFF_META.depth];
      const depth = typeof rawDepth === "number" ? rawDepth : 0;
      const nowMs = this.now();
      this.pruneRecentTickets(nowMs);
      const recentAt = this.recentTicketHandoffs.get(ticket);
      const alreadyHandedOff =
        depth >= 1 ||
        typeof metadata[HANDOFF_META.fromAgentId] === "string" ||
        (recentAt !== undefined && nowMs - recentAt < TICKET_HANDOFF_COOLDOWN_MS);

      if (alreadyHandedOff) {
        notify({
          title: `Handoff stopped for ${ticketText}`,
          body: `Ticket ${ticket} already handed off once. Switch accounts or resume manually.`,
          key: `handoff:loop:${ticket}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["warning"],
          agentId: agent.id,
        });
        return { status: "loop_blocked", ticket };
      }

      const targetProvider = agent.provider === GEMINI ? CLAUDE : GEMINI;
      const targetState = await refreshTargetUsage(targetProvider);
      const nowDate = new Date(nowMs);
      const targetUsage = targetProvider === GEMINI ? targetState.gemini : targetState.claude;
      const targetCaps = targetProvider === GEMINI ? settings.caps.gemini : settings.caps.claude;
      const capReason = overCap(targetUsage, targetCaps, nowDate, pollWindowMs(settings.pollSeconds));
      const unavailableReason =
        targetProvider === GEMINI && targetState.geminiSignedOut ? "sign in required" : capReason;

      if (unavailableReason) {
        notify({
          title: `Handoff skipped for ${ticketText}`,
          body: `${NAMES[targetProvider]} is unavailable (${unavailableReason}).`,
          key: `handoff:unavailable:${ticket}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["warning"],
          agentId: agent.id,
        });
        return { status: "target_unavailable", ticket };
      }

      const daemonConfig = await paseo.config.get().catch(() => null);
      const profiles = daemonConfig?.config.agentProfiles ?? [];
      const sourceModeId = refreshed.agent.currentModeId ?? null;
      const target = resolveHandoffTarget({
        targetProvider,
        sourceModeId,
        profiles,
        settings,
        preserveReadOnly: readOnlyAgent,
      });

      if (!target.ok) {
        notify({
          title: `Handoff skipped for ${ticketText}`,
          body: target.reason,
          key: `handoff:profile:${ticket}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["warning"],
          agentId: agent.id,
        });
        return { status: "profile_missing", ticket };
      }

      let prompt: string;
      try {
        prompt = buildHandoffPrompt(ticketRef, readOnlyAgent ? originalPrompt : null);
      } catch (error) {
        notify({
          title: `Handoff failed for ${ticketText}`,
          body: `Invalid ticket ref for handoff: ${safeErrorText(error)}`,
          key: `handoff:prompt:${agent.id}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["warning"],
          agentId: agent.id,
        });
        return { status: "failed", ticket };
      }

      const forwarding = delegationId ? { token: randomUUID(), id: delegationId } : null;
      const createOptions: PaseoWorkspaceAgentCreateOptions = {
        config: {
          provider: `${target.provider}/${target.model}`,
          ...(target.modeId !== undefined ? { modeId: target.modeId } : {}),
          ...(target.thinkingOptionId !== undefined ? { thinkingOptionId: target.thinkingOptionId } : {}),
          ...(target.systemPrompt !== undefined ? { systemPrompt: target.systemPrompt } : {}),
          ...(target.options !== undefined ? { options: target.options } : {}),
        },
        title: `Continue ${ticket}`,
        prompt,
        ...(agent.parentAgentId ? { parent: agent.parentAgentId } : {}),
        metadata: {
          [HANDOFF_META.fromAgentId]: agent.id,
          [HANDOFF_META.fromProvider]: agent.provider,
          [HANDOFF_META.ticket]: ticket,
          [HANDOFF_META.profile]: target.profileId,
          [HANDOFF_META.depth]: depth + 1,
          ...(forwarding ? { [DELEGATION_META]: forwarding.token } : {}),
        },
      };

      this.pendingCreates.set(agent.id, forwarding);
      let created: { readonly id: string };
      try {
        created = agent.workspaceId
          ? await paseo.workspaces.ref(agent.workspaceId).agents.create(createOptions)
          : await paseo.agents.create({ ...createOptions, cwd: agent.cwd });
      } catch (error) {
        notify({
          title: `Handoff agent creation failed for ${ticketText}`,
          body: `Start a replacement agent manually (${safeErrorText(error)}).`,
          key: `handoff:create-failed:${ticket}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["rotating_light"],
          agentId: agent.id,
        });
        return { status: "create_failed", ticket };
      } finally {
        this.pendingCreates.delete(agent.id);
      }

      this.completedAgents.add(agent.id);
      this.recentTicketHandoffs.set(ticket, this.now());

      notify({
        title: `Handoff: ${NAMES[agent.provider] ?? agent.provider} > ${NAMES[target.provider]} (${ticketText})`,
        body: `Started ${target.profileName} (${target.model}) for ${ticketText}.`,
        key: `handoff:done:${ticket}:${created.id}`,
        cooldownMs: 0,
        priority: 4,
        tags: ["twisted_rightwards_arrows"],
        agentId: created.id,
      });

      return { status: "handed_off", ticket, newAgentId: created.id };
    } finally {
      this.activeAgents.delete(agent.id);
    }
  }
}
