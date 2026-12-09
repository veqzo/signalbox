// Shared harness for plugin-level tests (cap-alerts, auth-recheck). Not a test file itself.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { guardSettings } from "../shared/settings.ts";
import type { ExecFn, Settings } from "./guard.ts";
import type { ProfileLike } from "./roles.ts";

export function makeTempPaseoHome(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-agent-policy-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function makeSettings(overrides: Partial<Settings> = {}): Settings {
  const base = guardSettings.schema.parse({});
  return {
    ...base,
    pollSeconds: 600,
    ...overrides,
  };
}

export function agyJson(
  fiveRemaining: number,
  weekRemaining: number,
  fiveReset: string | null,
  weekReset: string | null,
): string {
  return JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: fiveRemaining, reset_time: fiveReset },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: weekRemaining, reset_time: weekReset },
            ],
          },
        ],
      },
    },
  });
}

export function createPluginHarness(options: {
  settings?: Settings;
  settingsInvalid?: boolean;
  claudeUsage?: () => {
    fiveHourPct: number;
    weeklyPct: number;
    fiveResetsAt: string | null;
    weeklyResetsAt: string | null;
  };
  openCodeModels?: () => Array<{
    provider: string;
    id: string;
    aliases?: string[];
    isSelectable?: boolean;
    label: string;
  }>;
  now?: () => number;
  shouldFailPush?: () => boolean;
}) {
  type RegisteredUsageSource = Parameters<PluginServerContext["registerUsageSource"]>[0];
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const usageSources: RegisteredUsageSource[] = [];
  const pushed: Array<{ title: string; body: string; key?: string; open?: { type: string; agentId: string } }> = [];
  let claudeCalls = 0;

  const settingsNow = options.settings ?? makeSettings();
  const server = {
    registerSettings: () => ({
      read: async () => options.settingsInvalid
        ? { status: "invalid" }
        : { status: "ready", revision: "1", values: settingsNow },
      subscribe: () => () => {},
    }),
    handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
      handlers.set(contract.name, handler);
    },
    registerProvider: () => {},
    registerUsageSource: (source: RegisteredUsageSource) => {
      usageSources.push(source);
    },
    registerWorktreeManager: () => () => {},
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => {};
    },
    on: () => () => {},
    before: () => () => {},
    notifications: {
      async send(input: { title: string; body: string; key?: string; open?: { type: string; agentId: string } }) {
        if (options.shouldFailPush?.()) return { status: "failed" };
        pushed.push(input);
        return { status: "sent" };
      },
    },
  } as unknown as PluginServerContext;

  const paseo = {
    config: {
      async get() {
        return { config: { agentProfiles: [] as ProfileLike[] } };
      },
    },
    providers: {
      ...(options.openCodeModels
        ? {
            async listModels(provider: string) {
              return {
                provider,
                models: provider === "opencode" ? options.openCodeModels?.() : [],
              };
            },
          }
        : {}),
      async listUsage() {
        claudeCalls++;
        const next = options.claudeUsage?.() ?? {
          fiveHourPct: 10,
          weeklyPct: 10,
          fiveResetsAt: new Date((options.now?.() ?? Date.now()) + 3600_000).toISOString(),
          weeklyResetsAt: new Date((options.now?.() ?? Date.now()) + 7 * 86400_000).toISOString(),
        };
        const fetchedAt = new Date(options.now?.() ?? Date.now()).toISOString();
        return {
          requestId: `req-${claudeCalls}`,
          fetchedAt,
          providers: [
            {
              providerId: "claude",
              status: "available",
              fetchedAt,
              windows: [
                { id: "five_hour", label: "5h", usedPct: next.fiveHourPct, durationSeconds: 5 * 3600, resetsAt: next.fiveResetsAt },
                { id: "seven_day", label: "Weekly", usedPct: next.weeklyPct, durationSeconds: 7 * 86400, resetsAt: next.weeklyResetsAt },
              ],
            },
          ],
        };
      },
    },
    agents: {
      ref: () => ({
        async refresh() {
          return null;
        },
        timeline: {
          async refetch() {
            return { entries: [] };
          },
        },
      }),
    },
  };

  return { server, hooks, handlers, usageSources, pushed, paseo, getClaudeCalls: () => claudeCalls };
}

/** Fake `agy usage`: fails with a Google sign-in error until `signIn()`, then reports usage. Counts calls. */
export function fakeAgy(options: { fiveRemaining?: number } = {}) {
  let signedIn = false;
  let calls = 0;
  const exec: ExecFn = async () => {
    calls += 1;
    if (!signedIn) {
      throw Object.assign(new Error("Command failed"), {
        stdout: "",
        stderr: "Visit https://accounts.google.com to sign in",
      });
    }
    return {
      stdout: agyJson(options.fiveRemaining ?? 0.9, 0.9, "2026-12-05T17:00:00Z", "2026-12-10T12:00:00Z"),
      stderr: "",
    };
  };
  return {
    exec,
    signIn: () => {
      signedIn = true;
    },
    calls: () => calls,
  };
}
