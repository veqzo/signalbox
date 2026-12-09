// Pure role detection and worker guard rules. No I/O, no SDK imports, so `node --test`
// runs it directly with type stripping.

export const ROLES = ["orchestrator", "implementer", "explorer", "reviewer", "router", "unknown"] as const;
export type Role = (typeof ROLES)[number];

export const WORKER_ROLES = ["implementer", "explorer", "reviewer"] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];

export const ROLE_META = "agent-policy.role";

export interface ProfileLike {
  readonly id: string;
  readonly provider: string;
  readonly model?: string | null;
  readonly modeId?: string | null;
  readonly thinkingOptionId?: string | null;
  readonly systemPrompt?: unknown;
}

export interface ProfileMatchConfig {
  readonly provider: string;
  readonly model?: string | null;
  readonly modeId?: string | null;
  readonly thinkingOptionId?: string | null;
  readonly systemPrompt?: unknown;
}

export type WorkerAction = "create_agent" | "create_workspace";

function normalizePrompt(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeOptional(value: string | null | undefined): string | undefined {
  return value ? value : undefined;
}

/** Parses an arbitrary value into a valid `Role`, falling back to `"unknown"`. */
export function parseRole(value: unknown): Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value) ? (value as Role) : "unknown";
}

/** Maps a daemon profile id to its agent-policy role. */
export function roleOfProfileId(id: string): Role {
  if (id === "explorer" || id === "explorer-opencode") return "explorer";
  if (id === "orchestrator") return "orchestrator";
  if (id === "router") return "router";
  if (id.startsWith("implementer")) return "implementer";
  if (id.startsWith("reviewer")) return "reviewer";
  return "unknown";
}

/** True when the value is one of the worker roles that cannot spawn agents or workspaces. */
export function isWorkerRole(role: unknown): role is WorkerRole {
  return typeof role === "string" && (WORKER_ROLES as readonly string[]).includes(role);
}

/** Returns the rejection message when a worker or bounded router attempts a blocked action, or null if allowed. */
export function workerBlockReason(role: unknown, action: WorkerAction, childRole?: unknown): string | null {
  if (role === "router") {
    if (action === "create_agent" && childRole !== "explorer") {
      return "agent-policy: router agents may only start explorer agents.";
    }
    return null;
  }
  if (!isWorkerRole(role)) return null;
  return action === "create_agent"
    ? `agent-policy: ${role} agents may not start other agents.`
    : `agent-policy: ${role} agents may not create workspaces.`;
}

/**
 * Matches an agent config against daemon profiles by provider, model, and trimmed systemPrompt,
 * breaking ties by matching modeId and thinkingOptionId. Returns null if no candidate matches or
 * if tied top candidates map to different roles.
 */
export function matchProfile<T extends ProfileLike>(config: ProfileMatchConfig, profiles: readonly T[]): T | null {
  const targetModel = normalizeOptional(config.model);
  const targetPrompt = normalizePrompt(config.systemPrompt);
  const targetMode = normalizeOptional(config.modeId);
  const targetThinking = normalizeOptional(config.thinkingOptionId);

  let bestScore = -1;
  let best: T[] = [];

  for (const profile of profiles) {
    if (profile.provider !== config.provider) continue;
    if (normalizeOptional(profile.model) !== targetModel) continue;
    if (normalizePrompt(profile.systemPrompt) !== targetPrompt) continue;

    const score =
      (normalizeOptional(profile.modeId) === targetMode ? 1 : 0) +
      (normalizeOptional(profile.thinkingOptionId) === targetThinking ? 1 : 0);

    if (score > bestScore) {
      bestScore = score;
      best = [profile];
    } else if (score === bestScore) {
      best.push(profile);
    }
  }

  const winner = best[0];
  if (!winner) return null;
  const winnerRole = roleOfProfileId(winner.id);
  if (best.some((profile) => roleOfProfileId(profile.id) !== winnerRole)) {
    return null;
  }
  return winner;
}
