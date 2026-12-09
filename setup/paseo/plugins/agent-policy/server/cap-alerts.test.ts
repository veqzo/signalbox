import assert from "node:assert/strict";
import { test } from "node:test";
import contribute from "../index.server.ts";
import type { ExecFn } from "./guard.ts";
import { agyJson, createPluginHarness, flush, makeSettings, makeTempPaseoHome } from "./test-harness.ts";

test("poll timer refreshes Claude numbers as well as Gemini numbers even when Gemini is signed out", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let geminiAuthError = false;
  let claudeFivePct = 20;
  const exec: ExecFn = async () => {
    if (geminiAuthError) {
      return { stdout: '{"status":"FAILED","error":"Sign in required"}', stderr: "" };
    }
    return {
      stdout: agyJson(0.9, 0.9, "2026-12-04T14:00:00Z", "2026-12-08T12:00:00Z"),
      stderr: "",
    };
  };

  const harness = createPluginHarness({
    settings: makeSettings({ pollSeconds: 600 }),
    claudeUsage: () => ({
      fiveHourPct: claudeFivePct,
      weeklyPct: 10,
      fiveResetsAt: "2026-12-04T14:00:00Z",
      weeklyResetsAt: "2026-12-08T12:00:00Z",
    }),
    now: () => Date.now(),
  });

  const cleanup = contribute(harness.server, { exec, now: () => Date.now(), paseoHome: makeTempPaseoHome(t) });
  try {
    await Promise.resolve();
    await Promise.resolve();

    // Capture paseo via refreshStatus or a hook, then advance timer.
    const readStatus = harness.handlers.get("agent-policy.status");
    const createBefore = harness.hooks.get("agent.create.before");
    assert.ok(readStatus && createBefore);

    await createBefore(
      { request: { config: { provider: "codex", cwd: "/repo" }, metadata: {}, workspaceId: null } },
      { paseo: harness.paseo },
    );

    const beforePollCalls = harness.getClaudeCalls();
    claudeFivePct = 92;
    geminiAuthError = true;

    // Advance one poll interval: timer should poll Gemini (hitting authError) AND Claude (92% >= 70% cap).
    t.mock.timers.tick(600_000);
    await flush();

    assert.ok(harness.getClaudeCalls() > beforePollCalls, "poll timer should refresh Claude numbers");
    const status = (await readStatus({}, { paseo: harness.paseo })) as { claude: { usage: { fiveHourPct: number } | null; over: string | null } };
    assert.equal(status.claude.usage?.fiveHourPct, 92);
    assert.match(status.claude.over ?? "", /5h window at 92%/);

    // Next poll tick when Gemini is authBlocked STILL refreshes Claude.
    claudeFivePct = 95;
    const callsBeforeSecond = harness.getClaudeCalls();
    t.mock.timers.tick(600_000);
    await flush();
    assert.ok(harness.getClaudeCalls() > callsBeforeSecond, "poll timer should keep polling Claude when Gemini is signed out");
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("poll, limit message and agent paths share one cap alert per capped period and suppress fallback pushes", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let geminiFiveRemaining = 0.05; // 95% used -> over 90% cap
  let geminiFiveReset = "2026-12-04T14:00:00Z";
  const weekReset = "2026-12-08T12:00:00Z";
  const exec: ExecFn = async () => ({
    stdout: agyJson(geminiFiveRemaining, 0.9, geminiFiveReset, weekReset),
    stderr: "",
  });

  const harness = createPluginHarness({
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
    now: () => Date.now(),
  });

  const cleanup = contribute(harness.server, { exec, now: () => Date.now(), paseoHome: makeTempPaseoHome(t) });
  try {
    // Initial settings read triggers initial Gemini poll -> sends 1 cap alert.
    await flush();
    assert.equal(harness.pushed.length, 1);
    assert.match(harness.pushed[0]?.title ?? "", /Antigravity is over its cap/);

    const createBefore = harness.hooks.get("agent.create.before");
    const createAfter = harness.hooks.get("agent.create.after");
    const turnAfter = harness.hooks.get("agent.turn.after");
    assert.ok(createBefore && createAfter && turnAfter);

    // Agent creation falls back to Claude -> NO second cap alert and NO fallback push.
    const created = (await createBefore(
      {
        request: {
          config: { provider: "antigravity", model: "gemini-4-hydrogen", modeId: "auto", cwd: "/repo" },
          metadata: {},
          workspaceId: null,
        },
      },
      { paseo: harness.paseo },
    )) as { config: { provider: string }; metadata: Record<string, unknown> };
    assert.equal(created.config.provider, "claude");
    await createAfter(
      {
        agent: {
          id: "ag-1",
          workspaceId: null,
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: "Task",
          background: false,
          metadata: created.metadata,
        },
      },
      { paseo: harness.paseo },
    );
    assert.equal(harness.pushed.length, 1);

    // Limit message fires in same capped period -> NO second cap alert.
    await turnAfter(
      {
        agent: {
          id: "ag-lim",
          workspaceId: null,
          parentAgentId: null,
          provider: "antigravity",
          cwd: "/repo",
          title: "Task",
          background: false,
          metadata: {},
        },
        turnId: "t-1",
        outcome: { kind: "failed", error: { message: "RESOURCE_EXHAUSTED" } },
      },
      { paseo: harness.paseo },
    );
    assert.equal(harness.pushed.length, 1);

    // 40 minutes later (> old 30-min cooldown), still before 14:00 reset -> NO repeat alert.
    t.mock.timers.tick(40 * 60_000);
    await flush();
    assert.equal(harness.pushed.length, 1);

    // After 14:00 reset passes with usage reset to 10% -> NO recovery push, NO cap alert.
    geminiFiveRemaining = 0.9;
    geminiFiveReset = "2026-12-04T19:00:00Z";
    t.mock.timers.tick(80 * 60_000); // now = 14:00
    await flush();
    assert.equal(harness.pushed.length, 1);

    // In the next period, usage climbs back to 95% -> sends a NEW cap alert.
    geminiFiveRemaining = 0.05;
    t.mock.timers.tick(10 * 60_000); // now = 14:10
    await flush();
    assert.equal(harness.pushed.length, 2);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("limit message or agent path sends the single cap alert if it fires first, and keeps non-cap fallback pushes", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let claudeFivePct = 10;
  let geminiSignedOut = false;
  const exec: ExecFn = async () => {
    if (geminiSignedOut) {
      return { stdout: '{"status":"FAILED","error":"Sign in required"}', stderr: "" };
    }
    return {
      stdout: agyJson(0.9, 0.9, "2026-12-04T14:00:00Z", "2026-12-08T12:00:00Z"),
      stderr: "",
    };
  };

  const baseSettings = makeSettings();
  const harness = createPluginHarness({
    settings: makeSettings({ pollSeconds: 600, fallback: { ...baseSettings.fallback, enabled: false } }),
    claudeUsage: () => ({
      fiveHourPct: claudeFivePct,
      weeklyPct: 10,
      fiveResetsAt: "2026-12-04T14:00:00Z",
      weeklyResetsAt: "2026-12-08T12:00:00Z",
    }),
    now: () => Date.now(),
  });

  const cleanup = contribute(harness.server, { exec, now: () => Date.now(), paseoHome: makeTempPaseoHome(t) });
  try {
    await flush();
    assert.equal(harness.pushed.length, 0);

    const createBefore = harness.hooks.get("agent.create.before");
    const createAfter = harness.hooks.get("agent.create.after");
    assert.ok(createBefore && createAfter);

    // 1. Agent path discovers Claude is over cap (90% >= 70%) -> sends 1 cap alert (even when blocked).
    claudeFivePct = 90;
    await assert.rejects(
      createBefore(
        { request: { config: { provider: "claude", model: "claude-sonnet-5-5", cwd: "/repo" }, metadata: {}, workspaceId: null } },
        { paseo: harness.paseo },
      ),
      /fallback is off/,
    );
    assert.equal(harness.pushed.length, 1);
    assert.match(harness.pushed[0]?.title ?? "", /Claude is over its cap/);

    // Second blocked agent in same period does NOT send a duplicate blocked alert.
    await assert.rejects(
      createBefore(
        { request: { config: { provider: "claude", model: "claude-sonnet-5-5", cwd: "/repo" }, metadata: {}, workspaceId: null } },
        { paseo: harness.paseo },
      ),
      /fallback is off/,
    );
    assert.equal(harness.pushed.length, 1);

    // 2. Fallback without a cap alert (sign-in required on antigravity) STILL sends a fallback push.
    geminiSignedOut = true;
    const refresh = harness.handlers.get("agent-policy.refresh");
    assert.ok(refresh);
    await refresh({}, { paseo: harness.paseo });
    assert.equal(harness.pushed.length, 1);

    // Enable fallback by simulating agent.create.after metadata from a non-cap fallback.
    await createAfter(
      {
        agent: {
          id: "ag-signout",
          workspaceId: null,
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: "Signed out fallback",
          background: false,
          metadata: {
            "agent-policy.fallbackFrom": "antigravity",
            "agent-policy.reason": "Antigravity: sign in required",
          },
        },
      },
      { paseo: harness.paseo },
    );
    assert.equal(harness.pushed.length, 2);
    assert.match(harness.pushed[1]?.title ?? "", /Fallback: Antigravity > Claude/);

    // 3. Limit message firing before any poll sends 1 cap alert, and later poll + fallback send 0 more.
    const limExec: ExecFn = async () => ({
      stdout: agyJson(0.9, 0.9, "2026-12-04T14:00:00Z", "2026-12-08T12:00:00Z"),
      stderr: "",
    });
    const limHarness = createPluginHarness({
      settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
      now: () => Date.now(),
    });
    const limCleanup = contribute(limHarness.server, {
      exec: limExec,
      now: () => Date.now(),
      paseoHome: makeTempPaseoHome(t),
    });
    try {
      // Wait for settings.read without letting poll finish first? No, test Claude limit message before any Claude poll!
      await flush();
      const limTurnAfter = limHarness.hooks.get("agent.turn.after");
      const limCreateBefore = limHarness.hooks.get("agent.create.before");
      const limCreateAfter = limHarness.hooks.get("agent.create.after");
      assert.ok(limTurnAfter && limCreateBefore && limCreateAfter);

      const countBefore = limHarness.pushed.length;
      await limTurnAfter(
        {
          agent: {
            id: "cl-lim",
            workspaceId: null,
            parentAgentId: null,
            provider: "claude",
            cwd: "/repo",
            title: "Claude task",
            background: false,
            metadata: {},
          },
          turnId: "t-cl",
          outcome: { kind: "failed", error: { message: "usage limit reached" } },
        },
        { paseo: limHarness.paseo },
      );
      assert.equal(limHarness.pushed.length, countBefore + 1);
      assert.match(limHarness.pushed.at(-1)?.title ?? "", /Claude is over its cap/);

      // Subsequent Claude agent fallback does NOT send another cap alert or a fallback push.
      const fallbackRes = (await limCreateBefore(
        {
          request: {
            config: { provider: "claude", model: "claude-sonnet-5-5", modeId: "auto", cwd: "/repo" },
            metadata: {},
            workspaceId: null,
          },
        },
        { paseo: limHarness.paseo },
      )) as { config: { provider: string }; metadata: Record<string, unknown> };
      assert.equal(fallbackRes.config.provider, "antigravity");
      await limCreateAfter(
        {
          agent: {
            id: "cl-fallback",
            workspaceId: null,
            parentAgentId: null,
            provider: "antigravity",
            cwd: "/repo",
            title: "Fallback",
            background: false,
            metadata: fallbackRes.metadata,
          },
        },
        { paseo: limHarness.paseo },
      );
      assert.equal(limHarness.pushed.length, countBefore + 1);
    } finally {
      if (typeof limCleanup === "function") limCleanup();
    }
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("single-provider mode at cap blocks agent.create.before and sends one ntfy alert with reset time", async (t) => {
  const originalFetch = globalThis.fetch;
  const ntfyBodies: string[] = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    ntfyBodies.push(typeof init?.body === "string" ? init.body : "");
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  try {
    const nowMs = Date.parse("2026-12-04T12:00:00Z");
    const claudeReset = "2026-12-04T14:00:00.000Z";
    const claudeExec: ExecFn = async () => ({
      stdout: agyJson(0.9, 0.9, "2026-12-04T15:00:00.000Z", "2026-12-08T12:00:00.000Z"),
      stderr: "",
    });
    const claudeHarness = createPluginHarness({
      now: () => nowMs,
      settings: makeSettings({
        providerMode: "claude-only",
        ntfy: { enabled: true, url: "https://ntfy.sh", topic: "alerts" },
      }),
      claudeUsage: () => ({
        fiveHourPct: 90,
        weeklyPct: 10,
        fiveResetsAt: claudeReset,
        weeklyResetsAt: "2026-12-08T12:00:00.000Z",
      }),
    });
    const claudeCleanup = contribute(claudeHarness.server, {
      exec: claudeExec,
      now: () => nowMs,
      paseoHome: makeTempPaseoHome(t),
    });
    try {
      await flush();
      const createBefore = claudeHarness.hooks.get("agent.create.before");
      assert.ok(createBefore);

      await assert.rejects(
        () =>
          createBefore(
            {
              request: {
                config: { provider: "antigravity", model: "gemini-4-hydrogen", modeId: "auto", cwd: "/repo" },
                metadata: {},
                workspaceId: null,
              },
            },
            { paseo: claudeHarness.paseo },
          ),
        /provider mode is claude-only/,
      );
      await flush();

      // Second blocked start in the same capped period sends no duplicate alert.
      await assert.rejects(
        () =>
          createBefore(
            {
              request: {
                config: { provider: "claude", model: "claude-sonnet-5-5", modeId: "auto", cwd: "/repo" },
                metadata: {},
                workspaceId: null,
              },
            },
            { paseo: claudeHarness.paseo },
          ),
        /provider mode is claude-only/,
      );
      await flush();

      assert.equal(ntfyBodies.length, 1);
      assert.match(ntfyBodies[0] ?? "", /2026-12-04T14:00:00\.000Z/);
      assert.doesNotMatch(ntfyBodies[0] ?? "", /fall back/);
    } finally {
      if (typeof claudeCleanup === "function") claudeCleanup();
    }

    ntfyBodies.length = 0;
    const agyReset = "2026-12-04T15:00:00.000Z";
    const agyExec: ExecFn = async () => ({
      stdout: agyJson(0.05, 0.9, agyReset, "2026-12-08T12:00:00.000Z"),
      stderr: "",
    });
    const agyHarness = createPluginHarness({
      now: () => nowMs,
      settings: makeSettings({
        providerMode: "antigravity-only",
        switchHintPct: 100,
        ntfy: { enabled: true, url: "https://ntfy.sh", topic: "alerts" },
      }),
      claudeUsage: () => ({
        fiveHourPct: 10,
        weeklyPct: 10,
        fiveResetsAt: claudeReset,
        weeklyResetsAt: "2026-12-08T12:00:00.000Z",
      }),
    });
    const agyCleanup = contribute(agyHarness.server, {
      exec: agyExec,
      now: () => nowMs,
      paseoHome: makeTempPaseoHome(t),
    });
    try {
      await flush();
      const createBefore = agyHarness.hooks.get("agent.create.before");
      assert.ok(createBefore);

      await assert.rejects(
        () =>
          createBefore(
            {
              request: {
                config: { provider: "claude", model: "claude-sonnet-5-5", modeId: "auto", cwd: "/repo" },
                metadata: {},
                workspaceId: null,
              },
            },
            { paseo: agyHarness.paseo },
          ),
        /provider mode is antigravity-only/,
      );
      await flush();

      assert.equal(ntfyBodies.length, 1);
      assert.match(ntfyBodies[0] ?? "", /2026-12-04T15:00:00\.000Z/);
      assert.doesNotMatch(ntfyBodies[0] ?? "", /fall back/);
    } finally {
      if (typeof agyCleanup === "function") agyCleanup();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("single-provider limit message with later weekly reset names the weekly reset in the alert", async (t) => {
  const originalFetch = globalThis.fetch;
  const ntfyBodies: string[] = [];
  let failNtfy = true;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    if (failNtfy) return new Response("err", { status: 500 });
    ntfyBodies.push(typeof init?.body === "string" ? init.body : "");
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  try {
    const nowMs = Date.parse("2026-12-04T12:00:00.000Z");
    const weeklyReset = "2026-12-08T12:00:00.000Z";
    const exec: ExecFn = async () => ({
      stdout: agyJson(0.05, 0.05, "2026-12-04T14:00:00.000Z", weeklyReset),
      stderr: "",
    });
    const harness = createPluginHarness({
      now: () => nowMs,
      shouldFailPush: () => failNtfy,
      settings: makeSettings({
        providerMode: "antigravity-only",
        switchHintPct: 100,
        ntfy: { enabled: true, url: "https://ntfy.sh", topic: "alerts" },
      }),
    });
    const cleanup = contribute(harness.server, {
      exec,
      now: () => nowMs,
      paseoHome: makeTempPaseoHome(t),
    });
    try {
      await flush();
      failNtfy = false;

      const turnAfter = harness.hooks.get("agent.turn.after");
      assert.ok(turnAfter);
      await turnAfter(
        {
          agent: {
            id: "agy-lim",
            workspaceId: null,
            parentAgentId: null,
            provider: "antigravity",
            cwd: "/repo",
            title: "Agy task",
            background: false,
            metadata: {},
          },
          turnId: "t-agy",
          outcome: { kind: "failed", error: { message: "quota exceeded" } },
        },
        { paseo: harness.paseo },
      );
      await flush();

      assert.equal(ntfyBodies.length, 1);
      assert.match(ntfyBodies[0] ?? "", /2026-12-08T12:00:00\.000Z/);
    } finally {
      if (typeof cleanup === "function") cleanup();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("weekly-capped provider sends no second alert when 5h reset passes and provider stays capped", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  const fiveReset1 = "2026-12-04T14:00:00.000Z";
  const fiveReset1Ms = Date.parse(fiveReset1);
  const fiveReset2 = "2026-12-04T19:00:00.000Z";
  const weeklyReset = "2026-12-08T12:00:00.000Z";

  const harness = createPluginHarness({
    now: () => Date.now(),
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
    claudeUsage: () =>
      Date.now() < fiveReset1Ms
        ? {
            fiveHourPct: 95,
            weeklyPct: 75, // below Claude 80% weekly cap
            fiveResetsAt: fiveReset1,
            weeklyResetsAt: weeklyReset,
          }
        : {
            fiveHourPct: 0,
            weeklyPct: 85, // over Claude 80% weekly cap after 5h reset
            fiveResetsAt: fiveReset2,
            weeklyResetsAt: weeklyReset,
          },
  });

  const cleanup = contribute(harness.server, {
    exec: async () => ({
      stdout: agyJson(0.9, 0.9, "2026-12-04T15:00:00Z", weeklyReset),
      stderr: "",
    }),
    now: () => Date.now(),
    paseoHome: makeTempPaseoHome(t),
  });

  try {
    await flush();
    const refreshStatus = harness.handlers.get("agent-policy.refresh");
    const createAfter = harness.hooks.get("agent.create.after");
    assert.ok(refreshStatus && createAfter);
    await refreshStatus({}, { paseo: harness.paseo });
    await flush();
    // Initial poll at 12:00 -> Claude 5h capped (weekly 75% < 80%), sends 1st alert.
    assert.equal(harness.pushed.length, 1);

    // Tick every 10 min until 14:10 (past 5h reset): at 14:00, 5h resets to 0% while weekly hits 85%.
    // Provider stayed capped across the 5h reset -> must NOT send a second alert or unblock fallback alerts.
    for (let i = 0; i < 13; i++) {
      t.mock.timers.tick(600_000);
      await flush();
    }

    assert.equal(harness.pushed.length, 1);

    await createAfter(
      {
        agent: {
          id: "cl-fb-weekly",
          workspaceId: null,
          parentAgentId: null,
          provider: "antigravity",
          cwd: "/repo",
          title: "Fallback task",
          background: false,
          metadata: {
            "agent-policy.fallbackFrom": "claude",
            "agent-policy.reason": "Claude: weekly window at 85% (cap 80%)",
          },
        },
      },
      { paseo: harness.paseo },
    );
    assert.equal(harness.pushed.length, 1);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("back-to-back capped 5h windows send one alert and keep fallback suppressed", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  const reset1 = "2026-12-04T14:00:00.000Z";
  const reset2 = "2026-12-04T19:00:00.000Z";
  const reset3 = "2026-12-05T00:00:00.000Z";
  const weekReset = "2026-12-08T12:00:00.000Z";
  const reset1Ms = Date.parse(reset1);
  const reset2Ms = Date.parse(reset2);
  const reCapMs = Date.parse("2026-12-04T19:10:00.000Z");

  const exec: ExecFn = async () => {
    const now = Date.now();
    if (now < reset1Ms) {
      return { stdout: agyJson(0.05, 0.8, reset1, weekReset), stderr: "" };
    }
    if (now < reset2Ms) {
      return { stdout: agyJson(0.05, 0.8, reset2, weekReset), stderr: "" };
    }
    if (now < reCapMs) {
      return { stdout: agyJson(0.9, 0.8, reset3, weekReset), stderr: "" };
    }
    return { stdout: agyJson(0.05, 0.8, reset3, weekReset), stderr: "" };
  };

  const harness = createPluginHarness({
    now: () => Date.now(),
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
  });
  const cleanup = contribute(harness.server, { exec, now: () => Date.now(), paseoHome: makeTempPaseoHome(t) });

  try {
    await flush();
    assert.equal(harness.pushed.length, 1);

    const createAfter = harness.hooks.get("agent.create.after");
    assert.ok(createAfter);

    // Tick across reset1 (14:00 -> 14:10) while 5h remains capped in the next 5h window.
    for (let i = 0; i < 13; i++) {
      t.mock.timers.tick(600_000);
      await flush();
    }
    assert.equal(harness.pushed.length, 1);

    await createAfter(
      {
        agent: {
          id: "agy-fb-1",
          workspaceId: null,
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: "Fallback task",
          background: false,
          metadata: {
            "agent-policy.fallbackFrom": "antigravity",
            "agent-policy.reason": "Antigravity: 5h window at 95% (cap 90%)",
          },
        },
      },
      { paseo: harness.paseo },
    );
    assert.equal(harness.pushed.length, 1);

    // Advance to 19:00 (reset2 passes and fresh reading is 10%, below cap): period ends with no recovery push.
    for (let i = 0; i < 29; i++) {
      t.mock.timers.tick(600_000);
      await flush();
    }
    assert.equal(harness.pushed.length, 1);

    // At 19:10 in the new period, usage hits 95% again -> sends a new cap alert.
    t.mock.timers.tick(600_000);
    await flush();
    assert.equal(harness.pushed.length, 2);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("1h limit-message estimate that expires while polls still show the cap sends no second alert", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let pollReturnsCapped = false;
  const exec: ExecFn = async () => {
    if (!pollReturnsCapped) {
      throw new Error("ETIMEDOUT");
    }
    return { stdout: agyJson(0.05, 0.8, null, null), stderr: "" };
  };

  const harness = createPluginHarness({
    now: () => Date.now(),
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
  });
  const cleanup = contribute(harness.server, { exec, now: () => Date.now(), paseoHome: makeTempPaseoHome(t) });

  try {
    await flush();
    assert.equal(harness.pushed.length, 0);

    const turnAfter = harness.hooks.get("agent.turn.after");
    const createAfter = harness.hooks.get("agent.create.after");
    assert.ok(turnAfter && createAfter);

    // Limit message at 12:00 sets 1h estimate (13:00) and sends the single cap alert.
    await turnAfter(
      {
        agent: {
          id: "agy-lim-1",
          workspaceId: null,
          parentAgentId: null,
          provider: "antigravity",
          cwd: "/repo",
          title: "Task",
          background: false,
          metadata: {},
        },
        turnId: "t-lim-1",
        outcome: { kind: "failed", error: { message: "RESOURCE_EXHAUSTED" } },
      },
      { paseo: harness.paseo },
    );
    await flush();
    assert.equal(harness.pushed.length, 1);

    // Subsequent polls report 95% usage (over cap) with null reset while 13:00 passes -> must not re-alert.
    pollReturnsCapped = true;
    for (let i = 0; i < 7; i++) {
      t.mock.timers.tick(600_000);
      await flush();
    }
    assert.equal(harness.pushed.length, 1);

    await createAfter(
      {
        agent: {
          id: "agy-fb-lim",
          workspaceId: null,
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: "Fallback task",
          background: false,
          metadata: {
            "agent-policy.fallbackFrom": "antigravity",
            "agent-policy.reason": "Antigravity: 5h window at 95% (cap 90%)",
          },
        },
      },
      { paseo: harness.paseo },
    );
    assert.equal(harness.pushed.length, 1);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("null reset keeps capped period across cap crossings for 1h and ends on fresh non-capped reading after 1h", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let fiveRemaining = 0.05; // 95% used -> over 90% cap
  const exec: ExecFn = async () => ({
    stdout: agyJson(fiveRemaining, 0.8, null, null),
    stderr: "",
  });

  const harness = createPluginHarness({
    now: () => Date.now(),
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
  });
  const cleanup = contribute(harness.server, { exec, now: () => Date.now(), paseoHome: makeTempPaseoHome(t) });

  try {
    // 12:00 initial poll -> over cap with null reset -> 1st alert.
    await flush();
    assert.equal(harness.pushed.length, 1);

    const createAfter = harness.hooks.get("agent.create.after");
    assert.ok(createAfter);

    // 12:10 - 12:20 (< 1h): drops to 80% (fresh, below cap) -> must NOT end null-reset period early.
    fiveRemaining = 0.2;
    t.mock.timers.tick(600_000);
    await flush();
    t.mock.timers.tick(600_000);
    await flush();
    assert.equal(harness.pushed.length, 1);

    // 12:30 (< 1h): crosses back to 95% -> must NOT send a second alert or unblock fallback push.
    fiveRemaining = 0.05;
    t.mock.timers.tick(600_000);
    await flush();
    assert.equal(harness.pushed.length, 1);

    await createAfter(
      {
        agent: {
          id: "agy-fb-null",
          workspaceId: null,
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: "Fallback task",
          background: false,
          metadata: {
            "agent-policy.fallbackFrom": "antigravity",
            "agent-policy.reason": "Antigravity: 5h window at 95% (cap 90%)",
          },
        },
      },
      { paseo: harness.paseo },
    );
    assert.equal(harness.pushed.length, 1);

    // 12:40 - 13:00 (>= 1h, still capped): period stays open without a second alert.
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(600_000);
      await flush();
    }
    assert.equal(harness.pushed.length, 1);

    // 13:10 (>= 1h, fresh non-capped 50%): period ends with no recovery push.
    fiveRemaining = 0.5;
    t.mock.timers.tick(600_000);
    await flush();
    assert.equal(harness.pushed.length, 1);

    // 13:20: crossing back to 95% starts a new period and sends a second alert.
    fiveRemaining = 0.05;
    t.mock.timers.tick(600_000);
    await flush();
    assert.equal(harness.pushed.length, 2);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("several parallel announceCaps calls at the cap send exactly one alert", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  let resolvePush!: () => void;
  const pushGate = new Promise<void>((resolve) => {
    resolvePush = resolve;
  });
  const pushed: Array<{ title: string; body: string; key?: string }> = [];

  const harness = createPluginHarness({
    now: () => baseMs,
    settings: makeSettings({ pollSeconds: 600 }),
    claudeUsage: () => ({
      fiveHourPct: 95,
      weeklyPct: 10,
      fiveResetsAt: "2026-12-04T14:00:00.000Z",
      weeklyResetsAt: "2026-12-08T12:00:00.000Z",
    }),
  });
  (harness.server as unknown as { notifications: { send: (input: { title: string; body: string; key?: string }) => Promise<{ status: string }> } }).notifications.send = async (input) => {
    await pushGate;
    pushed.push(input);
    return { status: "sent" };
  };

  const cleanup = contribute(harness.server, {
    exec: async () => ({
      stdout: agyJson(0.9, 0.9, "2026-12-04T15:00:00Z", "2026-12-08T12:00:00Z"),
      stderr: "",
    }),
    now: () => baseMs,
    paseoHome: makeTempPaseoHome(t),
  });

  try {
    await flush();
    const createBefore = harness.hooks.get("agent.create.before");
    const refreshStatus = harness.handlers.get("agent-policy.refresh");
    assert.ok(createBefore && refreshStatus);

    // Trigger 3 concurrent paths that all call announceCaps while notifications.send is still in flight.
    const calls = Promise.all([
      refreshStatus({}, { paseo: harness.paseo }),
      createBefore(
        { request: { config: { provider: "claude", cwd: "/repo" }, metadata: {}, workspaceId: null } },
        { paseo: harness.paseo },
      ),
      createBefore(
        { request: { config: { provider: "claude", cwd: "/repo" }, metadata: {}, workspaceId: null } },
        { paseo: harness.paseo },
      ),
    ]);
    await flush();
    resolvePush();
    await calls;
    await flush();

    assert.equal(pushed.length, 1);
  } finally {
    resolvePush();
    if (typeof cleanup === "function") cleanup();
  }
});

test("repeated polls with fluctuating usage during one capped period send exactly one alert", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  const fiveReset = "2026-12-04T14:00:00.000Z";
  const weeklyReset = "2026-12-08T12:00:00.000Z";
  let fiveHourPct = 71; // cap is 70%

  const harness = createPluginHarness({
    now: () => Date.now(),
    settings: makeSettings({ pollSeconds: 600 }),
    claudeUsage: () => ({
      fiveHourPct,
      weeklyPct: 10,
      fiveResetsAt: fiveReset,
      weeklyResetsAt: weeklyReset,
    }),
  });

  const cleanup = contribute(harness.server, {
    exec: async () => ({
      stdout: agyJson(0.9, 0.9, "2026-12-04T15:00:00Z", weeklyReset),
      stderr: "",
    }),
    now: () => Date.now(),
    paseoHome: makeTempPaseoHome(t),
  });

  try {
    await flush();
    const refreshStatus = harness.handlers.get("agent-policy.refresh");
    assert.ok(refreshStatus);

    // 1. Poll at 12:00 -> 71% (over 70% cap) -> sends 1st alert.
    await refreshStatus({}, { paseo: harness.paseo });
    await flush();
    assert.equal(harness.pushed.length, 1);

    // 2. Poll at 12:10 -> fluctuates to 69% (just below cap) in the same 5h window.
    fiveHourPct = 69;
    t.mock.timers.tick(600_000);
    await flush();
    assert.equal(harness.pushed.length, 1);

    // 3. Poll at 12:20 -> back to 71% in the SAME 5h window -> must NOT send a second alert.
    fiveHourPct = 71;
    t.mock.timers.tick(600_000);
    await flush();
    assert.equal(harness.pushed.length, 1);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("persists cap dedup state across plugin restarts and single-provider blocked starts", async (t) => {
  const baseMs = Date.parse("2026-12-04T12:00:00Z");
  const paseoHome = makeTempPaseoHome(t);
  const claudeUsage = () => ({
    fiveHourPct: 92,
    weeklyPct: 10,
    fiveResetsAt: "2026-12-04T14:00:00.000Z",
    weeklyResetsAt: "2026-12-08T12:00:00.000Z",
  });
  const exec: ExecFn = async () => ({
    stdout: agyJson(0.9, 0.9, "2026-12-04T15:00:00Z", "2026-12-08T12:00:00Z"),
    stderr: "",
  });

  // 1. First plugin instance: single-provider blocked start sends 1 alert.
  const h1 = createPluginHarness({
    now: () => baseMs,
    settings: makeSettings({ providerMode: "claude-only" }),
    claudeUsage,
  });
  const c1 = contribute(h1.server, { exec, now: () => baseMs, paseoHome });
  try {
    await flush();
    const createBefore1 = h1.hooks.get("agent.create.before");
    assert.ok(createBefore1);
    await assert.rejects(
      () =>
        createBefore1(
          { request: { config: { provider: "claude", cwd: "/repo" }, metadata: {}, workspaceId: null } },
          { paseo: h1.paseo },
        ),
      /provider mode is claude-only/,
    );
    await flush();
    assert.equal(h1.pushed.length, 1);
  } finally {
    if (typeof c1 === "function") c1();
  }

  // 2. Plugin restarts in the same capped period (10 min later): must NOT send a second alert.
  const laterMs = baseMs + 10 * 60_000;
  const h2 = createPluginHarness({
    now: () => laterMs,
    settings: makeSettings({ providerMode: "claude-only" }),
    claudeUsage,
  });
  const c2 = contribute(h2.server, { exec, now: () => laterMs, paseoHome });
  try {
    await flush();
    const createBefore2 = h2.hooks.get("agent.create.before");
    assert.ok(createBefore2);
    await assert.rejects(
      () =>
        createBefore2(
          { request: { config: { provider: "claude", cwd: "/repo" }, metadata: {}, workspaceId: null } },
          { paseo: h2.paseo },
        ),
      /provider mode is claude-only/,
    );
    await flush();
    assert.equal(h2.pushed.length, 0);
  } finally {
    if (typeof c2 === "function") c2();
  }
});
