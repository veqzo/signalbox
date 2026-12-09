import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import contribute from "../index.server.ts";
import { createEventLog, type EventLog } from "./event-log.ts";
import { ROLE_META } from "./roles.ts";
import { agyJson, createPluginHarness, flush, makeSettings, makeTempPaseoHome } from "./test-harness.ts";

function makeTestLog(paseoHome: string, nowMs: number): EventLog {
  return createEventLog({
    dir: path.join(paseoHome, "plugin-settings", "agent-policy"),
    now: () => nowMs,
  });
}

async function readEvents(
  paseoHome: string,
  eventLog: EventLog,
  ym = "2026-12",
): Promise<Array<Record<string, unknown>>> {
  await eventLog.flush();
  const filePath = path.join(paseoHome, "plugin-settings", "agent-policy", `events-${ym}.jsonl`);
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("permission hook writes one permission event with rule, result, and routing labels", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "claude-only" }),
    now: () => nowMs,
  });
  const responded: unknown[] = [];
  (harness.paseo.agents as unknown as { ref: (id: string) => unknown }).ref = () => ({
    async refresh() {
      return null;
    },
    async respondToPermission(input: unknown) {
      responded.push(input);
    },
    timeline: {
      async refetch() {
        return { entries: [] };
      },
    },
  });

  const eventLog = makeTestLog(paseoHome, nowMs);
  const cleanup = contribute(harness.server, { now: () => nowMs, paseoHome, eventLog });
  try {
    await flush();
    const permBefore = harness.hooks.get("agent.permission.before");
    assert.ok(permBefore);

    await permBefore(
      {
        agent: {
          id: "agent-perm-1",
          workspaceId: null,
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: "Explorer",
          background: false,
          metadata: {
            "agent-policy.readOnly": true,
            "routing.ticket": "81",
            "routing.label": "route:complex",
          },
        },
        request: {
          id: "req-1",
          kind: "tool",
          name: "read_file",
          detail: { type: "read", filePath: "/repo/README.md" },
          input: { path: "/repo/README.md" },
        },
      },
      { paseo: harness.paseo },
    );

    assert.equal(responded.length, 1);
    const events = (await readEvents(paseoHome, eventLog)).filter((e) => e.type === "permission");
    assert.equal(events.length, 1);
    assert.equal(events[0]!.timestamp, "2026-12-09T12:00:00.000Z");
    assert.equal(events[0]!.host, os.hostname());
    assert.equal(events[0]!.agentId, "agent-perm-1");
    assert.deepEqual(events[0]!.labels, { "routing.ticket": "81", "routing.label": "route:complex" });
    assert.equal(events[0]!.rule, "read-only");
    assert.equal(events[0]!.result, "allow");
  } finally {
    cleanup?.();
  }
});

test("agent.create.before writes one create_agent event with decision and routing labels", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const nowMs = Date.parse("2026-12-09T12:05:00.000Z");
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "claude-only" }),
    now: () => nowMs,
  });

  const eventLog = makeTestLog(paseoHome, nowMs);
  const cleanup = contribute(harness.server, { now: () => nowMs, paseoHome, eventLog });
  try {
    await flush();
    const createBefore = harness.hooks.get("agent.create.before");
    assert.ok(createBefore);

    await createBefore(
      {
        request: {
          config: { provider: "codex", cwd: "/repo" },
          metadata: { "routing.ticket": "81", "routing.label": "route:fast" },
          workspaceId: null,
        },
      },
      { paseo: harness.paseo },
    );

    const events = (await readEvents(paseoHome, eventLog)).filter((e) => e.type === "create_agent");
    assert.equal(events.length, 1);
    assert.equal(events[0]!.timestamp, "2026-12-09T12:05:00.000Z");
    assert.equal(events[0]!.host, os.hostname());
    assert.equal(events[0]!.decision, "allow");
    assert.equal(events[0]!.provider, "codex");
    assert.deepEqual(events[0]!.labels, { "routing.ticket": "81", "routing.label": "route:fast" });
  } finally {
    cleanup?.();
  }
});

