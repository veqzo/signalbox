// Parsers for usage reports, limit messages, and usage alert detection.
// Pure and dependency-free so `node --test` runs it directly.
import type { ThirdPartyUsage, Usage } from "./policy.ts";

const FIVE_HOURS = 5 * 3600;
const WEEK = 7 * 86400;

export const AUTH_ERROR_MESSAGE = "Sign in required: run `agy`, then /login";
const AUTH_FAILURE_PATTERN =
  /sign(?:ed)?[ -]?in|log(?:ged)?[ -]?in|eligib|authenticat|accounts\.google\.com|token (?:expired|invalid|revoked)|unauthori[sz]ed|unauthenticated/i;
const THIRD_PARTY_GROUP = /claude\s*(?:and|&)\s*gpt/i;

export function isAuthFailureText(text: string): boolean {
  return AUTH_FAILURE_PATTERN.test(text);
}

export function unknownUsage(error: string | null, fetchedAt: string | null = null): Usage {
  return {
    fiveHourPct: null,
    weeklyPct: null,
    monthlyPct: null,
    resetsAt: null,
    fiveHourResetsAt: null,
    weeklyResetsAt: null,
    monthlyResetsAt: null,
    fetchedAt,
    estimate: true,
    limitUntil: null,
    error,
  };
}

interface Window {
  kind: "fiveHour" | "weekly";
  usedPct: number;
  resetsAt: string | null;
}

export interface AgyReport {
  gemini: Usage;
  thirdParty: ThirdPartyUsage | null;
  authError: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usedPctFromFraction(remainingFraction: number): number {
  const clamped = Math.min(100, Math.max(0, (1 - remainingFraction) * 100));
  return Math.round(clamped * 100) / 100;
}

function summarize(windows: Window[], fetchedAt: string): Usage {
  const worst = (kind: Window["kind"]) =>
    windows.filter((window) => window.kind === kind).sort((a, b) => b.usedPct - a.usedPct)[0];
  const five = worst("fiveHour");
  const week = worst("weekly");
  const resets = [five, week]
    .filter((window): window is Window => window !== undefined && window.resetsAt !== null)
    .sort((a, b) => b.usedPct - a.usedPct);
  return {
    fiveHourPct: five?.usedPct ?? null,
    weeklyPct: week?.usedPct ?? null,
    resetsAt: resets[0]?.resetsAt ?? null,
    fiveHourResetsAt: five?.resetsAt ?? null,
    weeklyResetsAt: week?.resetsAt ?? null,
    fetchedAt,
    estimate: false,
    limitUntil: null,
    error: null,
  };
}

function extractThirdParty(groups: Record<string, unknown>[]): ThirdPartyUsage | null {
  let fiveHourPct: number | null = null;
  let weeklyPct: number | null = null;

  for (const group of groups) {
    const groupName = typeof group.name === "string" ? group.name : "";
    const isThirdPartyGroup = THIRD_PARTY_GROUP.test(groupName);
    if (!Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket) || bucket.disabled === true) continue;
      if (typeof bucket.remaining_fraction !== "number") continue;
      const id = typeof bucket.id === "string" ? bucket.id : "";
      const window = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
      if (id === "3p-5h" || (isThirdPartyGroup && window === "5h")) {
        fiveHourPct = usedPctFromFraction(bucket.remaining_fraction);
      } else if (id === "3p-weekly" || (isThirdPartyGroup && window === "weekly")) {
        weeklyPct = usedPctFromFraction(bucket.remaining_fraction);
      }
    }
  }

  if (fiveHourPct === null && weeklyPct === null) return null;
  return { fiveHourPct, weeklyPct };
}

/**
 * Parses `agy usage --json`. Returns Gemini usage, separate third-party
 * (Claude and GPT) usage, and whether the response indicates an auth failure.
 */
