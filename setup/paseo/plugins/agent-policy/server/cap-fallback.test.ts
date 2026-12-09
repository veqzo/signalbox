import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { guardSettings } from "../shared/settings.ts";
import type { ExecFn, Settings } from "./guard.ts";

interface DaemonProfile {
  id: string;
  name?: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
}

interface HookResult {
  config: {
    provider: string;
    model?: string;
    modeId?: string;
    thinkingOptionId?: string;
    systemPrompt?: string;
  };
  env: Record<string, string | undefined>;
  metadata: Record<string, unknown>;
}

type CreateBeforeHook = (
  payload: {
    request: {
      config: DaemonProfile & { cwd: string };
      metadata: Record<string, unknown>;
      workspaceId: string | null;
    };
  },
  ctx: { paseo: unknown },
) => Promise<HookResult>;

const require = createRequire(import.meta.url);
const { parseJsonc } = require("../../../../scripts/paseo/build-config.js") as {
  parseJsonc(text: string, label?: string): { daemon?: { agentProfiles?: DaemonProfile[] } };
};

const NOW_ISO = "2026-12-05T12:00:00Z";
const NOW_MS = Date.parse(NOW_ISO);
const FIVE_HOUR_RESET = "2026-12-05T14:00:00Z";
const WEEKLY_RESET = "2026-12-09T12:00:00Z";

function loadRepoProfiles(): DaemonProfile[] {
  const basePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../config.base.jsonc");
  const base = parseJsonc(fs.readFileSync(basePath, "utf8"), "config.base.jsonc");
  return base.daemon?.agentProfiles ?? [];
}

function agyJson(fiveRemaining: number, weekRemaining: number): string {
  return JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: fiveRemaining, reset_time: FIVE_HOUR_RESET },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: weekRemaining, reset_time: WEEKLY_RESET },
            ],
          },
        ],
      },
    },
  });
}

function profileRequestConfig(profiles: readonly DaemonProfile[], id: string): DaemonProfile & { cwd: string } {
  const profile = profiles.find((entry) => entry.id === id);
  assert.ok(profile, `Missing profile ${id} in config.base.jsonc`);
  return { ...profile, cwd: "/repo" };
}

