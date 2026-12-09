// Pure routing logic for new agents. No I/O, no SDK imports, so `node --test`
// runs it directly with type stripping.

import { isReadOnlyConfig, READ_ONLY_MARKER } from "./readonly.ts";
import type { ProfileLike, Role } from "./roles.ts";

/** Usage of one provider. Percent values are 0-100; null means unknown. */
export interface Usage {
  fiveHourPct: number | null;
  weeklyPct: number | null;
  monthlyPct?: number | null;
  /** Earliest reset of a window that is over its cap, ISO 8601. */
  resetsAt: string | null;
  fiveHourResetsAt?: string | null;
  weeklyResetsAt?: string | null;
  monthlyResetsAt?: string | null;
  /** When Paseo or agy reported these numbers, ISO 8601. */
  fetchedAt: string | null;
  /** True when the numbers are old or derived from a limit message, not a fresh report. */
  estimate: boolean;
  /** Set when an agent reported a limit message. Treated as capped until this time. */
  limitUntil: string | null;
  error: string | null;
}

/** Usage of third-party (Claude/GPT) models inside Antigravity. */
export interface ThirdPartyUsage {
  fiveHourPct: number | null;
  weeklyPct: number | null;
}

export interface Caps {
  fiveHourPct: number;
  weeklyPct: number;
  monthlyPct?: number;
}

export interface ClaudeByRole {
  readonly orchestrator?: string;
  readonly implementer?: string;
  readonly explorer?: string;
  readonly reviewer?: string;
  readonly router?: string;
}

export type ProviderMode = "auto" | "claude-only" | "antigravity-only";

export interface PolicySettings {
  providerMode?: ProviderMode;
  caps: { gemini: Caps; claude: Caps; opencode?: Caps };
  fallback: {
    enabled: boolean;
    claudeModel: string;
    geminiModel: string;
    claudeByRole?: ClaudeByRole;
  };
  geminiModels: string[];
  pollSeconds?: number;
}

export interface AgentConfig {
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
  providerOptions?: unknown;
}

export interface OpenCodeModelAvailability {
  readonly id: string;
  readonly provider?: string;
  readonly aliases?: readonly string[];
  readonly isSelectable?: boolean;
}

export interface PolicyInput {
  config: AgentConfig;
  role: Role;
  profiles: readonly ProfileLike[];
  settings: PolicySettings;
  gemini: Usage | undefined;
  claude: Usage | undefined;
  opencodeGo?: Usage | undefined;
  openCodeModels?: readonly OpenCodeModelAvailability[];
  geminiSignedOut: boolean;
  now: Date;
}

export type Event =
  | { kind: "model"; from: string | undefined; to: string }
  | { kind: "fallback"; from: string; to: string; reason: string }
  | { kind: "blocked"; provider: string; reason: string };

export interface Decision {
  config: AgentConfig;
  /** Env to add for antigravity agents. Empty for every other provider. */
  env: Record<string, string>;
  event: Event | null;
}

export const GEMINI = "antigravity";
export const CLAUDE = "claude";
export const OPENCODE = "opencode";
export const DEFAULT_OPENCODE_CAPS: Caps = { fiveHourPct: 90, weeklyPct: 90, monthlyPct: 95 };
export const OPENCODE_GO_PRIMARY_MODEL = "opencode-go/deepseek-v4.1-flash";
export const OPENCODE_GO_BACKUP_MODEL = "opencode-go/glm-5.3-flash";

export function isOpenCodeGoModel(model: string | undefined): boolean {
  return typeof model === "string" && model.startsWith("opencode-go/");
}

function isOpenCodeModelAvailable(
  modelId: string,
  openCodeModels: readonly OpenCodeModelAvailability[] | undefined,
): boolean {
  if (!openCodeModels || openCodeModels.length === 0) return true;
  const shortId = modelId.startsWith("opencode-go/") ? modelId.slice("opencode-go/".length) : modelId;
  const matches = openCodeModels.filter(
    (entry) =>
      entry.id === modelId ||
      entry.aliases?.includes(modelId) ||
      ((entry.provider === undefined || entry.provider === OPENCODE || entry.provider === "opencode-go") &&
        (entry.id === shortId || entry.aliases?.includes(shortId))),
  );
  return matches.some((entry) => entry.isSelectable !== false);
}