export function parseAgyReport(stdout: string, fetchedAt: string, groups = "gemini"): AgyReport {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    if (isAuthFailureText(stdout)) {
      return { gemini: unknownUsage(AUTH_ERROR_MESSAGE, fetchedAt), thirdParty: null, authError: true };
    }
    return { gemini: unknownUsage("agy returned no JSON", fetchedAt), thirdParty: null, authError: false };
  }
  if (!isRecord(data)) {
    return { gemini: unknownUsage("agy returned an unexpected format", fetchedAt), thirdParty: null, authError: false };
  }
  if (data.status !== "SUCCESS") {
    // Only sign-in failures stop the timer; other failures (network, timeout) retry on the next poll.
    const detail = typeof data.error === "string" ? data.error : `status ${String(data.status)}`;
    if (isAuthFailureText(detail) || isAuthFailureText(String(data.response ?? ""))) {
      return { gemini: unknownUsage(AUTH_ERROR_MESSAGE, fetchedAt), thirdParty: null, authError: true };
    }
    return {
      gemini: unknownUsage(`agy usage failed: ${detail.slice(0, 200)}`, fetchedAt),
      thirdParty: null,
      authError: false,
    };
  }
  const command = isRecord(data.command) ? data.command : null;
  const reported = command && isRecord(command.data) ? command.data.groups : null;
  if (command?.name !== "usage" || !Array.isArray(reported)) {
    const detail = [data.error, data.response].filter((value): value is string => typeof value === "string").join(" ");
    if (isAuthFailureText(detail || stdout)) {
      return { gemini: unknownUsage(AUTH_ERROR_MESSAGE, fetchedAt), thirdParty: null, authError: true };
    }
    return { gemini: unknownUsage("agy returned no usage groups", fetchedAt), thirdParty: null, authError: false };
  }
  const named = reported.filter(
    (group): group is Record<string, unknown> => isRecord(group) && Array.isArray(group.buckets),
  );
  const filter = groups.toLowerCase();
  const matching = named.filter((group) => typeof group.name === "string" && group.name.toLowerCase().includes(filter));
  const windows: Window[] = [];
  for (const group of matching.length > 0 ? matching : named) {
    if (!Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket) || bucket.disabled === true) continue;
      if (typeof bucket.remaining_fraction !== "number") continue;
      const window = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
      const kind = window === "5h" ? "fiveHour" : window === "weekly" ? "weekly" : null;
      if (!kind) continue;
      windows.push({
        kind,
        usedPct: usedPctFromFraction(bucket.remaining_fraction),
        resetsAt: typeof bucket.reset_time === "string" ? bucket.reset_time : null,
      });
    }
  }
  const thirdParty = extractThirdParty(named);
  if (windows.length === 0) {
    return { gemini: unknownUsage("agy reported no 5h or weekly quota", fetchedAt), thirdParty, authError: false };
  }
  return { gemini: summarize(windows, fetchedAt), thirdParty, authError: false };
}

/**
 * Parses `agy usage --json`. Only model groups whose name matches `groups`
 * count (all groups when none match). Inside them the bucket with the highest
 * use wins.
 */
export function parseAgyUsage(stdout: string, fetchedAt: string, groups = "gemini"): Usage {
  return parseAgyReport(stdout, fetchedAt, groups).gemini;
}

function windowKind(window: Record<string, unknown>): Window["kind"] | null {
  if (window.durationSeconds === FIVE_HOURS) return "fiveHour";
  if (window.durationSeconds === WEEK) return "weekly";
  const name = `${String(window.id ?? "")} ${String(window.label ?? "")}`.toLowerCase();
  if (/five_hour|\b5h\b|session/.test(name)) return "fiveHour";
  if (/seven_day|weekly|\bweek\b/.test(name)) return "weekly";
  return null;
}