test("usage poll and cap change write usage events", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const nowMs = Date.parse("2026-12-09T12:10:00.000Z");
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "auto", switchHintPct: 100 }),
    claudeUsage: () => ({
      fiveHourPct: 85,
      weeklyPct: 20,
      fiveResetsAt: "2026-12-09T15:00:00Z",
      weeklyResetsAt: "2026-12-15T12:00:00Z",
    }),
    now: () => nowMs,
  });

  const eventLog = makeTestLog(paseoHome, nowMs);
  const cleanup = contribute(harness.server, {
    exec: async () => ({
      stdout: agyJson(0.9, 0.9, "2026-12-09T15:00:00Z", "2026-12-15T12:00:00Z"),
      stderr: "",
    }),
    now: () => nowMs,
    paseoHome,
    eventLog,
  });
  try {
    await flush();
    const refreshStatus = harness.handlers.get("agent-policy.refresh");
    assert.ok(refreshStatus);
    await refreshStatus({}, { paseo: harness.paseo });

    const usageEvents = (await readEvents(paseoHome, eventLog)).filter((e) => e.type === "usage");
    const claudeReading = usageEvents.find((e) => e.provider === "claude" && e.capChange !== true);
    const claudeCap = usageEvents.find((e) => e.provider === "claude" && e.capChange === true);
    assert.ok(claudeReading);
    assert.equal(claudeReading.fiveHourPct, 85);
    assert.ok(claudeCap);
    assert.equal(claudeCap.capped, true);
  } finally {
    cleanup?.();
  }
});

test("handoff writes one handoff event when agent hits usage limit", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const nowMs = Date.parse("2026-12-09T12:15:00.000Z");
  const settings = makeSettings({
    providerMode: "auto",
    handoff: {
      enabled: true,
      claudeProfile: "implementer-claude",
      geminiProfile: "implementer",
    },
  });
  const harness = createPluginHarness({
    settings,
    claudeUsage: () => ({
      fiveHourPct: 10,
      weeklyPct: 10,
      fiveResetsAt: "2026-12-09T15:00:00Z",
      weeklyResetsAt: "2026-12-15T12:00:00Z",
    }),
    now: () => nowMs,
  });

  (harness.paseo.config as { get: () => Promise<unknown> }).get = async () => ({
    config: {
      agentProfiles: [
        { id: "implementer-claude", name: "Claude Implementer", provider: "claude", model: "claude-sonnet-5-5" },
        { id: "implementer", name: "Implementer", provider: "antigravity", model: "gemini-4-hydrogen" },
      ],
    },
  });
  (harness.paseo.agents as unknown as Record<string, unknown>).create = async () => ({ id: "agent-new-1" });
  (harness.paseo.agents as unknown as { ref: (id: string) => unknown }).ref = () => ({
    async refresh() {
      return {
        agent: {
          internal: false,
          currentModeId: "implementer-fast",
          metadata: { [ROLE_META]: "implementer" },
        },
      };
    },
    timeline: {
      async refetch() {
        return {
          entries: [
            { turnId: "t1", item: { type: "user_message", text: "Implement #81" } },
            { turnId: "t1", item: { type: "assistant_message", text: "OpenCode Go quota reached" } },
          ],
        };
      },
    },
  });

  const eventLog = makeTestLog(paseoHome, nowMs);
  const cleanup = contribute(harness.server, {
    exec: async () => ({
      stdout: agyJson(0.9, 0.9, "2026-12-09T15:00:00Z", "2026-12-15T12:00:00Z"),
      stderr: "",
    }),
    now: () => nowMs,
    paseoHome,
    eventLog,
  });
  try {
    await flush();
    const turnAfter = harness.hooks.get("agent.turn.after");
    assert.ok(turnAfter);

    await turnAfter(
      {
        agent: {
          id: "agent-oc-1",
          workspaceId: null,
          parentAgentId: null,
          provider: "opencode",
          cwd: "/repo",
          title: "Implement #81",
          background: false,
          metadata: {
            [ROLE_META]: "implementer",
            "agent-policy.model": "opencode-go/deepseek-v4.1-flash",
            "routing.ticket": "81",
            "routing.label": "route:fast",
          },
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      { paseo: harness.paseo },
    );

    const handoffEvents = (await readEvents(paseoHome, eventLog)).filter((e) => e.type === "handoff");
    assert.equal(handoffEvents.length, 1);
    assert.equal(handoffEvents[0]!.agentId, "agent-oc-1");
    assert.equal(handoffEvents[0]!.status, "handed_off");
    assert.equal(handoffEvents[0]!.newAgentId, "agent-new-1");
    assert.deepEqual(handoffEvents[0]!.labels, { "routing.ticket": "81", "routing.label": "route:fast" });
  } finally {
    cleanup?.();
  }
});

test("agent start and end write agent events with duration, turns, final state, and OpenCode usage", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  let nowMs = Date.parse("2026-12-09T12:20:00.000Z");
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "claude-only" }),
    now: () => nowMs,
  });

  const eventLog = makeTestLog(paseoHome, nowMs);
  const cleanup = contribute(harness.server, {
    fetch: async () =>
      new Response(
        JSON.stringify({
          usage: {
            rolling: { percent: 12 },
            weekly: { percent: 24 },
            monthly: { percent: 30 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    openCodeApiKey: "test-key",
    now: () => nowMs,
    paseoHome,
    eventLog,
  });

  try {
    await flush();
    const refreshStatus = harness.handlers.get("agent-policy.refresh");
    const openBefore = harness.hooks.get("agent.open.before");
    const createAfter = harness.hooks.get("agent.create.after");
    const turnAfter = harness.hooks.get("agent.turn.after");
    const closeAfter = harness.hooks.get("agent.close.after");
    assert.ok(refreshStatus && openBefore && createAfter && turnAfter && closeAfter);

    await refreshStatus({}, { paseo: harness.paseo });
    await openBefore(
      {
        request: {
          agentId: "agent-oc-2",
          workspaceId: null,
          provider: "opencode",
          cwd: "/repo",
          reason: "create",
          purpose: "interactive",
          title: "OC worker",
          background: false,
          labels: { "routing.ticket": "81", "routing.label": "route:standard" },
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: harness.paseo },
    );

    const agent = {
      id: "agent-oc-2",
      workspaceId: null,
      parentAgentId: null,
      provider: "opencode",
      cwd: "/repo",
      title: "OC worker",
      background: false,
      metadata: {},
    };
    await createAfter({ agent }, { paseo: harness.paseo });

    nowMs += 5_000;
    await turnAfter({ agent, turnId: "t1", outcome: { kind: "completed" } }, { paseo: harness.paseo });
    nowMs += 10_000;
    await closeAfter({ agent }, { paseo: harness.paseo });

    const agentEvents = (await readEvents(paseoHome, eventLog)).filter((e) => e.type === "agent");
    assert.equal(agentEvents.length, 2);
    assert.equal(agentEvents[0]!.phase, "start");
    assert.equal(agentEvents[0]!.agentId, "agent-oc-2");
    assert.deepEqual(agentEvents[0]!.labels, { "routing.ticket": "81", "routing.label": "route:standard" });
    assert.deepEqual(agentEvents[0]!.openCodeUsage, { fiveHourPct: 12, weeklyPct: 24, monthlyPct: 30 });

    assert.equal(agentEvents[1]!.phase, "end");
    assert.equal(agentEvents[1]!.durationMs, 15_000);
    assert.equal(agentEvents[1]!.turns, 1);
    assert.equal(agentEvents[1]!.finalState, "completed");
    assert.deepEqual(agentEvents[1]!.openCodeUsageStart, { fiveHourPct: 12, weeklyPct: 24, monthlyPct: 30 });
    assert.deepEqual(agentEvents[1]!.openCodeUsageEnd, { fiveHourPct: 12, weeklyPct: 24, monthlyPct: 30 });
  } finally {
    cleanup?.();
  }
});

test("notification writes one notification event", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const nowMs = Date.parse("2026-12-09T12:30:00.000Z");
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "claude-only" }),
    now: () => nowMs,
  });

  const eventLog = makeTestLog(paseoHome, nowMs);
  const cleanup = contribute(harness.server, { now: () => nowMs, paseoHome, eventLog });
  try {
    await flush();
    const sendTest = harness.handlers.get("agent-policy.test");
    assert.ok(sendTest);
    await sendTest({}, { paseo: harness.paseo });

    const notifEvents = (await readEvents(paseoHome, eventLog)).filter((e) => e.type === "notification");
    assert.equal(notifEvents.length, 1);
    assert.equal(notifEvents[0]!.title, "Agent policy test");
    assert.equal(notifEvents[0]!.push, "sent");
  } finally {
    cleanup?.();
  }
});