export const GEMINI_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
};

// Mode IDs as reported by `inspect_provider` (Paseo 0.17.5). A fallback never
// raises autonomy: "full-access" and "bypassPermissions" map to a safer mode.
const TO_CLAUDE_MODE: Record<string, string> = {
  default: "default",
  "accept-edits": "acceptEdits",
  auto: "auto",
  plan: "plan",
  "full-access": "acceptEdits",
};
const TO_GEMINI_MODE: Record<string, string> = {
  default: "default",
  acceptEdits: "accept-edits",
  auto: "auto",
  plan: "plan",
  bypassPermissions: "accept-edits",
};

/** Returns the configured fallback Gemini model if allowed, otherwise the first allowed Gemini model. */
export function allowedGeminiModel(settings: PolicySettings): string {
  return settings.geminiModels.includes(settings.fallback.geminiModel)
    ? settings.fallback.geminiModel
    : settings.geminiModels[0];
}

export const DEFAULT_POLL_SECONDS = 600;
export function pollWindowMs(pollSeconds: number = DEFAULT_POLL_SECONDS): number {
  return pollSeconds * 2000;
}
const DEFAULT_MAX_AGE_MS = pollWindowMs(DEFAULT_POLL_SECONDS);

function parseTimeMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function isFreshNumbers(usage: Usage, nowMs: number, maxAgeMs: number): boolean {
  const fetchedMs = parseTimeMs(usage.fetchedAt);
  return fetchedMs !== null && nowMs - fetchedMs <= maxAgeMs;
}

export interface CapStatus {
  readonly reason: string;
  /** Epoch ms when the capped period ends, or null if no reset time was reported. */
  readonly resetsAtMs: number | null;
}

function windowResetMs(usage: Usage, window: "fiveHour" | "weekly" | "monthly"): number | null {
  const specific =
    window === "fiveHour"
      ? usage.fiveHourResetsAt
      : window === "weekly"
        ? usage.weeklyResetsAt
        : usage.monthlyResetsAt;
  const raw = specific !== undefined ? specific : usage.resetsAt;
  return parseTimeMs(raw);
}

/** Checks whether usage is over its cap and returns the reason plus period reset time. */
export function capCheck(
  usage: Usage | undefined,
  caps: Caps,
  now: Date,
  maxAgeMs: number = DEFAULT_MAX_AGE_MS,
  options?: { keepCappedUntilReset?: boolean },
): CapStatus | null {
  if (!usage) return null;
  const nowMs = now.getTime();
  const limitMs = parseTimeMs(usage.limitUntil);
  const limited = limitMs !== null && limitMs > nowMs;

  let fiveHourReason: string | null = null;
  let fiveHourReset: number | null = null;
  let weeklyReason: string | null = null;
  let weeklyReset: number | null = null;
  let monthlyReason: string | null = null;
  let monthlyReset: number | null = null;

  if (isFreshNumbers(usage, nowMs, maxAgeMs) || options?.keepCappedUntilReset) {
    const fhReset = windowResetMs(usage, "fiveHour");
    if ((fhReset === null || fhReset > nowMs) && usage.fiveHourPct !== null && usage.fiveHourPct >= caps.fiveHourPct) {
      fiveHourReason = `5h window at ${Math.round(usage.fiveHourPct)}% (cap ${caps.fiveHourPct}%)`;
      fiveHourReset = fhReset;
    }

    const wkReset = windowResetMs(usage, "weekly");
    if ((wkReset === null || wkReset > nowMs) && usage.weeklyPct !== null && usage.weeklyPct >= caps.weeklyPct) {
      weeklyReason = `weekly window at ${Math.round(usage.weeklyPct)}% (cap ${caps.weeklyPct}%)`;
      weeklyReset = wkReset;
    }

    const moReset = windowResetMs(usage, "monthly");
    if (
      caps.monthlyPct !== undefined &&
      (moReset === null || moReset > nowMs) &&
      usage.monthlyPct !== null &&
      usage.monthlyPct !== undefined &&
      usage.monthlyPct >= caps.monthlyPct
    ) {
      monthlyReason = `monthly window at ${Math.round(usage.monthlyPct)}% (cap ${caps.monthlyPct}%)`;
      monthlyReset = moReset;
    }
  }

  const reason = limited ? "limit message" : (fiveHourReason ?? weeklyReason ?? monthlyReason);
  if (!reason) return null;

  const resetCandidates = [
    ...(limited && limitMs !== null ? [limitMs] : []),
    ...(fiveHourReason !== null && fiveHourReset !== null ? [fiveHourReset] : []),
    ...(weeklyReason !== null && weeklyReset !== null ? [weeklyReset] : []),
    ...(monthlyReason !== null && monthlyReset !== null ? [monthlyReset] : []),
  ];
  return {
    reason,
    resetsAtMs: resetCandidates.length > 0 ? Math.max(...resetCandidates) : null,
  };
}