/** Picks the Claude entry from `paseo.providers.listUsage()` (Paseo 0.17.5 payload). */
export function parseClaudeUsage(payload: unknown, fetchedAt: string): Usage {
  const providers = isRecord(payload) && Array.isArray(payload.providers) ? payload.providers : [];
  const claude = providers.find((entry) => isRecord(entry) && entry.providerId === "claude");
  if (!isRecord(claude)) return unknownUsage("Paseo reported no Claude usage", fetchedAt);
  if (claude.status !== "available") {
    const detail = typeof claude.error === "string" ? claude.error : String(claude.status);
    return unknownUsage(`Claude usage ${detail.slice(0, 200)}`, fetchedAt);
  }
  const reported = typeof claude.fetchedAt === "string" ? claude.fetchedAt : fetchedAt;
  const windows: Window[] = [];
  for (const window of Array.isArray(claude.windows) ? claude.windows : []) {
    if (!isRecord(window)) continue;
    const kind = windowKind(window);
    const used =
      typeof window.usedPct === "number"
        ? window.usedPct
        : typeof window.remainingPct === "number"
          ? 100 - window.remainingPct
          : null;
    if (!kind || used === null) continue;
    windows.push({ kind, usedPct: used, resetsAt: typeof window.resetsAt === "string" ? window.resetsAt : null });
  }
  if (windows.length === 0) return unknownUsage("Claude usage has no 5h or weekly window", reported);
  return summarize(windows, reported);
}

function parseGoWindow(
  entry: unknown,
): { usedPct: number; resetsAt: string | null; rateLimited: boolean } | null {
  if (!isRecord(entry) || typeof entry.percent !== "number" || !Number.isFinite(entry.percent)) return null;
  const clamped = Math.min(100, Math.max(0, entry.percent));
  const rateLimited = entry.status === "rate-limited";
  const usedPct = rateLimited ? Math.max(clamped, 100) : clamped;
  const resetsAt = typeof entry.resetsAt === "string" ? entry.resetsAt : null;
  return { usedPct, resetsAt, rateLimited };
}

/**
 * Parses `GET https://opencode.ai/inference/go/v1/usage` JSON.
 * Maps `rolling` (5h), `weekly`, and `monthly` into a shared Go `Usage`.
 */
export function parseOpenCodeGoUsage(stdout: string, fetchedAt: string): Usage {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return unknownUsage("OpenCode Go returned no JSON", fetchedAt);
  }
  if (!isRecord(data)) {
    return unknownUsage("OpenCode Go returned an unexpected format", fetchedAt);
  }
  if (isRecord(data.error)) {
    return unknownUsage("OpenCode Go usage unavailable", fetchedAt);
  }
  const usage = isRecord(data.usage) ? data.usage : null;
  if (!usage) {
    return unknownUsage("OpenCode Go returned no usage object", fetchedAt);
  }
  const rolling = parseGoWindow(usage.rolling);
  const weekly = parseGoWindow(usage.weekly);
  const monthly = parseGoWindow(usage.monthly);
  if (!rolling && !weekly && !monthly) {
    return unknownUsage("OpenCode Go usage has no rolling, weekly, or monthly window", fetchedAt);
  }
  const resetCandidates = [rolling, weekly, monthly]
    .filter((w): w is NonNullable<typeof w> => w !== null && w.resetsAt !== null)
    .sort((a, b) => b.usedPct - a.usedPct);
  return {
    fiveHourPct: rolling?.usedPct ?? null,
    weeklyPct: weekly?.usedPct ?? null,
    monthlyPct: monthly?.usedPct ?? null,
    resetsAt: resetCandidates[0]?.resetsAt ?? null,
    fiveHourResetsAt: rolling?.resetsAt ?? null,
    weeklyResetsAt: weekly?.resetsAt ?? null,
    monthlyResetsAt: monthly?.resetsAt ?? null,
    fetchedAt,
    estimate: false,
    limitUntil: null,
    error: null,
  };
}

// Text that Claude Code and agy print when an account is out of quota. Short,
// rate-limit style retries (HTTP 429 with a quick retry) do not match.
const CLAUDE_LIMIT = /usage limit reached|hit your (?:usage |session |weekly )?limit|(?:5-hour|session|weekly|opus) limit reached|out of extra usage/i;
const GEMINI_LIMIT = /RESOURCE_EXHAUSTED|quota (?:exceeded|exhausted)|exhausted your (?:capacity|quota)|individual quota/i;
const OPENCODE_LIMIT =
  /opencode go[^\n]*(?:quota|allowance|usage limit)|(?:5-hour|weekly|monthly) (?:limit|allowance) (?:reached|exhausted)/i;

