import os from "node:os";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { z } from "zod";
import type { guardSettings } from "../shared/settings.ts";
import type { GuardStatus } from "../shared/rpc.ts";
import {
  DEFAULT_OPENCODE_CAPS,
  GEMINI_ENV,
  overCap,
  pollWindowMs,
  type PolicySettings,
  type ThirdPartyUsage,
  type Usage,
} from "./policy.ts";
import {
  AUTH_ERROR_MESSAGE,
  isAuthFailureText,
  parseAgyReport,
  parseClaudeUsage,
  parseOpenCodeGoUsage,
  unknownUsage,
  withAge,
  type AgyReport,
} from "./usage.ts";

export type Settings = z.output<typeof guardSettings.schema>;
export type ExecFn = typeof execCommand;
export type FetchFn = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const OPENCODE_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const OPENCODE_TIMEOUT_MS = 5_000;

const AGY_TIMEOUT_MS = 20_000;
const AUTH_RECHECK_COOLDOWN_MS = 60_000;
const AUTH_TIMER_RECHECK_SECONDS = 300;
const AUTH_TIMER_MARGIN_MS = 5_000;
// From the daemon environment, not from settings: a settings value would let any
// client of the host choose the program that runs here.
const AGY_COMMAND = process.env.AGY_COMMAND?.trim() || "agy";
const CLAUDE_TIMEOUT_MS = 5_000;

export function policySettings(settings: Settings): PolicySettings {
  return {
    providerMode: settings.providerMode,
    caps: settings.caps,
    fallback: settings.fallback,
    geminiModels: settings.geminiModels,
    pollSeconds: settings.pollSeconds,
  };
}

/** A limit message stays in force until it expires, even if a newer report looks fine. */
function keepLimit(next: Usage, previous: Usage | undefined, now: Date): Usage {
  const until = previous?.limitUntil;
  if (!until || Date.parse(until) <= now.getTime()) return next;
  return { ...next, limitUntil: until, estimate: true };
}

function hasNumbers(usage: Usage | undefined): usage is Usage {
  return Boolean(usage && (usage.fiveHourPct !== null || usage.weeklyPct !== null));
}