/** Returns why the usage is over its cap, or null. Unknown, stale, or reset numbers never count as over. */
export function overCap(
  usage: Usage | undefined,
  caps: Caps,
  now: Date,
  maxAgeMs: number = DEFAULT_MAX_AGE_MS,
  options?: { keepCappedUntilReset?: boolean },
): string | null {
  return capCheck(usage, caps, now, maxAgeMs, options)?.reason ?? null;
}

function clampClaudeProfileMode(
  sourceMode: AgentConfig["modeId"],
  profileModeId: string | null | undefined,
  preserveReadOnly: boolean,
): string {
  if (sourceMode === "plan") return "plan";
  if (preserveReadOnly) return "auto";
  if (profileModeId === "bypassPermissions" || profileModeId === "full-access") return "acceptEdits";
  return profileModeId ?? (TO_CLAUDE_MODE[sourceMode ?? "default"] ?? "default");
}

function fallbackSystemPrompt(source: AgentConfig, profile: ProfileLike): string | undefined {
  if (isReadOnlyConfig(source)) return source.systemPrompt;
  return typeof profile.systemPrompt === "string" && profile.systemPrompt.trim().length > 0
    ? profile.systemPrompt
    : source.systemPrompt;
}

function toClaude(
  config: AgentConfig,
  role: Role,
  profiles: readonly ProfileLike[],
  settings: PolicySettings,
): AgentConfig {
  const roleEntry = role !== "unknown" ? settings.fallback.claudeByRole?.[role] : undefined;
  const value = roleEntry ?? settings.fallback.claudeModel;
  const profile = profiles.find((entry) => entry.provider === CLAUDE && entry.id === value);
  // The Antigravity reviewer uses a full-access provider mode. Keep the
  // reviewer's intent when moving to a Claude mode that supports the guard.
  const preserveReadOnly = isReadOnlyConfig(config) ||
    (role === "reviewer" && config.modeId === "full-access" &&
      config.systemPrompt?.trimStart().startsWith(READ_ONLY_MARKER) === true);
  if (profile) {
    const profilePrompt = preserveReadOnly ? config.systemPrompt : fallbackSystemPrompt(config, profile);
    return {
      ...config,
      provider: CLAUDE,
      model: profile.model ?? settings.fallback.claudeModel,
      modeId: clampClaudeProfileMode(config.modeId, profile.modeId, preserveReadOnly),
      thinkingOptionId: profile.thinkingOptionId ?? undefined,
      ...(profilePrompt !== undefined ? { systemPrompt: profilePrompt } : {}),
      providerOptions: undefined,
    };
  }
  return {
    ...config,
    provider: CLAUDE,
    model: value,
    modeId: clampClaudeProfileMode(config.modeId, undefined, preserveReadOnly),
    thinkingOptionId: undefined,
    providerOptions: undefined,
  };
}