export function isLimitMessage(provider: string, text: string): boolean {
  if (provider === "claude") return CLAUDE_LIMIT.test(text);
  if (provider === "antigravity") return GEMINI_LIMIT.test(text);
  if (provider === "opencode") return OPENCODE_LIMIT.test(text);
  return false;
}

/**
 * Marks usage as capped after a limit message. The reset time comes from the
 * last report when it lies in the future; otherwise one hour is a guess, and
 * the usage is flagged as an estimate.
 */
export function markLimited(usage: Usage | undefined, now: Date): Usage {
  const base = usage ?? unknownUsage(null);
  const reported = base.resetsAt && Date.parse(base.resetsAt) > now.getTime() ? base.resetsAt : null;
  return {
    ...base,
    limitUntil: reported ?? new Date(now.getTime() + 3600_000).toISOString(),
    estimate: true,
  };
}

/** Old reports stay usable but are flagged, so the UI can label them. */
export function withAge(usage: Usage, now: Date, maxAgeMs: number): Usage {
  if (!usage.fetchedAt || usage.estimate) return usage;
  return now.getTime() - Date.parse(usage.fetchedAt) > maxAgeMs ? { ...usage, estimate: true } : usage;
}

export interface SwitchHint {
  kind: "5h" | "weekly";
  resetsAt: string | null;
  key: string;
  usedPct: number;
}

/**
 * Returns at most one switch hint per reset window when Gemini 5h or weekly
 * usage meets or exceeds `switchHintPct`. Mutates `sentKeys` so the same window
 * notifies only once, and clears a window's key when usage drops below the threshold.
 */
export function collectSwitchHints(usage: Usage | undefined, switchHintPct: number, sentKeys: Set<string>): SwitchHint[] {
  if (!usage || usage.error) return [];
  const checks: Array<{ kind: SwitchHint["kind"]; usedPct: number | null; resetsAt: string | null }> = [
    { kind: "5h", usedPct: usage.fiveHourPct, resetsAt: usage.fiveHourResetsAt ?? null },
    { kind: "weekly", usedPct: usage.weeklyPct, resetsAt: usage.weeklyResetsAt ?? null },
  ];
  const hints: SwitchHint[] = [];
  for (const entry of checks) {
    if (entry.usedPct === null) continue;
    const key = `switch-hint:${entry.kind}:${entry.resetsAt ?? "unknown"}`;
    if (entry.usedPct < switchHintPct) {
      sentKeys.delete(key);
      continue;
    }
    if (sentKeys.has(key)) continue;
    sentKeys.add(key);
    hints.push({ kind: entry.kind, resetsAt: entry.resetsAt, key, usedPct: entry.usedPct });
  }
  return hints;
}

export interface PaceAlert {
  key: string;
  usedPct: number;
  expectedPct: number;
  resetsAt: string;
}

const WEEK_MS = 7 * 86_400_000;

/**
 * Returns at most one pace alert per day of the Gemini week when weekly usage
 * exceeds an even pace through the week by more than `marginPct`. Mutates
 * `sentKeys` so the same day notifies only once.
 */
export function collectPaceAlerts(
  usage: Usage | undefined,
  marginPct: number,
  sentKeys: Set<string>,
  nowMs: number,
): PaceAlert[] {
  if (marginPct <= 0 || !usage || usage.error || usage.weeklyPct === null || !usage.weeklyResetsAt) {
    return [];
  }
  const resetMs = Date.parse(usage.weeklyResetsAt);
  if (Number.isNaN(resetMs)) return [];
  const elapsed = Math.min(WEEK_MS, Math.max(0, WEEK_MS - (resetMs - nowMs)));
  const expectedPct = (elapsed / WEEK_MS) * 100;
  if (usage.weeklyPct <= expectedPct + marginPct) return [];
  const key = `pace:${usage.weeklyResetsAt}:${Math.floor(elapsed / 86_400_000)}`;
  if (sentKeys.has(key)) return [];
  sentKeys.add(key);
  return [{ key, usedPct: usage.weeklyPct, expectedPct, resetsAt: usage.weeklyResetsAt }];
}

