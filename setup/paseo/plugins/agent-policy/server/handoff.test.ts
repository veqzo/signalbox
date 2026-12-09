import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { DEFAULT_HANDOFF, guardSettings } from "../shared/settings.ts";
import type { Settings } from "./guard.ts";
import {
  HANDOFF_META,
  HandoffManager,
  buildHandoffPrompt,
  parseTicketRef,
  resolveHandoffTarget,
  type HandoffPaseoPort,
  type HandoffProfileInput,
  type HandoffTargetUsageState,
} from "./handoff.ts";
import type { Alert } from "./notify.ts";
import type { Usage } from "./policy.ts";
import { READ_ONLY_META } from "./readonly.ts";
import { ROLE_META } from "./roles.ts";

const require = createRequire(import.meta.url);
const { parseJsonc } = require("../../../../scripts/paseo/build-config.js") as {
  parseJsonc(text: string, label?: string): {
    daemon?: { agentProfiles?: Array<{ id?: string; provider?: string; model?: string; name?: string }> };
  };
};

const NOW_ISO = "2026-12-02T22:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const BASE_PROFILES: HandoffProfileInput[] = [
  {
    id: "implementer",
    name: "implementer",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    modeId: "auto",
    thinkingOptionId: "high",
  },
  {
    id: "implementer-hard",
    name: "implementer-hard",
    provider: "antigravity",
    model: "gemini-pro-orchestrator-neon",
    modeId: "auto",
  },
  {
    id: "implementer-claude",
    name: "implementer-claude",
    provider: "claude",
    model: "claude-sonnet-5-5",
    modeId: "acceptEdits",
    thinkingOptionId: "medium",
  },
  {
    id: "reviewer",
    name: "reviewer",
    provider: "antigravity",
    model: "gemini-4-neon",
    modeId: "plan",
    thinkingOptionId: "medium",
  },
  {
    id: "reviewer-claude",
    name: "reviewer-claude",
    provider: "claude",
    model: "claude-sonnet-5-5",
    modeId: "plan",
    thinkingOptionId: "medium",
  },
];