test("permission hooks log redacted shell command on passthrough and plugin-decided events", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const nowMs = Date.parse("2026-12-09T12:35:00.000Z");
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "claude-only" }),
    now: () => nowMs,
  });
  (harness.paseo.agents as unknown as { ref: (id: string) => unknown }).ref = () => ({
    async refresh() {
      return null;
    },
    async respondToPermission() {},
    timeline: {
      async refetch() {
        return { entries: [] };
      },
    },
  });

  const eventLog = makeTestLog(paseoHome, nowMs);
  const cleanup = contribute(harness.server, { now: () => nowMs, paseoHome, eventLog });
  try {
    await flush();
    const permBefore = harness.hooks.get("agent.permission.before");
    const permAfter = harness.hooks.get("agent.permission.after");
    assert.ok(permBefore && permAfter);

    const passthroughAgent = {
      id: "agent-pass-1",
      workspaceId: null,
      parentAgentId: null,
      provider: "claude",
      cwd: "/repo",
      title: "Worker",
      background: false,
      metadata: {},
    };
    const credentialCommand = `GITHUB_TOKEN=${"fixture".repeat(4)} gh issue view 88`;

    await permBefore(
      {
        agent: passthroughAgent,
        request: {
          id: "req-pass-shell",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: credentialCommand },
          input: { command: credentialCommand },
        },
      },
      { paseo: harness.paseo },
    );
    await permAfter(
      {
        agent: passthroughAgent,
        requestId: "req-pass-shell",
        resolution: { behavior: "allow" },
      },
      { paseo: harness.paseo },
    );

    const readOnlyAgent = {
      id: "agent-ro-1",
      workspaceId: null,
      parentAgentId: null,
      provider: "claude",
      cwd: "/repo",
      title: "Explorer",
      background: false,
      metadata: { "agent-policy.readOnly": true },
    };

    await permBefore(
      {
        agent: readOnlyAgent,
        request: {
          id: "req-ro-shell",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: "git status" },
          input: { command: "git status" },
        },
      },
      { paseo: harness.paseo },
    );

    await permBefore(
      {
        agent: readOnlyAgent,
        request: {
          id: "req-ro-read",
          kind: "tool",
          name: "read_file",
          detail: { type: "read", filePath: "/repo/README.md" },
          input: { path: "/repo/README.md" },
        },
      },
      { paseo: harness.paseo },
    );

    const events = (await readEvents(paseoHome, eventLog)).filter((e) => e.type === "permission");
    assert.equal(events.length, 3);

    const passEvent = events.find((e) => e.requestId === "req-pass-shell");
    assert.ok(passEvent);
    assert.equal(passEvent.rule, "passthrough");
    assert.equal(passEvent.result, "allow");
    assert.equal(passEvent.tool, "Bash");
    assert.equal(passEvent.command, "GITHUB_TOKEN=[REDACTED] gh issue view 88");

    const roShellEvent = events.find((e) => e.requestId === "req-ro-shell");
    assert.ok(roShellEvent);
    assert.equal(roShellEvent.rule, "read-only");
    assert.equal(roShellEvent.command, "git status");

    const roReadEvent = events.find((e) => e.requestId === "req-ro-read");
    assert.ok(roReadEvent);
    assert.equal("command" in roReadEvent, false);
  } finally {
    cleanup?.();
  }
});