const GEMINI_BY_ROLE: Readonly<Record<Exclude<Role, "unknown">, string>> = {
  orchestrator: "orchestrator",
  implementer: "implementer",
  explorer: "explorer",
  reviewer: "reviewer",
  router: "router",
};

function clampGeminiProfileMode(
  source: Pick<AgentConfig, "modeId" | "systemPrompt">,
  profileModeId: string | null | undefined,
): string {
  if (source.modeId === "plan") return "plan";
  if (isReadOnlyConfig(source)) return "auto";
  if (profileModeId === "full-access") return "accept-edits";
  return profileModeId ?? (TO_GEMINI_MODE[source.modeId ?? "default"] ?? "default");
}

function toGemini(
  config: AgentConfig,
  settings: PolicySettings,
  role: Role = "unknown",
  profiles: readonly ProfileLike[] = [],
): AgentConfig {
  const profileId = role !== "unknown" ? GEMINI_BY_ROLE[role] : undefined;
  const profile = profileId ? profiles.find((entry) => entry.provider === GEMINI && entry.id === profileId) : undefined;
  if (profile) {
    const profilePrompt = fallbackSystemPrompt(config, profile);
    const model =
      profile.model && settings.geminiModels.includes(profile.model) ? profile.model : allowedGeminiModel(settings);
    return {
      ...config,
      provider: GEMINI,
      model,
      modeId: clampGeminiProfileMode(config, profile.modeId),
      thinkingOptionId: profile.thinkingOptionId ?? undefined,
      ...(profilePrompt !== undefined ? { systemPrompt: profilePrompt } : {}),
      providerOptions: undefined,
    };
  }
  return {
    ...config,
    provider: GEMINI,
    model: allowedGeminiModel(settings),
    modeId: TO_GEMINI_MODE[config.modeId ?? "default"] ?? "default",
    thinkingOptionId: undefined,
    providerOptions: undefined,
  };
}

function normalizeGeminiModel(config: AgentConfig, settings: PolicySettings): {
  config: AgentConfig;
  event: Event | null;
} {
  if (config.model && settings.geminiModels.includes(config.model)) {
    return { config, event: null };
  }
  const to = allowedGeminiModel(settings);
  return {
    config: { ...config, model: to },
    event: { kind: "model", from: config.model, to },
  };
}

/** Merges the policy decision back into an `agent.create.before` request config. */
export function mergeAgentConfig<T extends AgentConfig>(original: T, decided: AgentConfig): T {
  if (decided.provider !== original.provider) {
    return {
      ...original,
      provider: decided.provider,
      model: decided.model,
      modeId: decided.modeId,
      thinkingOptionId: decided.thinkingOptionId,
      systemPrompt: decided.systemPrompt,
      providerOptions: undefined,
    };
  }
  if (decided.model !== original.model) {
    return {
      ...original,
      model: decided.model,
      providerOptions: undefined,
    };
  }
  return original;
}