export interface MonthlyPaceEvaluation {
  readonly over: boolean;
  readonly monthlyPct: number;
  readonly elapsedPct: number;
  readonly marginPct: number;
}

export type MonthlyPaceResult =
  | { readonly ok: true; readonly evaluation: MonthlyPaceEvaluation }
  | { readonly ok: false; readonly reason: string };

/**
 * Evaluates whether monthly usage exceeds the elapsed fraction of the month
 * by more than `marginPct` percentage points, returning a skip reason when
 * usage data is missing, errored, or stale.
 */
export function assessMonthlyPace(
  usage: Usage | undefined,
  marginPct: number,
  nowMs: number,
): MonthlyPaceResult {
  if (!usage) return { ok: false, reason: "missing usage" };
  if (usage.error) return { ok: false, reason: `usage error: ${usage.error}` };
  if (typeof usage.monthlyPct !== "number") return { ok: false, reason: "missing monthlyPct" };
  const monthlyPct = usage.monthlyPct;
  let startMs: number;
  let endMs: number;
  const resetMs = usage.monthlyResetsAt ? Date.parse(usage.monthlyResetsAt) : Number.NaN;
  if (!Number.isNaN(resetMs)) {
    if (resetMs <= nowMs) {
      return { ok: false, reason: "stale reset time" };
    }
    const resetDate = new Date(resetMs);
    const prevMonthLastDay = new Date(Date.UTC(resetDate.getUTCFullYear(), resetDate.getUTCMonth(), 0)).getUTCDate();
    startMs = Date.UTC(
      resetDate.getUTCFullYear(),
      resetDate.getUTCMonth() - 1,
      Math.min(resetDate.getUTCDate(), prevMonthLastDay),
      resetDate.getUTCHours(),
      resetDate.getUTCMinutes(),
      resetDate.getUTCSeconds(),
      resetDate.getUTCMilliseconds(),
    );
    endMs = resetMs;
  } else {
    const nowDate = new Date(nowMs);
    startMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);
    endMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1);
  }
  const spanMs = endMs - startMs;
  const elapsedPct = spanMs > 0 ? Math.min(100, Math.max(0, ((nowMs - startMs) / spanMs) * 100)) : 0;
  return {
    ok: true,
    evaluation: {
      over: monthlyPct > elapsedPct + marginPct,
      monthlyPct,
      elapsedPct,
      marginPct,
    },
  };
}

/**
 * Evaluates whether monthly usage exceeds the elapsed fraction of the month
 * by more than `marginPct` percentage points. Returns null when usage is missing,
 * errored, or stale.
 */
export function evaluateMonthlyPace(
  usage: Usage | undefined,
  marginPct: number,
  nowMs: number,
): MonthlyPaceEvaluation | null {
  const result = assessMonthlyPace(usage, marginPct, nowMs);
  return result.ok ? result.evaluation : null;
}

/**
 * Returns a description when any third-party (Claude/GPT) window increased
 * between two successful polls, or null otherwise (including on the first poll).
 */
export function detectThirdPartyIncrease(
  previous: ThirdPartyUsage | null,
  current: ThirdPartyUsage | null,
): string | null {
  if (!previous || !current) return null;
  const changes: string[] = [];
  if (previous.fiveHourPct !== null && current.fiveHourPct !== null && current.fiveHourPct > previous.fiveHourPct) {
    changes.push(`5h ${Math.round(previous.fiveHourPct)}% -> ${Math.round(current.fiveHourPct)}%`);
  }
  if (previous.weeklyPct !== null && current.weeklyPct !== null && current.weeklyPct > previous.weeklyPct) {
    changes.push(`weekly ${Math.round(previous.weeklyPct)}% -> ${Math.round(current.weeklyPct)}%`);
  }
  return changes.length > 0 ? changes.join(", ") : null;
}