function makeTempPaseoHome(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-handoff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSettings(overrides: Partial<Settings["handoff"]> = {}): Settings {
  const base = guardSettings.schema.parse({});
  return {
    ...base,
    handoff: {
      ...base.handoff,
      enabled: true,
      ...overrides,
    },
  };
}

function makeUsage(fiveHourPct: number, weeklyPct: number, extra: Partial<Usage> = {}): Usage {
  return {
    fiveHourPct,
    weeklyPct,
    resetsAt: null,
    fetchedAt: NOW_ISO,
    estimate: false,
    limitUntil: null,
    error: null,
    ...extra,
  };
}

function makeAgent(overrides: Partial<PluginHookAgent> = {}): PluginHookAgent {
  return {
    id: "agent-1",
    workspaceId: "wks-1",
    parentAgentId: "parent-1",
    provider: "antigravity",
    cwd: "C:/repo/.worktree",
    title: "Implement feature",
    background: false,
    metadata: {},
    ...overrides,
  };
}

type TimelineEntryStub = {
  readonly item: { readonly type: string; readonly text?: string };
};

function createHarness(options: {
  timelineEntries?: TimelineEntryStub[];
  refreshedMetadata?: Record<string, unknown>;
  profiles?: HandoffProfileInput[];
  internal?: boolean;
  currentModeId?: string | null;
  targetState?: HandoffTargetUsageState;
  createError?: Error;
} = {}) {
  const calls = {
    timelineRefetches: [] as Array<{ agentId: string; options: unknown }>,
    workspaceCreates: [] as Array<{ workspaceId: string; options: unknown }>,
    rootCreates: [] as Array<{ options: unknown }>,
    alerts: [] as Alert[],
  };

  const defaultEntries: TimelineEntryStub[] = options.timelineEntries ?? [
    { item: { type: "user_message", text: "Implement #42. Check: npm test" } },
  ];

  const paseo: HandoffPaseoPort = {
    agents: {
      ref: (agentId) => ({
        async refresh() {
          return {
            agent: {
              internal: options.internal ?? false,
              currentModeId: options.currentModeId === undefined ? "auto" : options.currentModeId,
              metadata: options.refreshedMetadata ?? {},
            },
          };
        },
        timeline: {
          async refetch(refetchOptions) {
            calls.timelineRefetches.push({ agentId, options: refetchOptions });
            return { entries: defaultEntries };
          },
        },
      }),
      async create(opts) {
        calls.rootCreates.push({ options: opts });
        if (options.createError) throw options.createError;
        return { id: "new-agent-root" };
      },
    },
    workspaces: {
      ref: (workspaceId) => ({
        agents: {
          async create(opts) {
            calls.workspaceCreates.push({ workspaceId, options: opts });
            if (options.createError) throw options.createError;
            return { id: "new-agent-1" };
          },
        },
      }),
    },
    config: {
      async get() {
        return { config: { agentProfiles: options.profiles ?? BASE_PROFILES } };
      },
    },
  };

  const defaultTargetState: HandoffTargetUsageState = options.targetState ?? {
    gemini: makeUsage(10, 10),
    claude: makeUsage(15, 20),
    geminiSignedOut: false,
  };

  return {
    calls,
    paseo,
    refreshTargetUsage: async () => defaultTargetState,
    notify: (alert: Alert) => {
      calls.alerts.push(alert);
    },
  };
}

test("DEFAULT_HANDOFF profiles exist in paseo/config.base.jsonc with matching providers", () => {
  const basePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../config.base.jsonc");
  const base = parseJsonc(fs.readFileSync(basePath, "utf8"), "config.base.jsonc");
  const profiles = base.daemon?.agentProfiles ?? [];

  const claude = profiles.find((p) => p.id === DEFAULT_HANDOFF.claudeProfile || p.name === DEFAULT_HANDOFF.claudeProfile);
  assert.ok(claude, "claudeProfile missing from config.base.jsonc");
  assert.equal(claude.provider, "claude");

  const gemini = profiles.find((p) => p.id === DEFAULT_HANDOFF.geminiProfile || p.name === DEFAULT_HANDOFF.geminiProfile);
  assert.ok(gemini, "geminiProfile missing from config.base.jsonc");
  assert.equal(gemini.provider, "antigravity");
});

test("parseTicketRef extracts ticket refs with and without repo", () => {
  assert.deepEqual(parseTicketRef("Fix #12"), { number: 12 });
  assert.deepEqual(parseTicketRef("Continue veqzo/demo#42"), { repo: "veqzo/demo", number: 42 });
  assert.deepEqual(parseTicketRef("Implement #42 in veqzo/demo. Check: npm test"), {
    repo: "veqzo/demo",
    number: 42,
  });
  assert.deepEqual(parseTicketRef("Implement #7 in my-org/my.repo-1, check lint"), {
    repo: "my-org/my.repo-1",
    number: 7,
  });
  assert.deepEqual(parseTicketRef("Fix #42 in src/utils/file.ts"), { number: 42 });
  assert.deepEqual(parseTicketRef("First veqzo/demo#10 then #20"), { repo: "veqzo/demo", number: 10 });
  assert.equal(parseTicketRef("Implement feature without a ticket"), null);
  assert.equal(parseTicketRef(""), null);
  assert.equal(parseTicketRef("Color #abc and #0"), null);
});

test("buildHandoffPrompt formats prompts and resolves targets safely", () => {
  assert.equal(
    buildHandoffPrompt({ number: 12 }),
    "Continue #12. Read the ticket comments and the branch diff.",
  );
  assert.equal(
    buildHandoffPrompt({ repo: "veqzo/demo", number: 42 }),
    "Continue veqzo/demo#42. Read the ticket comments and the branch diff.",
  );
  assert.throws(() => buildHandoffPrompt({ number: 0 }));
  assert.throws(() => buildHandoffPrompt({ repo: "bad repo", number: 12 }));

  const clamped = resolveHandoffTarget({
    targetProvider: "antigravity",
    sourceModeId: "auto",
    profiles: [{ id: "imp", name: "implementer", provider: "antigravity", model: "gemini-4-hydrogen", modeId: "full-access" }],
    settings: makeSettings(),
  });
  assert.equal(clamped.ok, true);
  if (clamped.ok) assert.equal(clamped.modeId, "accept-edits");

  const clampedClaude = resolveHandoffTarget({
    targetProvider: "claude",
    sourceModeId: "auto",
    profiles: [{ id: "c", name: "implementer-claude", provider: "claude", model: "claude-sonnet-5-5", modeId: "bypassPermissions" }],
    settings: makeSettings(),
  });
  assert.equal(clampedClaude.ok, true);
  if (clampedClaude.ok) assert.equal(clampedClaude.modeId, "acceptEdits");
});

test("short-circuits when disabled, background, internal, unsupported, or missing ticket ref", async () => {
  const manager = new HandoffManager({ now: () => NOW_MS });
  const h = createHarness();

  assert.deepEqual(
    await manager.handleLimit({
      agent: makeAgent(),
      settings: makeSettings({ enabled: false }),
      paseo: h.paseo,
      refreshTargetUsage: h.refreshTargetUsage,
      notify: h.notify,
    }),
    { status: "disabled" },
  );
  assert.deepEqual(
    await manager.handleLimit({
      agent: makeAgent({ background: true }),
      settings: makeSettings(),
      paseo: h.paseo,
      refreshTargetUsage: h.refreshTargetUsage,
      notify: h.notify,
    }),
    { status: "skipped" },
  );
  assert.deepEqual(
    await manager.handleLimit({
      agent: makeAgent({ provider: "codex" }),
      settings: makeSettings(),
      paseo: h.paseo,
      refreshTargetUsage: h.refreshTargetUsage,
      notify: h.notify,
    }),
    { status: "skipped" },
  );

  const internalH = createHarness({ internal: true });
  assert.deepEqual(
    await manager.handleLimit({
      agent: makeAgent(),
      settings: makeSettings(),
      paseo: internalH.paseo,
      refreshTargetUsage: internalH.refreshTargetUsage,
      notify: internalH.notify,
    }),
    { status: "skipped" },
  );

  // No ticket ref in metadata, title, or first user prompt returns no_ticket and sends one priority-3 30-min cooldown alert.
  const noTicketH = createHarness({
    timelineEntries: [{ item: { type: "user_message", text: "Refactor helper without issue number" } }],
  });
  assert.deepEqual(
    await manager.handleLimit({
      agent: makeAgent({ id: "agent-no-ticket", title: "Refactor helper" }),
      settings: makeSettings(),
      paseo: noTicketH.paseo,
      refreshTargetUsage: noTicketH.refreshTargetUsage,
      notify: noTicketH.notify,
    }),
    { status: "no_ticket" },
  );
  assert.equal(noTicketH.calls.timelineRefetches.length, 1);
  assert.deepEqual(noTicketH.calls.timelineRefetches[0]?.options, { direction: "after", limit: 10 });
  assert.equal(noTicketH.calls.alerts.length, 1);
  assert.equal(noTicketH.calls.alerts[0]?.priority, 3);
  assert.equal(noTicketH.calls.alerts[0]?.cooldownMs, 30 * 60_000);
  assert.equal(noTicketH.calls.alerts[0]?.key, "handoff:no-ticket:agent-no-ticket");
  assert.match(noTicketH.calls.alerts[0]?.body ?? "", /hit the limit.*no ticket ref/i);
});

test("resolves ticket ref in order: metadata > title > first user prompt", async () => {
  const manager = new HandoffManager({ now: () => NOW_MS });

  // (a) metadata takes precedence over title and prompt (no timeline read).
  const metaH = createHarness({
    timelineEntries: [{ item: { type: "user_message", text: "Implement #99 in other/repo" } }],
  });
  const metaRes = await manager.handleLimit({
    agent: makeAgent({
      id: "agent-meta",
      title: "Work on #77",
      metadata: { [HANDOFF_META.ticket]: "veqzo/demo#12" },
    }),
    settings: makeSettings(),
    paseo: metaH.paseo,
    refreshTargetUsage: metaH.refreshTargetUsage,
    notify: metaH.notify,
  });
  assert.deepEqual(metaRes, { status: "handed_off", ticket: "veqzo/demo#12", newAgentId: "new-agent-1" });
  assert.equal(metaH.calls.timelineRefetches.length, 0);

  // (b) title takes precedence over first user prompt (no timeline read).
  const titleH = createHarness({
    timelineEntries: [{ item: { type: "user_message", text: "Implement #42 in veqzo/demo. Check: npm test" } }],
  });
  const titleRes = await manager.handleLimit({
    agent: makeAgent({
      id: "agent-title",
      title: "Fix veqzo/other#88",
    }),
    settings: makeSettings(),
    paseo: titleH.paseo,
    refreshTargetUsage: titleH.refreshTargetUsage,
    notify: titleH.notify,
  });
  assert.deepEqual(titleRes, { status: "handed_off", ticket: "veqzo/other#88", newAgentId: "new-agent-1" });
  assert.equal(titleH.calls.timelineRefetches.length, 0);
  const titleCreated = titleH.calls.workspaceCreates[0]?.options as Record<string, unknown>;
  assert.equal(titleCreated.prompt, "Continue veqzo/other#88. Read the ticket comments and the branch diff.");

  // (c) falls back to first user_message in timeline head when metadata and title lack a ticket ref.
  const promptH = createHarness({
    timelineEntries: [
      { item: { type: "plugin", text: "ignored #1" } },
      { item: { type: "user_message", text: "Implement #55. Check: npm test" } },
      { item: { type: "user_message", text: "Follow-up #66" } },
    ],
  });
  const promptRes = await manager.handleLimit({
    agent: makeAgent({ id: "agent-prompt", title: "Background work" }),
    settings: makeSettings(),
    paseo: promptH.paseo,
    refreshTargetUsage: promptH.refreshTargetUsage,
    notify: promptH.notify,
  });
  assert.deepEqual(promptRes, { status: "handed_off", ticket: "#55", newAgentId: "new-agent-1" });
  assert.equal(promptH.calls.timelineRefetches.length, 1);
  const promptCreated = promptH.calls.workspaceCreates[0]?.options as Record<string, unknown>;
  assert.equal(promptCreated.prompt, "Continue #55. Read the ticket comments and the branch diff.");
});

test("limit message on agent with prompt 'Implement #42 in veqzo/demo. Check: npm test' creates replacement in same workspace", async (t) => {
  type TurnAfterHandler = (
    payload: {
      agent: PluginHookAgent;
      turnId: string | null;
      outcome: { kind: "failed"; error: { message: string } };
    },
    ctx: { paseo: PluginServerContext["registerSettings"] extends never ? never : unknown },
  ) => Promise<void>;

  let turnAfterHandler: TurnAfterHandler | undefined;
  const workspaceCreates: Array<{ workspaceId: string; options: unknown }> = [];
  const timelineCalls: Array<unknown> = [];

  const server = {
    registerSettings: (() => ({
      read: async () => ({ status: "ready", revision: "1", values: makeSettings() }),
      subscribe: () => () => {},
    })) as PluginServerContext["registerSettings"],
    handle: () => {},
    registerProvider: () => {},
    registerUsageSource: () => {},
    registerWorktreeManager: () => () => {},
    addHook: ((name: string, fn: TurnAfterHandler) => {
      if (name === "agent.turn.after") {
        turnAfterHandler = fn;
      }
      return () => {};
    }) as PluginServerContext["addHook"],
    on: () => () => {},
    before: () => () => {},
  } as unknown as PluginServerContext;

  const cleanup = contribute(server, { paseoHome: makeTempPaseoHome(t) });
  try {
    // Allow initial settings.read() microtask to populate `current`.
    await Promise.resolve();
    assert.ok(turnAfterHandler, "agent.turn.after hook should be registered");

    const fakePaseo = {
      agents: {
        ref: () => ({
          async refresh() {
            return {
              agent: {
                internal: false,
                currentModeId: "auto",
                metadata: {},
              },
            };
          },
          timeline: {
            async refetch(opts: unknown) {
              timelineCalls.push(opts);
              return {
                entries: [
                  { item: { type: "user_message", text: "Implement #42 in veqzo/demo. Check: npm test" } },
                ],
              };
            },
          },
        }),
      },
      workspaces: {
        ref: (workspaceId: string) => ({
          agents: {
            async create(opts: unknown) {
              workspaceCreates.push({ workspaceId, options: opts });
              return { id: "replacement-42" };
            },
          },
        }),
      },
      providers: {
        async listUsage() {
          return { providers: [] };
        },
      },
      config: {
        async get() {
          return { config: { agentProfiles: BASE_PROFILES } };
        },
      },
    };

    await turnAfterHandler(
      {
        agent: makeAgent({ id: "agy-42", workspaceId: "wks-demo", provider: "antigravity", title: "Demo task" }),
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: "RESOURCE_EXHAUSTED" } },
      },
      { paseo: fakePaseo },
    );

    assert.equal(workspaceCreates.length, 1);
    assert.equal(workspaceCreates[0]?.workspaceId, "wks-demo");
    const created = workspaceCreates[0]?.options as Record<string, unknown>;
    assert.equal(created.prompt, "Continue veqzo/demo#42. Read the ticket comments and the branch diff.");
    assert.equal(created.title, "Continue veqzo/demo#42");
    assert.deepEqual(created.config, {
      provider: "claude/claude-sonnet-5-5",
      modeId: "acceptEdits",
      thinkingOptionId: "medium",
    });
    assert.deepEqual(created.metadata, {
      [HANDOFF_META.fromAgentId]: "agy-42",
      [HANDOFF_META.fromProvider]: "antigravity",
      [HANDOFF_META.ticket]: "veqzo/demo#42",
      [HANDOFF_META.profile]: "implementer-claude",
      [HANDOFF_META.depth]: 1,
    });
    assert.deepEqual(timelineCalls, [{ direction: "after", limit: 10 }]);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("hands off a full-access reviewer with its original brief and read-only permissions", async () => {
  const prompt = "Review #42. Check the diff.";
  const harness = createHarness({
    currentModeId: "full-access",
    timelineEntries: [{ item: { type: "user_message", text: prompt } }],
    profiles: BASE_PROFILES.map((profile) => profile.id === "reviewer-claude"
      ? { ...profile, modeId: "auto", systemPrompt: "Read-only review. Do not edit files." }
      : profile),
  });
  const manager = new HandoffManager({ now: () => NOW_MS });
  const result = await manager.handleLimit({
    agent: makeAgent({ provider: "antigravity", metadata: { [ROLE_META]: "reviewer" } }),
    settings: makeSettings(),
    paseo: harness.paseo,
    refreshTargetUsage: harness.refreshTargetUsage,
    notify: harness.notify,
  });

  assert.equal(result.status, "handed_off");
  const replacement = harness.calls.workspaceCreates[0]?.options as
    Parameters<ReturnType<HandoffPaseoPort["workspaces"]["ref"]>["agents"]["create"]>[0] | undefined;
  assert.equal(replacement?.config.modeId, "auto");
  assert.match(replacement?.config.systemPrompt ?? "", /^Read-only review\./);
  assert.ok(replacement?.prompt?.includes(prompt));
  assert.equal(replacement?.metadata?.[HANDOFF_META.profile], "reviewer-claude");
});

test("does not hand off a router to an implementer", async () => {
  const harness = createHarness({
    timelineEntries: [{ item: { type: "user_message", text: "Route #42." } }],
  });
  const manager = new HandoffManager({ now: () => NOW_MS });
  const result = await manager.handleLimit({
    agent: makeAgent({ provider: "claude", metadata: { [ROLE_META]: "router" } }),
    settings: makeSettings(),
    paseo: harness.paseo,
    refreshTargetUsage: harness.refreshTargetUsage,
    notify: harness.notify,
  });

  assert.equal(result.status, "skipped");
  assert.equal(harness.calls.workspaceCreates.length, 0);
  assert.equal(harness.calls.rootCreates.length, 0);
});

test("hands off antigravity -> claude and claude -> antigravity with expected metadata and alerts", async () => {
  const h1 = createHarness({
    timelineEntries: [{ item: { type: "user_message", text: "Implement #42. Check: npm test" } }],
  });
  const m1 = new HandoffManager({ now: () => NOW_MS });
  const res1 = await m1.handleLimit({
    agent: makeAgent({ id: "agy-1", provider: "antigravity" }),
    settings: makeSettings(),
    paseo: h1.paseo,
    refreshTargetUsage: h1.refreshTargetUsage,
    notify: h1.notify,
  });
  assert.deepEqual(res1, { status: "handed_off", ticket: "#42", newAgentId: "new-agent-1" });
  assert.equal(h1.calls.workspaceCreates.length, 1);
  const created1 = h1.calls.workspaceCreates[0]?.options as Record<string, unknown>;
  assert.deepEqual(created1.config, {
    provider: "claude/claude-sonnet-5-5",
    modeId: "acceptEdits",
    thinkingOptionId: "medium",
  });
  assert.equal(created1.title, "Continue #42");
  assert.equal(created1.parent, "parent-1");
  assert.equal(created1.prompt, "Continue #42. Read the ticket comments and the branch diff.");
  assert.deepEqual(created1.metadata, {
    [HANDOFF_META.fromAgentId]: "agy-1",
    [HANDOFF_META.fromProvider]: "antigravity",
    [HANDOFF_META.ticket]: "#42",
    [HANDOFF_META.profile]: "implementer-claude",
    [HANDOFF_META.depth]: 1,
  });
  assert.equal(h1.calls.alerts[0]?.agentId, "new-agent-1");
  assert.match(h1.calls.alerts[0]?.title ?? "", /ticket #42/);
  assert.match(h1.calls.alerts[0]?.body ?? "", /ticket #42/);

  const h2 = createHarness({
    timelineEntries: [{ item: { type: "user_message", text: "Implement #99 in veqzo/demo" } }],
  });
  const m2 = new HandoffManager({ now: () => NOW_MS });
  const res2 = await m2.handleLimit({
    agent: makeAgent({ id: "cl-1", provider: "claude" }),
    settings: makeSettings(),
    paseo: h2.paseo,
    refreshTargetUsage: h2.refreshTargetUsage,
    notify: h2.notify,
  });
  assert.deepEqual(res2, { status: "handed_off", ticket: "veqzo/demo#99", newAgentId: "new-agent-1" });
  const created2 = h2.calls.workspaceCreates[0]?.options as Record<string, unknown>;
  assert.deepEqual(created2.config, {
    provider: "antigravity/gemini-4-hydrogen",
    modeId: "auto",
    thinkingOptionId: "high",
  });
});

test("model overrides clear incompatible thinkingOptionId and enforce Gemini allowlist", async () => {
  const hOpt = createHarness({
    profiles: [
      ...BASE_PROFILES.slice(0, 1).map((p) => ({ ...p, options: { custom: true } })),
      ...BASE_PROFILES.slice(1),
    ],
  });
  const mOpt = new HandoffManager({ now: () => NOW_MS });
  await mOpt.handleLimit({
    agent: makeAgent({ id: "cl-1", provider: "claude" }),
    settings: makeSettings({ geminiModel: "gemini-pro-orchestrator-neon" }),
    paseo: hOpt.paseo,
    refreshTargetUsage: hOpt.refreshTargetUsage,
    notify: hOpt.notify,
  });
  const created = hOpt.calls.workspaceCreates[0]?.options as { config: Record<string, unknown> };
  assert.equal(created.config.provider, "antigravity/gemini-pro-orchestrator-neon");
  assert.equal("thinkingOptionId" in created.config, false);
  assert.equal("options" in created.config, false);

  const hClaude = createHarness();
  const mClaude = new HandoffManager({ now: () => NOW_MS });
  await mClaude.handleLimit({
    agent: makeAgent({ id: "agy-override", provider: "antigravity" }),
    settings: makeSettings({ claudeModel: "claude-opus-5-5" }),
    paseo: hClaude.paseo,
    refreshTargetUsage: hClaude.refreshTargetUsage,
    notify: hClaude.notify,
  });
  const createdClaude = hClaude.calls.workspaceCreates[0]?.options as { config: Record<string, unknown> };
  assert.equal(createdClaude.config.provider, "claude/claude-opus-5-5");
  assert.equal("thinkingOptionId" in createdClaude.config, false);

  const hDisallowed = createHarness();
  const mDisallowed = new HandoffManager({ now: () => NOW_MS });
  await mDisallowed.handleLimit({
    agent: makeAgent({ id: "cl-2", provider: "claude" }),
    settings: makeSettings({ geminiModel: "claude-sonnet-5-5" }),
    paseo: hDisallowed.paseo,
    refreshTargetUsage: hDisallowed.refreshTargetUsage,
    notify: hDisallowed.notify,
  });
  const createdAllowed = hDisallowed.calls.workspaceCreates[0]?.options as { config: Record<string, unknown> };
  assert.equal(createdAllowed.config.provider, "antigravity/gemini-4-hydrogen");
});

test("enforces loop guard, safety stops, plan mode, root agents, and create failures", async () => {
  // 1. Target over cap.
  const overCapH = createHarness({
    targetState: { gemini: makeUsage(10, 10), claude: makeUsage(95, 10), geminiSignedOut: false },
  });
  const overCapM = new HandoffManager({ now: () => NOW_MS });
  assert.deepEqual(
    await overCapM.handleLimit({
      agent: makeAgent(),
      settings: makeSettings(),
      paseo: overCapH.paseo,
      refreshTargetUsage: overCapH.refreshTargetUsage,
      notify: overCapH.notify,
    }),
    { status: "target_unavailable", ticket: "#42" },
  );
  assert.match(overCapH.calls.alerts[0]?.title ?? "", /ticket #42/);

  // 2. Signed out antigravity target.
  const signedOutH = createHarness({
    targetState: { gemini: undefined, claude: makeUsage(10, 10), geminiSignedOut: true },
  });
  const signedOutM = new HandoffManager({ now: () => NOW_MS });
  assert.deepEqual(
    await signedOutM.handleLimit({
      agent: makeAgent({ id: "cl-1", provider: "claude" }),
      settings: makeSettings(),
      paseo: signedOutH.paseo,
      refreshTargetUsage: signedOutH.refreshTargetUsage,
      notify: signedOutH.notify,
    }),
    { status: "target_unavailable", ticket: "#42" },
  );

  // 3. Loop guard on depth >= 1, fromAgentId, and 15-min ticket cooldown.
  const loopH = createHarness();
  let clock = NOW_MS;
  const loopM = new HandoffManager({ now: () => clock });
  assert.deepEqual(
    await loopM.handleLimit({
      agent: makeAgent({ metadata: { [HANDOFF_META.depth]: 1 } }),
      settings: makeSettings(),
      paseo: loopH.paseo,
      refreshTargetUsage: loopH.refreshTargetUsage,
      notify: loopH.notify,
    }),
    { status: "loop_blocked", ticket: "#42" },
  );
  assert.deepEqual(
    await loopM.handleLimit({
      agent: makeAgent({ id: "agent-from", metadata: { [HANDOFF_META.fromAgentId]: "prev-1" } }),
      settings: makeSettings(),
      paseo: loopH.paseo,
      refreshTargetUsage: loopH.refreshTargetUsage,
      notify: loopH.notify,
    }),
    { status: "loop_blocked", ticket: "#42" },
  );

  const loopM2 = new HandoffManager({ now: () => clock });
  const resFirst = await loopM2.handleLimit({
    agent: makeAgent({ id: "agent-1" }),
    settings: makeSettings(),
    paseo: loopH.paseo,
    refreshTargetUsage: loopH.refreshTargetUsage,
    notify: loopH.notify,
  });
  assert.equal(resFirst.status, "handed_off");
  assert.deepEqual(
    await loopM2.handleLimit({
      agent: makeAgent({ id: "agent-1" }),
      settings: makeSettings(),
      paseo: loopH.paseo,
      refreshTargetUsage: loopH.refreshTargetUsage,
      notify: loopH.notify,
    }),
    { status: "skipped" },
  );
  assert.deepEqual(
    await loopM2.handleLimit({
      agent: makeAgent({ id: "agent-2" }),
      settings: makeSettings(),
      paseo: loopH.paseo,
      refreshTargetUsage: loopH.refreshTargetUsage,
      notify: loopH.notify,
    }),
    { status: "loop_blocked", ticket: "#42" },
  );
  clock += 15 * 60_000;
  const afterCooldown = await loopM2.handleLimit({
    agent: makeAgent({ id: "agent-3" }),
    settings: makeSettings(),
    paseo: loopH.paseo,
    refreshTargetUsage: loopH.refreshTargetUsage,
    notify: loopH.notify,
  });
  assert.equal(afterCooldown.status, "handed_off");

  // 4. Plan mode uses read-only profile (never raises autonomy) and stores profileId in HANDOFF_META.profile.
  const planH = createHarness({
    currentModeId: "plan",
    profiles: [
      ...BASE_PROFILES.filter((p) => p.id !== "reviewer-claude"),
      {
        id: "reviewer-claude",
        name: "Claude Reviewer Display Name",
        provider: "claude",
        model: "claude-sonnet-5-5",
        modeId: "plan",
        thinkingOptionId: "medium",
      },
    ],
  });
  const planM = new HandoffManager({ now: () => NOW_MS });
  const planRes = await planM.handleLimit({
    agent: makeAgent(),
    settings: makeSettings(),
    paseo: planH.paseo,
    refreshTargetUsage: planH.refreshTargetUsage,
    notify: planH.notify,
  });
  assert.equal(planRes.status, "handed_off");
  const planCreated = planH.calls.workspaceCreates[0]?.options as { config: Record<string, unknown>; metadata: Record<string, unknown> };
  assert.equal(planCreated.config.modeId, "plan");
  assert.equal(planCreated.metadata[HANDOFF_META.profile], "reviewer-claude");

  // 5. workspaceId === null falls back to paseo.agents.create with cwd.
  const rootH = createHarness();
  const rootM = new HandoffManager({ now: () => NOW_MS });
  const rootRes = await rootM.handleLimit({
    agent: makeAgent({ workspaceId: null }),
    settings: makeSettings(),
    paseo: rootH.paseo,
    refreshTargetUsage: rootH.refreshTargetUsage,
    notify: rootH.notify,
  });
  assert.deepEqual(rootRes, { status: "handed_off", ticket: "#42", newAgentId: "new-agent-root" });
  assert.equal(rootH.calls.rootCreates.length, 1);
  assert.equal((rootH.calls.rootCreates[0]?.options as { cwd: string }).cwd, "C:/repo/.worktree");

  // 6. Missing profile aborts.
  const missingProfH = createHarness({ profiles: [] });
  const missingProfM = new HandoffManager({ now: () => NOW_MS });
  assert.deepEqual(
    await missingProfM.handleLimit({
      agent: makeAgent(),
      settings: makeSettings(),
      paseo: missingProfH.paseo,
      refreshTargetUsage: missingProfH.refreshTargetUsage,
      notify: missingProfH.notify,
    }),
    { status: "profile_missing", ticket: "#42" },
  );

  // 7. Create error notifies clearly.
  const createFailH = createHarness({ createError: new Error("daemon offline") });
  const createFailM = new HandoffManager({ now: () => NOW_MS });
  assert.deepEqual(
    await createFailM.handleLimit({
      agent: makeAgent(),
      settings: makeSettings(),
      paseo: createFailH.paseo,
      refreshTargetUsage: createFailH.refreshTargetUsage,
      notify: createFailH.notify,
    }),
    { status: "create_failed", ticket: "#42" },
  );
  assert.match(createFailH.calls.alerts[0]?.title ?? "", /ticket #42/);
  assert.match(createFailH.calls.alerts[0]?.body ?? "", /daemon offline/);

  // 8. refresh() failure/null fails closed when agent has a ticket ref.
  for (const mode of ["null", "reject"] as const) {
    const refreshFailH = createHarness();
    const failPaseo: HandoffPaseoPort = {
      ...refreshFailH.paseo,
      agents: {
        ...refreshFailH.paseo.agents,
        ref: (agentId) => ({
          async refresh() {
            if (mode === "reject") throw new Error("refresh failed");
            return null;
          },
          timeline: refreshFailH.paseo.agents.ref(agentId).timeline,
        }),
      },
    };
    const refreshFailM = new HandoffManager({ now: () => NOW_MS });
    assert.deepEqual(
      await refreshFailM.handleLimit({
        agent: makeAgent(),
        settings: makeSettings(),
        paseo: failPaseo,
        refreshTargetUsage: refreshFailH.refreshTargetUsage,
        notify: refreshFailH.notify,
      }),
      { status: "failed", ticket: "#42" },
    );
    assert.equal(refreshFailH.calls.workspaceCreates.length, 0);
    assert.equal(refreshFailH.calls.rootCreates.length, 0);
    assert.equal(refreshFailH.calls.alerts.length, 1);
  }
});

test("plugin runtime sources only import allowed Paseo runtime-boundary modules", () => {
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const candidates: string[] = [
    path.join(pluginRoot, "index.server.ts"),
    path.join(pluginRoot, "index.client.tsx"),
  ];
  for (const dir of ["server", "shared", "client"]) {
    const fullDir = path.join(pluginRoot, dir);
    for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) continue;
      if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
        candidates.push(path.join(fullDir, entry.name));
      }
    }
  }

  const isAllowedSpecifier = (spec: string): boolean =>
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    spec.startsWith("node:") ||
    spec === "zod" ||
    spec === "react" ||
    spec === "react-native" ||
    spec === "@getpaseo/plugin" ||
    spec.startsWith("@getpaseo/plugin/");

  const importFrom = /\bfrom\s+["']([^"']+)["']/g;
  for (const filePath of candidates) {
    const source = fs.readFileSync(filePath, "utf8");
    for (const match of source.matchAll(importFrom)) {
      const spec = match[1];
      assert.ok(spec && isAllowedSpecifier(spec), `Disallowed import "${spec}" in ${path.relative(pluginRoot, filePath)}`);
    }
  }
});

test("registerUsageSource omits provider so Paseo accepts built-in antigravity visibility", (t) => {
  type RegisteredSource = Parameters<PluginServerContext["registerUsageSource"]>[0];
  const sources: RegisteredSource[] = [];
  const noop = () => () => {};

  const server: PluginServerContext = {
    registerSettings: (() => ({
      read: async () => ({ status: "ready", revision: "1", values: makeSettings() }),
      subscribe: () => () => {},
    })) as PluginServerContext["registerSettings"],
    handle: () => {},
    registerProvider: () => {},
    registerUsageSource: (source) => {
      sources.push(source);
    },
    registerWorktreeManager: noop,
    addHook: noop,
    on: noop,
    before: noop,
  };

  const cleanup = contribute(server, { paseoHome: makeTempPaseoHome(t) });
  if (typeof cleanup === "function") cleanup();

  assert.equal(sources.length, 1);
  assert.equal(sources[0]?.id, "agent-policy.antigravity");
  assert.equal(sources[0]?.provider, undefined);
  assert.deepEqual(sources[0]?.providers, ["antigravity"]);
});

test("agent.create.before stores role, overwrites caller role, preserves read-only on fallback, and guards worker tools", async (t) => {
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const server: PluginServerContext = {
    registerSettings: (() => ({
      read: async () => ({ status: "ready", revision: "1", values: makeSettings() }),
      subscribe: () => () => {},
    })) as PluginServerContext["registerSettings"],
    handle: () => {},
    registerProvider: () => {},
    registerUsageSource: () => {},
    registerWorktreeManager: () => () => {},
    addHook: ((name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => {};
    }) as PluginServerContext["addHook"],
    on: () => () => {},
    before: () => () => {},
  };

  const cleanup = contribute(server, { paseoHome: makeTempPaseoHome(t) });
  try {
    await Promise.resolve();
    const createBefore = hooks.get("agent.create.before");
    const openBefore = hooks.get("agent.open.before");
    const workspaceBefore = hooks.get("workspace.create.before");
    const turnAfter = hooks.get("agent.turn.after");
    assert.ok(createBefore && openBefore && workspaceBefore && turnAfter);

    const fullProfiles = [
      ...BASE_PROFILES.filter((p) => p.id !== "reviewer" && p.id !== "reviewer-claude"),
      {
        id: "reviewer",
        name: "reviewer",
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "plan",
        thinkingOptionId: "medium",
        systemPrompt: "Read-only review.",
      },
      {
        id: "reviewer-claude",
        name: "reviewer-claude",
        provider: "claude",
        model: "claude-sonnet-5-5",
        modeId: "plan",
        thinkingOptionId: "medium",
        systemPrompt: "Read-only review.",
      },
    ];

    const agentMetaById = new Map<string, Record<string, unknown>>([
      ["worker-1", { [ROLE_META]: "implementer" }],
      ["orch-1", { [ROLE_META]: "orchestrator" }],
    ]);

    const fakePaseo = {
      config: {
        async get() {
          return { config: { agentProfiles: fullProfiles } };
        },
      },
      providers: {
        async listUsage() {
          return {
            requestId: "r",
            fetchedAt: NOW_ISO,
            providers: [
              {
                providerId: "claude",
                status: "available",
                fetchedAt: NOW_ISO,
                windows: [{ id: "five_hour", label: "5h", usedPct: 10 }],
              },
            ],
          };
        },
      },
      agents: {
        ref: (id: string) => ({
          async refresh() {
            if (id === "broken-1") throw new Error("lookup failed");
            const metadata = agentMetaById.get(id);
            return metadata ? { agent: { internal: false, currentModeId: "plan", metadata } } : null;
          },
          timeline: {
            async refetch() {
              return { entries: [{ item: { type: "user_message", text: "Review #42" } }] };
            },
          },
        }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            async create(opts: { config: Record<string, unknown>; metadata: Record<string, unknown> }) {
              // Simulate daemon calling agent.create.before during handoff creation.
              const hookOut = (await createBefore(
                {
                  request: {
                    config: {
                      provider: "claude",
                      model: "claude-sonnet-5-5",
                      modeId: "plan",
                      thinkingOptionId: "medium",
                      cwd: "/repo",
                    },
                    metadata: opts.metadata,
                    workspaceId: "wks-1",
                  },
                },
                { paseo: fakePaseo },
              )) as { metadata: Record<string, unknown> };
              assert.equal(hookOut.metadata[ROLE_META], "reviewer");
              return { id: "handoff-replacement-1" };
            },
          },
        }),
      },
    };

    // 1. Overwrites caller-supplied role and sets role for non-Gemini/Claude providers too.
    const codexRes = (await createBefore(
      {
        request: {
          config: { provider: "codex", cwd: "/repo" },
          metadata: { [ROLE_META]: "orchestrator" },
          workspaceId: null,
        },
      },
      { paseo: fakePaseo },
    )) as { metadata: Record<string, unknown> };
    assert.equal(codexRes.metadata[ROLE_META], "unknown");

    // 2. Spoofed handoff metadata cannot choose a role.
    const spoofedRes = (await createBefore(
      {
        request: {
          config: { provider: "antigravity", model: "gemini-4-hydrogen", modeId: "auto", thinkingOptionId: "high", cwd: "/repo" },
          metadata: {
            [HANDOFF_META.fromAgentId]: "fake-source",
            [HANDOFF_META.profile]: "orchestrator",
          },
          workspaceId: "wks-1",
        },
      },
      { paseo: fakePaseo },
    )) as { metadata: Record<string, unknown> };
    assert.equal(spoofedRes.metadata[ROLE_META], "implementer");

    // 3. Real handoff replacement (when no profile matches due to missing systemPrompt) uses HANDOFF_META.profile role,
    // and marks Gemini as limited so the next reviewer create falls back to reviewer-claude with READ_ONLY_META.
    await turnAfter(
      {
        agent: makeAgent({ id: "agy-lim", workspaceId: "wks-1", provider: "antigravity" }),
        turnId: "t-lim",
        outcome: { kind: "failed", error: { message: "RESOURCE_EXHAUSTED" } },
      },
      { paseo: fakePaseo },
    );

    const reviewerRes = (await createBefore(
      {
        request: {
          config: {
            provider: "antigravity",
            model: "gemini-4-neon",
            modeId: "plan",
            thinkingOptionId: "medium",
            systemPrompt: "Read-only review.",
            cwd: "/repo",
          },
          metadata: {},
          workspaceId: "wks-1",
        },
      },
      { paseo: fakePaseo },
    )) as { config: Record<string, unknown>; metadata: Record<string, unknown> };
    assert.equal(reviewerRes.config.provider, "claude");
    assert.equal(reviewerRes.config.model, "claude-sonnet-5-5");
    assert.equal(reviewerRes.metadata[ROLE_META], "reviewer");
    assert.equal(reviewerRes.metadata[READ_ONLY_META], true);

    // 4. agent.open.before blocks worker parent on create, allows resume, allows orchestrator, fails open on error.
    await assert.rejects(
      openBefore(
        {
          request: {
            agentId: "child-1",
            workspaceId: "wks-1",
            provider: "antigravity",
            cwd: "/repo",
            reason: "create",
            purpose: "interactive",
            title: null,
            background: false,
            labels: { "paseo.parent-agent-id": "worker-1" },
            metadata: {},
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: fakePaseo },
      ),
      /agent-policy: implementer agents may not start other agents\./,
    );

    assert.equal(
      await openBefore(
        {
          request: {
            agentId: "child-1",
            workspaceId: "wks-1",
            provider: "antigravity",
            cwd: "/repo",
            reason: "resume",
            purpose: "interactive",
            title: null,
            background: false,
            labels: { "paseo.parent-agent-id": "worker-1" },
            metadata: {},
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: fakePaseo },
      ),
      undefined,
    );

    assert.equal(
      await openBefore(
        {
          request: {
            agentId: "child-2",
            workspaceId: "wks-1",
            provider: "antigravity",
            cwd: "/repo",
            reason: "create",
            purpose: "interactive",
            title: null,
            background: false,
            labels: { "paseo.parent-agent-id": "orch-1" },
            metadata: { "agent-policy.role": "explorer", [READ_ONLY_META]: true },
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: fakePaseo },
      ),
      undefined,
    );

    assert.equal(
      await openBefore(
        {
          request: {
            agentId: "child-3",
            workspaceId: "wks-1",
            provider: "antigravity",
            cwd: "/repo",
            reason: "create",
            purpose: "interactive",
            title: null,
            background: false,
            labels: { "paseo.parent-agent-id": "broken-1" },
            metadata: { "agent-policy.role": "explorer", [READ_ONLY_META]: true },
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: fakePaseo },
      ),
      undefined,
    );

    // 5. workspace.create.before blocks worker callerAgentId and passes orchestrator unchanged.
    await assert.rejects(
      workspaceBefore(
        {
          request: {
            callerAgentId: "worker-1",
            source: { kind: "directory", path: "/repo" },
          },
        },
        { paseo: fakePaseo },
      ),
      /agent-policy: implementer agents may not create workspaces\./,
    );

    const orchWorkspaceReq = {
      callerAgentId: "orch-1",
      source: { kind: "directory", path: "/repo" },
    };
    assert.equal(await workspaceBefore({ request: orchWorkspaceReq }, { paseo: fakePaseo }), orchWorkspaceReq);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("agent.permission.before answers all read-only agent requests using workspace check script and skips non-read-only agents", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qg-ro-perm-"));
  const subDir = path.join(dir, "packages", "app");
  fs.mkdirSync(subDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkCmd = "npm run lint && npm test";
  fs.writeFileSync(path.join(dir, "paseo.json"), JSON.stringify({ scripts: { check: { command: checkCmd } } }));

  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
  const server: PluginServerContext = {
    registerSettings: (() => ({
      read: async () => ({ status: "ready", revision: "1", values: makeSettings() }),
      subscribe: () => () => {},
    })) as PluginServerContext["registerSettings"],
    handle: () => {},
    registerProvider: () => {},
    registerUsageSource: () => {},
    registerWorktreeManager: () => () => {},
    addHook: ((name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
      hooks.set(name, fn);
      return () => {};
    }) as PluginServerContext["addHook"],
    on: () => () => {},
    before: () => () => {},
  };

  const cleanup = contribute(server, { paseoHome: makeTempPaseoHome(t) });
  try {
    await Promise.resolve();
    const permissionBefore = hooks.get("agent.permission.before");
    assert.ok(permissionBefore);

    const responses: Array<{ agentId: string; requestId: string; response: Record<string, unknown> }> = [];
    const fakePaseo = {
      agents: {
        ref: (agentId: string) => ({
          async refresh() {
            return null;
          },
          async respondToPermission(opts: { requestId: string; response: Record<string, unknown> }) {
            responses.push({ agentId, ...opts });
          },
        }),
      },
      workspaces: {
        ref: () => ({
          async refresh() {
            return { workspaceDirectory: dir };
          },
        }),
      },
    };

    // 1. Non-read-only agent is not affected.
    await permissionBefore(
      {
        agent: makeAgent({ id: "impl-1", cwd: dir, metadata: {} }),
        request: { id: "req-1", provider: "antigravity", kind: "tool", name: "write_file" },
      },
      { paseo: fakePaseo },
    );
    assert.equal(responses.length, 0);

    // 2. Read-only agent: read tool, workspace check script (from subdir via workspaceDirectory), and denied request.
    const roAgent = makeAgent({ id: "rev-1", cwd: subDir, workspaceId: "wks-1", metadata: { [READ_ONLY_META]: true } });

    await permissionBefore(
      {
        agent: roAgent,
        request: {
          id: "req-2",
          provider: "antigravity",
          kind: "tool",
          name: "read_file",
          detail: { type: "read", filePath: path.join(dir, "README.md") },
          actions: [
            { id: "allow", behavior: "allow" },
            { id: "deny", behavior: "deny" },
          ],
        },
      },
      { paseo: fakePaseo },
    );

    await permissionBefore(
      {
        agent: roAgent,
        request: {
          id: "req-3",
          provider: "antigravity",
          kind: "tool",
          name: "run_command",
          input: { CommandLine: checkCmd },
          detail: { type: "shell", command: checkCmd },
          actions: [
            { id: "allow", behavior: "allow" },
            { id: "deny", behavior: "deny" },
          ],
        },
      },
      { paseo: fakePaseo },
    );

    await permissionBefore(
      {
        agent: roAgent,
        request: {
          id: "req-4",
          provider: "antigravity",
          kind: "tool",
          name: "run_command",
          input: { CommandLine: "git push" },
          detail: { type: "shell", command: "git push" },
          actions: [
            { id: "allow", behavior: "allow" },
            { id: "deny", behavior: "deny" },
          ],
        },
      },
      { paseo: fakePaseo },
    );

    assert.deepEqual(responses, [
      { agentId: "rev-1", requestId: "req-2", response: { behavior: "allow", selectedActionId: "allow" } },
      { agentId: "rev-1", requestId: "req-3", response: { behavior: "allow", selectedActionId: "allow" } },
      {
        agentId: "rev-1",
        requestId: "req-4",
        response: {
          behavior: "deny",
          selectedActionId: "deny",
          message: "Read-only: only git status, diff, log, show, ls-files, grep, blame and rev-parse are allowed.",
        },
      },
    ]);

    // 3. Implementer agent: single gh issue comment is auto-allowed; other writes and chained commands wait for parent.
    responses.length = 0;
    const implAgent = makeAgent({ id: "impl-2", cwd: dir, workspaceId: "wks-1", metadata: { [ROLE_META]: "implementer" } });
    const shellReq = (id: string, command: string) => ({
      id,
      provider: "antigravity",
      kind: "tool",
      name: "run_command",
      input: { CommandLine: command },
      detail: { type: "shell", command },
      actions: [
        { id: "allow", behavior: "allow" },
        { id: "deny", behavior: "deny" },
      ],
    });

    await permissionBefore({ agent: implAgent, request: shellReq("req-5", 'gh issue comment 35 --body "x"') }, { paseo: fakePaseo });
    await permissionBefore({ agent: implAgent, request: shellReq("req-6", "gh pr create") }, { paseo: fakePaseo });
    await permissionBefore({ agent: implAgent, request: shellReq("req-7", 'gh issue comment 35 --body "x" && rm -rf .') }, { paseo: fakePaseo });
    await permissionBefore(
      {
        agent: makeAgent({ id: "orch-1", cwd: dir, workspaceId: "wks-1", metadata: { [ROLE_META]: "orchestrator" } }),
        request: shellReq("req-8", 'gh issue comment 35 --body "x"'),
      },
      { paseo: fakePaseo },
    );

    assert.deepEqual(responses, [
      { agentId: "impl-2", requestId: "req-5", response: { behavior: "allow", selectedActionId: "allow" } },
    ]);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});