export function decide(input: PolicyInput): Decision {
  const { config, role, profiles, settings, gemini, claude, opencodeGo, openCodeModels, geminiSignedOut, now } = input;
  const mode = settings.providerMode ?? "auto";
  const maxAgeMs = pollWindowMs(settings.pollSeconds ?? DEFAULT_POLL_SECONDS);
  if (config.provider === OPENCODE && isOpenCodeGoModel(config.model)) {
    const opencodeOver = overCap(opencodeGo, settings.caps.opencode ?? DEFAULT_OPENCODE_CAPS, now, maxAgeMs, {
      keepCappedUntilReset: true,
    });
    if (opencodeOver) {
      return {
        config,
        env: {},
        event: { kind: "blocked", provider: OPENCODE, reason: `OpenCode Go: ${opencodeOver}` },
      };
    }
    if (
      config.model === OPENCODE_GO_PRIMARY_MODEL &&
      !isOpenCodeModelAvailable(OPENCODE_GO_PRIMARY_MODEL, openCodeModels)
    ) {
      if (isOpenCodeModelAvailable(OPENCODE_GO_BACKUP_MODEL, openCodeModels)) {
        return {
          config: { ...config, model: OPENCODE_GO_BACKUP_MODEL },
          env: {},
          event: { kind: "model", from: config.model, to: OPENCODE_GO_BACKUP_MODEL },
        };
      }
      return {
        config,
        env: {},
        event: {
          kind: "blocked",
          provider: OPENCODE,
          reason: `OpenCode Go: ${OPENCODE_GO_PRIMARY_MODEL} and ${OPENCODE_GO_BACKUP_MODEL} are unavailable`,
        },
      };
    }
    if (config.model && !isOpenCodeModelAvailable(config.model, openCodeModels)) {
      return {
        config,
        env: {},
        event: { kind: "blocked", provider: OPENCODE, reason: `OpenCode Go: ${config.model} is unavailable` },
      };
    }
    return { config, env: {}, event: null };
  }
  const geminiOver = overCap(gemini, settings.caps.gemini, now, maxAgeMs);
  const claudeOver = overCap(claude, settings.caps.claude, now, maxAgeMs);
  const geminiIssue = geminiSignedOut ? "sign in required" : geminiOver;

  if (mode === "claude-only") {
    if (claudeOver) {
      return {
        config,
        env: config.provider === GEMINI ? { ...GEMINI_ENV } : {},
        event: { kind: "blocked", provider: CLAUDE, reason: `Claude: ${claudeOver}; provider mode is claude-only` },
      };
    }
    if (config.provider === GEMINI) {
      return {
        config: toClaude(config, role, profiles, settings),
        env: {},
        event: null,
      };
    }
    return { config, env: {}, event: null };
  }

  if (mode === "antigravity-only") {
    if (geminiIssue) {
      return {
        config,
        env: config.provider === GEMINI ? { ...GEMINI_ENV } : {},
        event: {
          kind: "blocked",
          provider: GEMINI,
          reason: `Antigravity: ${geminiIssue}; provider mode is antigravity-only`,
        },
      };
    }
    if (config.provider === CLAUDE) {
      return {
        config: toGemini(config, settings, role, profiles),
        env: { ...GEMINI_ENV },
        event: null,
      };
    }
    const normalized = normalizeGeminiModel(config, settings);
    return { config: normalized.config, env: { ...GEMINI_ENV }, event: normalized.event };
  }

  if (config.provider === GEMINI) {
    const normalized = normalizeGeminiModel(config, settings);
    if (!geminiIssue) {
      return {
        config: normalized.config,
        env: { ...GEMINI_ENV },
        event: normalized.event,
      };
    }
    const reason = `Antigravity: ${geminiIssue}`;
    if (settings.fallback.enabled && !claudeOver) {
      return {
        config: toClaude(config, role, profiles, settings),
        env: {},
        event: { kind: "fallback", from: GEMINI, to: CLAUDE, reason },
      };
    }
    const blocked = claudeOver ? `${reason}; Claude: ${claudeOver}` : `${reason}; fallback is off`;
    return {
      config: normalized.config,
      env: { ...GEMINI_ENV },
      event: { kind: "blocked", provider: GEMINI, reason: blocked },
    };
  }

  if (config.provider === CLAUDE && claudeOver) {
    const reason = `Claude: ${claudeOver}`;
    if (settings.fallback.enabled && !geminiIssue) {
      return {
        config: toGemini(config, settings),
        env: { ...GEMINI_ENV },
        event: { kind: "fallback", from: CLAUDE, to: GEMINI, reason },
      };
    }
    const blocked = geminiIssue ? `${reason}; Antigravity: ${geminiIssue}` : `${reason}; fallback is off`;
    return {
      config,
      env: {},
      event: { kind: "blocked", provider: CLAUDE, reason: blocked },
    };
  }

  return { config, env: {}, event: null };
}