function mergeOpenCodeGoUsage(next: Usage, previous: Usage | undefined): Usage {
  if (!previous || previous.error) return next;
  if (next.error) return { ...previous, estimate: true };

  let partial = false;
  const pick = (
    nextPct: number | null | undefined,
    nextReset: string | null | undefined,
    prevPct: number | null | undefined,
    prevReset: string | null | undefined,
  ): { pct: number | null; resetsAt: string | null } => {
    if (nextPct !== null && nextPct !== undefined) {
      return { pct: nextPct, resetsAt: nextReset ?? null };
    }
    if (prevPct !== null && prevPct !== undefined) {
      partial = true;
      return { pct: prevPct, resetsAt: prevReset ?? null };
    }
    return { pct: null, resetsAt: null };
  };

  const fiveHour = pick(next.fiveHourPct, next.fiveHourResetsAt, previous.fiveHourPct, previous.fiveHourResetsAt);
  const weekly = pick(next.weeklyPct, next.weeklyResetsAt, previous.weeklyPct, previous.weeklyResetsAt);
  const monthly = pick(next.monthlyPct, next.monthlyResetsAt, previous.monthlyPct, previous.monthlyResetsAt);
  if (!partial) return next;

  const resetsAt =
    [fiveHour, weekly, monthly]
      .filter((w): w is { pct: number; resetsAt: string } => w.pct !== null && w.resetsAt !== null)
      .sort((a, b) => b.pct - a.pct)[0]?.resetsAt ?? null;

  return {
    ...next,
    fiveHourPct: fiveHour.pct,
    weeklyPct: weekly.pct,
    monthlyPct: monthly.pct,
    fiveHourResetsAt: fiveHour.resetsAt,
    weeklyResetsAt: weekly.resetsAt,
    monthlyResetsAt: monthly.resetsAt,
    resetsAt,
    estimate: true,
  };
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function streamOf(error: unknown, key: "stdout" | "stderr"): string | null {
  if (typeof error !== "object" || error === null || !(key in error)) return null;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

/** Holds the last usage for the host's single Google account, Claude, and OpenCode Go. One instance per plugin process. */
export class Guard {
  gemini: Usage | undefined;
  thirdParty: ThirdPartyUsage | null = null;
  lastSuccessfulThirdParty: ThirdPartyUsage | null = null;
  claude: Usage | undefined;
  opencodeGo: Usage | undefined;
  authBlocked = false;
  readonly sentSwitchHints = new Set<string>();
  readonly sentPaceAlerts = new Set<string>();
  private authRecheckCooldownUntil: number | null = null;
  private geminiPoll: Promise<AgyReport> | null = null;
  private claudePoll: Promise<void> | null = null;
  private opencodePoll: Promise<void> | null = null;
  private readonly exec: ExecFn;
  private readonly now: () => number;
  private readonly fetchFn: FetchFn;
  private readonly openCodeApiKey: string | undefined;

  constructor(
    exec: ExecFn = execCommand,
    now: () => number = Date.now,
    options?: { fetch?: FetchFn; openCodeApiKey?: string },
  ) {
    this.exec = exec;
    this.now = now;
    this.fetchFn = options?.fetch ?? (globalThis.fetch as unknown as FetchFn);
    this.openCodeApiKey = options?.openCodeApiKey;
  }

  async readGemini(settings: Settings): Promise<AgyReport> {
    const fetchedAt = new Date(this.now()).toISOString();
    // execCommand replaces the environment, so start from the daemon's own.
    const env = { ...process.env, ...GEMINI_ENV };
    const groups = settings.geminiUsageGroups;
    try {
      const { stdout } = await this.exec(AGY_COMMAND, ["usage", "--json"], {
        cwd: os.homedir(),
        env,
        timeout: AGY_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
      return parseAgyReport(stdout, fetchedAt, groups);
    } catch (error) {
      const stdout = streamOf(error, "stdout") ?? "";
      const stderr = streamOf(error, "stderr") ?? "";
      const combined = `${stdout} ${stderr} ${errorText(error)}`.trim();
      if (combined && isAuthFailureText(combined)) {
        return { gemini: unknownUsage(AUTH_ERROR_MESSAGE, fetchedAt), thirdParty: null, authError: true };
      }
      if (stdout.trim()) return parseAgyReport(stdout, fetchedAt, groups);
      return {
        gemini: unknownUsage("agy usage command failed or timed out. Check that this host is signed in.", fetchedAt),
        thirdParty: null,
        authError: false,
      };
    }
  }

  /** Polls the single host agy account. Concurrent callers share one run. */
  async pollGemini(settings: Settings, options?: { manual?: boolean }): Promise<AgyReport> {
    if (!this.geminiPoll) {
      const run = async () => {
        const wasAuthBlocked = this.authBlocked;
        const report = await this.readGemini(settings);
        const now = new Date(this.now());
        if (report.authError) {
          this.authBlocked = true;
          this.authRecheckCooldownUntil = wasAuthBlocked ? now.getTime() + AUTH_RECHECK_COOLDOWN_MS : null;
          this.gemini = report.gemini;
          this.thirdParty = null;
          this.lastSuccessfulThirdParty = null;
          this.sentSwitchHints.clear();
          this.sentPaceAlerts.clear();
          return report;
        }
        if (!report.gemini.error) {
          this.authBlocked = false;
          this.authRecheckCooldownUntil = null;
          this.gemini = keepLimit(report.gemini, this.gemini, now);
          this.thirdParty = report.thirdParty;
          return report;
        }
        if (wasAuthBlocked) {
          this.authRecheckCooldownUntil = now.getTime() + AUTH_RECHECK_COOLDOWN_MS;
        }
        const previousGood = hasNumbers(this.gemini) ? this.gemini : null;
        const next = previousGood ? { ...previousGood, estimate: true, error: report.gemini.error } : report.gemini;
        this.gemini = keepLimit(next, this.gemini, now);
        return report;
      };
      this.geminiPoll = run().finally(() => {
        this.geminiPoll = null;
      });
    }
    const report = await this.geminiPoll;
    if (options?.manual && !report.authError && !report.gemini.error && this.gemini) {
      this.gemini = { ...report.gemini, limitUntil: null };
    }
    return report;
  }

  async pollClaude(paseo: PluginHandlerContext["paseo"]): Promise<void> {
    if (!this.claudePoll) {
      const run = async () => {
        const fetchedAt = new Date(this.now()).toISOString();
        let next: Usage;
        try {
          next = parseClaudeUsage(
            await withTimeout(paseo.providers.listUsage(), CLAUDE_TIMEOUT_MS, "Claude usage"),
            fetchedAt,
          );
        } catch (error) {
          next = unknownUsage(error instanceof Error ? error.message.slice(0, 200) : "Claude usage failed", fetchedAt);
        }
        // Keep the last good numbers when a refresh fails, but flag them.
        if (next.error && this.claude && !this.claude.error) next = { ...this.claude, estimate: true };
        this.claude = keepLimit(next, this.claude, new Date(this.now()));
      };
      this.claudePoll = run().finally(() => {
        this.claudePoll = null;
      });
    }
    return this.claudePoll;
  }

  /**
   * True when an auth-blocked state may be re-checked: allows one immediate re-check
   * after the first auth error, then enforces a cooldown on repeated failures.
   */
  canRecheckAuth(now: Date): boolean {
    if (!this.authBlocked) return false;
    return this.authRecheckCooldownUntil === null || now.getTime() >= this.authRecheckCooldownUntil;
  }

  /**
   * True when the poll timer should re-check an auth-blocked Gemini state: waits at least
   * 5 minutes (or pollSeconds if longer) with a small margin so exact timer ticks are not skipped.
   */
  canRecheckAuthOnTimer(settings: Settings, now: Date): boolean {
    if (!this.canRecheckAuth(now)) return false;
    if (!this.gemini?.fetchedAt) return true;
    const fetchedMs = Date.parse(this.gemini.fetchedAt);
    if (Number.isNaN(fetchedMs)) return true;
    const intervalMs = Math.max(settings.pollSeconds, AUTH_TIMER_RECHECK_SECONDS) * 1000;
    return now.getTime() - fetchedMs >= intervalMs - AUTH_TIMER_MARGIN_MS;
  }

  /** True when the Gemini numbers are missing or older than one poll interval. */
  geminiStale(settings: Settings, now: Date): boolean {
    if (!this.gemini?.fetchedAt) return true;
    return now.getTime() - Date.parse(this.gemini.fetchedAt) > settings.pollSeconds * 1000;
  }

  /** True when the Claude numbers are missing or older than one poll interval. */
  claudeStale(settings: Settings, now: Date): boolean {
    if (!this.claude?.fetchedAt) return true;
    return now.getTime() - Date.parse(this.claude.fetchedAt) > settings.pollSeconds * 1000;
  }

  private resolveOpenCodeApiKey(): string | null {
    return this.openCodeApiKey?.trim() || process.env.OPENCODE_GO_API_KEY?.trim() || null;
  }

  async pollOpenCodeGo(): Promise<void> {
    if (!this.opencodePoll) {
      const run = async () => {
        const fetchedAt = new Date(this.now()).toISOString();
        const key = this.resolveOpenCodeApiKey();
        if (!key) {
          this.opencodeGo = unknownUsage("OpenCode Go API key not configured", fetchedAt);
          return;
        }
        let next: Usage;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), OPENCODE_TIMEOUT_MS);
        try {
          const response = await withTimeout(
            this.fetchFn(OPENCODE_USAGE_URL, {
              headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
              signal: controller.signal,
            }),
            OPENCODE_TIMEOUT_MS,
            "OpenCode Go usage",
          );
          const body = await response.text();
          next = parseOpenCodeGoUsage(body, fetchedAt);
          if (!response.ok && !next.error) {
            next = unknownUsage(`OpenCode Go usage HTTP ${response.status}`, fetchedAt);
          }
        } catch {
          next = unknownUsage("OpenCode Go usage request failed", fetchedAt);
        } finally {
          clearTimeout(timer);
        }
        this.opencodeGo = keepLimit(mergeOpenCodeGoUsage(next, this.opencodeGo), this.opencodeGo, new Date(this.now()));
      };
      this.opencodePoll = run().finally(() => {
        this.opencodePoll = null;
      });
    }
    return this.opencodePoll;
  }

  /** True when the OpenCode Go numbers are missing or older than one poll interval. */
  opencodeStale(settings: Settings, now: Date): boolean {
    if (!this.opencodeGo?.fetchedAt) return true;
    return now.getTime() - Date.parse(this.opencodeGo.fetchedAt) > settings.pollSeconds * 1000;
  }

  /** Usage as the policy sees it: reports older than two intervals count as estimates. */
  snapshot(
    settings: Settings,
    now: Date,
  ): { gemini: Usage | undefined; claude: Usage | undefined; opencodeGo: Usage | undefined } {
    const maxAge = pollWindowMs(settings.pollSeconds);
    return {
      gemini: this.gemini ? withAge(this.gemini, now, maxAge) : undefined,
      claude: this.claude ? withAge(this.claude, now, maxAge) : undefined,
      opencodeGo: this.opencodeGo ? withAge(this.opencodeGo, now, maxAge) : undefined,
    };
  }

  status(settings: Settings, now: Date = new Date()): GuardStatus {
    const policy = policySettings(settings);
    const { gemini, claude, opencodeGo } = this.snapshot(settings, now);
    const maxAgeMs = pollWindowMs(settings.pollSeconds);
    return {
      gemini: {
        over: overCap(gemini, policy.caps.gemini, now, maxAgeMs),
        usage: gemini ?? null,
        thirdParty: this.thirdParty,
      },
      claude: {
        over: overCap(claude, policy.caps.claude, now, maxAgeMs),
        usage: claude ?? null,
      },
      opencode: {
        over: overCap(opencodeGo, policy.caps.opencode ?? DEFAULT_OPENCODE_CAPS, now, maxAgeMs, {
          keepCappedUntilReset: true,
        }),
        usage: opencodeGo ?? null,
      },
    };
  }
}