test("permission hook logs allow and deny decisions for the router role", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const nowMs = Date.parse("2026-12-09T12:10:00.000Z");
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "claude-only" }),
    now: () => nowMs,
  });
  const responded: unknown[] = [];
  (harness.paseo.agents as unknown as { ref: (id: string) => unknown }).ref = () => ({
    async refresh() {
      return null;
    },
    async respondToPermission(input: unknown) {
      responded.push(input);
    },
    timeline: {
      async refetch() {
        return { entries: [] };
      },
    },
  });

  const eventLog = makeTestLog(paseoHome, nowMs);
  const cleanup = contribute(harness.server, { now: () => nowMs, paseoHome, eventLog });
  try {
    await flush();
    const permBefore = harness.hooks.get("agent.permission.before");
    assert.ok(permBefore);

    const routerAgent = {
      id: "agent-router-1",
      workspaceId: null,
      parentAgentId: null,
      provider: "claude",
      cwd: "/repo",
      title: "Router",
      background: false,
      metadata: {
        [ROLE_META]: "router",
      },
    };

    await permBefore(
      {
        agent: routerAgent,
        request: {
          id: "req-router-allow",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: "gh issue edit 86 --add-label route:standard", cwd: "/repo" },
          input: { command: "gh issue edit 86 --add-label route:standard" },
        },
      },
      { paseo: harness.paseo },
    );

    await permBefore(
      {
        agent: routerAgent,
        request: {
          id: "req-router-deny",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: "git push origin main", cwd: "/repo" },
          input: { command: "git push origin main" },
        },
      },
      { paseo: harness.paseo },
    );

    assert.equal(responded.length, 2);
    const events = (await readEvents(paseoHome, eventLog)).filter((e) => e.type === "permission");
    assert.equal(events.length, 2);

    const allowEvent = events.find((e) => e.requestId === "req-router-allow");
    assert.ok(allowEvent);
    assert.equal(allowEvent.rule, "router");
    assert.equal(allowEvent.result, "allow");
    assert.equal(allowEvent.command, "gh issue edit 86 --add-label route:standard");

    const denyEvent = events.find((e) => e.requestId === "req-router-deny");
    assert.ok(denyEvent);
    assert.equal(denyEvent.rule, "router");
    assert.equal(denyEvent.result, "deny");
    assert.equal(denyEvent.command, "git push origin main");
  } finally {
    cleanup?.();
  }
});

test("dispose awaits eventLog.flush()", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "claude-only" }),
  });
  let flushed = false;
  let resolveFlush!: () => void;
  const flushDone = new Promise<void>((resolve) => {
    resolveFlush = resolve;
  });
  const eventLog: EventLog = {
    write: () => {},
    currentFilePath: () => "",
    flush: async () => {
      await flushDone;
      flushed = true;
    },
  };

  const cleanup = contribute(harness.server, { paseoHome, eventLog });
  assert.ok(cleanup);
  const disposePromise = cleanup();
  assert.equal(flushed, false);
  resolveFlush();
  await disposePromise;
  assert.equal(flushed, true);
});