async function setupCreateBefore(options: {
  geminiRemaining: { fiveHour: number; weekly: number };
  claudeUsed: { fiveHourPct: number; weeklyPct: number };
  claudeByRole?: Partial<Settings["fallback"]["claudeByRole"]>;
  providerMode?: Settings["providerMode"];
  profiles?: DaemonProfile[];
}) {
  const baseSettings = guardSettings.schema.parse({});
  const settings: Settings = {
    ...baseSettings,
    ...(options.providerMode ? { providerMode: options.providerMode } : {}),
    ...(options.claudeByRole
      ? {
          fallback: {
            ...baseSettings.fallback,
            claudeByRole: { ...baseSettings.fallback.claudeByRole, ...options.claudeByRole },
          },
        }
      : {}),
  };
  const profiles = options.profiles ?? loadRepoProfiles();
  const hooks = new Map<string, CreateBeforeHook>();

  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values: settings }),
      subscribe: () => () => {},
    }),
    handle: () => {},
    registerProvider: () => {},
    registerUsageSource: () => {},
    registerWorktreeManager: () => () => {},
    addHook: (name: string, fn: unknown) => {
      if (name === "agent.create.before") hooks.set(name, fn as CreateBeforeHook);
      return () => {};
    },
    on: () => () => {},
    before: () => () => {},
    notifications: {
      async send() {
        return { status: "sent" };
      },
    },
  } as unknown as PluginServerContext;

  const exec: ExecFn = async () => ({
    stdout: agyJson(options.geminiRemaining.fiveHour, options.geminiRemaining.weekly),
    stderr: "",
  });

  const paseo = {
    config: {
      async get() {
        return { config: { agentProfiles: profiles } };
      },
    },
    providers: {
      async listUsage() {
        return {
          requestId: "req-1",
          fetchedAt: NOW_ISO,
          providers: [
            {
              providerId: "claude",
              status: "available",
              fetchedAt: NOW_ISO,
              windows: [
                {
                  id: "five_hour",
                  label: "5h",
                  usedPct: options.claudeUsed.fiveHourPct,
                  durationSeconds: 5 * 3600,
                  resetsAt: FIVE_HOUR_RESET,
                },
                {
                  id: "seven_day",
                  label: "Weekly",
                  usedPct: options.claudeUsed.weeklyPct,
                  durationSeconds: 7 * 86400,
                  resetsAt: WEEKLY_RESET,
                },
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

  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-cap-fallback-"));
  const stopPlugin = contribute(server, { exec, now: () => NOW_MS, paseoHome });
  const cleanup = () => {
    if (typeof stopPlugin === "function") stopPlugin();
    fs.rmSync(paseoHome, { recursive: true, force: true });
  };
  await Promise.resolve();
  await Promise.resolve();
  const createBefore = hooks.get("agent.create.before");
  assert.ok(createBefore, "agent.create.before hook was not registered");

  return {
    profiles,
    cleanup,
    create: (profileId: string) =>
      createBefore(
        {
          request: {
            config: profileRequestConfig(profiles, profileId),
            metadata: {},
            workspaceId: null,
          },
        },
        { paseo },
      ),
  };
}

test("Antigravity at exact 5h cap (90%) delegates each role to its Claude fallback", async () => {
  const harness = await setupCreateBefore({
    geminiRemaining: { fiveHour: 0.1, weekly: 0.8 },
    claudeUsed: { fiveHourPct: 20, weeklyPct: 20 },
  });
  try {
    const implementer = await harness.create("implementer");
    assert.equal(implementer.config.provider, "claude");
    assert.equal(implementer.config.model, "claude-sonnet-5-5");
    assert.equal(implementer.config.modeId, "acceptEdits");
    assert.equal(implementer.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
    assert.equal(implementer.metadata["agent-policy.fallbackFrom"], "antigravity");
    assert.match(String(implementer.metadata["agent-policy.reason"] ?? ""), /5h window at 90% \(cap 90%\)/);
    assert.equal(implementer.metadata["agent-policy.model"], "claude-sonnet-5-5");
    assert.equal(implementer.metadata["agent-policy.role"], "implementer");

    const explorer = await harness.create("explorer");
    assert.equal(explorer.config.provider, "opencode");
    assert.equal(explorer.config.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(explorer.config.modeId, "explorer-opencode");
    assert.equal(explorer.metadata["agent-policy.readOnly"], true);
    assert.equal(explorer.metadata["agent-policy.role"], "explorer");

    const orchestrator = await harness.create("orchestrator");
    assert.equal(orchestrator.config.provider, "claude");
    assert.equal(orchestrator.config.model, "claude-sonnet-5-5");
    assert.equal(orchestrator.metadata["agent-policy.fallbackFrom"], undefined);
    assert.equal(orchestrator.metadata["agent-policy.role"], "orchestrator");

    const reviewer = await harness.create("reviewer");
    assert.equal(reviewer.config.provider, "claude");
    assert.equal(reviewer.config.model, "claude-opus-5-5");
    assert.equal(reviewer.config.modeId, "auto");
    assert.equal(reviewer.config.thinkingOptionId, "medium");
    assert.equal(typeof reviewer.config.systemPrompt, "string");
    assert.ok(reviewer.config.systemPrompt?.startsWith("Read-only review."));
    assert.equal(reviewer.metadata["agent-policy.fallbackFrom"], "antigravity");
    assert.equal(reviewer.metadata["agent-policy.role"], "reviewer");
  } finally {
    harness.cleanup();
  }
});

test("Antigravity at exact weekly cap (90%) delegates to Claude", async () => {
  const harness = await setupCreateBefore({
    geminiRemaining: { fiveHour: 0.8, weekly: 0.1 },
    claudeUsed: { fiveHourPct: 20, weeklyPct: 20 },
  });
  try {
    const implementer = await harness.create("implementer");
    assert.equal(implementer.config.provider, "claude");
    assert.equal(implementer.config.model, "claude-sonnet-5-5");
    assert.equal(implementer.metadata["agent-policy.fallbackFrom"], "antigravity");
    assert.match(String(implementer.metadata["agent-policy.reason"] ?? ""), /weekly window at 90% \(cap 90%\)/);
  } finally {
    harness.cleanup();
  }
});

test("Claude at exact 5h cap (70%) delegates to Antigravity", async () => {
  const harness = await setupCreateBefore({
    geminiRemaining: { fiveHour: 0.8, weekly: 0.8 },
    claudeUsed: { fiveHourPct: 70, weeklyPct: 20 },
  });
  try {
    const implementer = await harness.create("implementer-claude");
    assert.equal(implementer.config.provider, "antigravity");
    assert.equal(implementer.config.model, "gemini-4-hydrogen");
    assert.equal(implementer.config.modeId, "accept-edits");
    assert.equal(implementer.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(implementer.metadata["agent-policy.fallbackFrom"], "claude");
    assert.match(String(implementer.metadata["agent-policy.reason"] ?? ""), /5h window at 70% \(cap 70%\)/);
    assert.equal(implementer.metadata["agent-policy.model"], "gemini-4-hydrogen");

    const orchestrator = await harness.create("orchestrator");
    assert.equal(orchestrator.config.provider, "antigravity");
    assert.equal(orchestrator.config.model, "gemini-4-hydrogen");
    assert.equal(orchestrator.config.modeId, "default");
    assert.equal(orchestrator.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(orchestrator.metadata["agent-policy.fallbackFrom"], "claude");
    assert.match(String(orchestrator.metadata["agent-policy.reason"] ?? ""), /5h window at 70% \(cap 70%\)/);
    assert.equal(orchestrator.metadata["agent-policy.model"], "gemini-4-hydrogen");
    assert.equal(orchestrator.metadata["agent-policy.role"], "orchestrator");
  } finally {
    harness.cleanup();
  }
});

test("Claude at exact weekly cap (80%) delegates to Antigravity", async () => {
  const harness = await setupCreateBefore({
    geminiRemaining: { fiveHour: 0.8, weekly: 0.8 },
    claudeUsed: { fiveHourPct: 20, weeklyPct: 80 },
  });
  try {
    const reviewer = await harness.create("reviewer-claude");
    assert.equal(reviewer.config.provider, "antigravity");
    assert.equal(reviewer.config.model, "gemini-4-hydrogen");
    assert.equal(reviewer.config.modeId, "auto");
    assert.equal(reviewer.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(reviewer.metadata["agent-policy.fallbackFrom"], "claude");
    assert.match(String(reviewer.metadata["agent-policy.reason"] ?? ""), /weekly window at 80% \(cap 80%\)/);
  } finally {
    harness.cleanup();
  }
});

test("Usage just below cap keeps the requested provider without fallback", async () => {
  const harness = await setupCreateBefore({
    geminiRemaining: { fiveHour: 0.11, weekly: 0.11 },
    claudeUsed: { fiveHourPct: 69, weeklyPct: 79 },
  });
  try {
    const agy = await harness.create("implementer");
    assert.equal(agy.config.provider, "antigravity");
    assert.equal(agy.config.model, "gemini-4-hydrogen");
    assert.equal(agy.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(agy.metadata["agent-policy.fallbackFrom"], undefined);

    const claude = await harness.create("implementer-claude");
    assert.equal(claude.config.provider, "claude");
    assert.equal(claude.config.model, "claude-sonnet-5-5");
    assert.equal(claude.metadata["agent-policy.fallbackFrom"], undefined);
  } finally {
    harness.cleanup();
  }
});

test("full-access reviewer falling back to implementer-claude keeps a read-only mode and flag", async () => {
  const harness = await setupCreateBefore({
    geminiRemaining: { fiveHour: 0.1, weekly: 0.8 },
    claudeUsed: { fiveHourPct: 20, weeklyPct: 20 },
    claudeByRole: { reviewer: "implementer-claude" },
  });
  try {
    const reviewer = await harness.create("reviewer");
    assert.equal(reviewer.config.provider, "claude");
    assert.equal(reviewer.config.modeId, "auto");
    assert.equal(reviewer.metadata["agent-policy.readOnly"], true);
  } finally {
    harness.cleanup();
  }
});

test("read-only reviewer falling back to custom Claude profile with its own prompt keeps read-only prompt and flag", async () => {
  const customProfiles: DaemonProfile[] = [
    ...loadRepoProfiles(),
    {
      id: "worker-claude",
      name: "worker-claude",
      provider: "claude",
      model: "claude-sonnet-5-5",
      modeId: "acceptEdits",
      systemPrompt: "You are a worker.",
    },
  ];
  const harness = await setupCreateBefore({
    geminiRemaining: { fiveHour: 0.1, weekly: 0.8 },
    claudeUsed: { fiveHourPct: 20, weeklyPct: 20 },
    claudeByRole: { reviewer: "worker-claude" },
    profiles: customProfiles,
  });
  try {
    const reviewer = await harness.create("reviewer");
    assert.equal(reviewer.config.provider, "claude");
    assert.equal(reviewer.config.modeId, "auto");
    assert.ok(reviewer.config.systemPrompt?.startsWith("Read-only review."));
    assert.equal(reviewer.metadata["agent-policy.readOnly"], true);
  } finally {
    harness.cleanup();
  }
});

test("read-only reviewer-claude routed to custom Gemini profile with its own prompt keeps read-only prompt and flag", async () => {
  const customProfiles: DaemonProfile[] = loadRepoProfiles().map((profile) =>
    profile.id === "reviewer"
      ? { ...profile, modeId: "accept-edits", systemPrompt: "You are a worker." }
      : profile,
  );
  const harness = await setupCreateBefore({
    geminiRemaining: { fiveHour: 0.8, weekly: 0.8 },
    claudeUsed: { fiveHourPct: 20, weeklyPct: 20 },
    providerMode: "antigravity-only",
    profiles: customProfiles,
  });
  try {
    const reviewer = await harness.create("reviewer-claude");
    assert.equal(reviewer.config.provider, "antigravity");
    assert.equal(reviewer.config.modeId, "auto");
    assert.ok(reviewer.config.systemPrompt?.startsWith("Read-only review."));
    assert.equal(reviewer.metadata["agent-policy.readOnly"], true);
  } finally {
    harness.cleanup();
  }
});
