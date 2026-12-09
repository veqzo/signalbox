import assert from "node:assert/strict";
import { test } from "node:test";
import contribute from "../index.server.ts";
import type { ExecFn, FetchFn } from "./guard.ts";
import { agyJson, createPluginHarness, flush, makeSettings, makeTempPaseoHome } from "./test-harness.ts";

function goUsageJson(
  rollingPct: number,
  weeklyPct: number,
  monthlyPct: number,
  options?: {
    rollingStatus?: "ok" | "rate-limited";
    weeklyStatus?: "ok" | "rate-limited";
    monthlyStatus?: "ok" | "rate-limited";
    rollingResetsAt?: string;
    weeklyResetsAt?: string;
    monthlyResetsAt?: string;
  },
): string {
  return JSON.stringify({
    usage: {
      rolling: {
        status: options?.rollingStatus ?? "ok",
        percent: rollingPct,
        resetsAt: options?.rollingResetsAt ?? "2026-12-08T17:00:00.000Z",
      },
      weekly: {
        status: options?.weeklyStatus ?? "ok",
        percent: weeklyPct,
        resetsAt: options?.weeklyResetsAt ?? "2026-12-14T00:00:00.000Z",
      },
      monthly: {
        status: options?.monthlyStatus ?? "ok",
        percent: monthlyPct,
        resetsAt: options?.monthlyResetsAt ?? "2027-01-01T00:00:00.000Z",
      },
    },
  });
}

test("OpenCode Go cap blocks all Go models, sends one cap alert per period, and resumes below cap", async (t) => {
  const baseMs = Date.parse("2026-12-08T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let goPayload = goUsageJson(20, 30, 40);
  const exec: ExecFn = async () => ({
    stdout: agyJson(0.9, 0.9, "2026-12-08T17:00:00.000Z", "2026-12-14T00:00:00.000Z"),
    stderr: "",
  });
  const fetch: FetchFn = async (url) => {
    assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
    return {
      ok: true,
      status: 200,
      text: async () => goPayload,
    };
  };

  const harness = createPluginHarness({
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
    now: () => Date.now(),
  });

  const cleanup = contribute(harness.server, {
    exec,
    fetch,
    openCodeApiKey: "test-go-key",
    now: () => Date.now(),
    paseoHome: makeTempPaseoHome(t),
  });
  try {
    await flush();

    const createBefore = harness.hooks.get("agent.create.before");
    const turnAfter = harness.hooks.get("agent.turn.after");
    assert.ok(createBefore && turnAfter);

    // Below cap: opencode-go/deepseek-v4.1-flash is allowed.
    const allowed = (await createBefore(
      {
        request: {
          config: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", modeId: "plan", cwd: "/repo" },
          metadata: {},
          workspaceId: null,
        },
      },
      { paseo: harness.paseo },
    )) as { config: { provider: string; model?: string } };
    assert.equal(allowed.config.provider, "opencode");
    assert.equal(allowed.config.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(harness.pushed.length, 0);

    // Advance one poll with rolling 5h window over cap (95% >= 90%).
    goPayload = goUsageJson(95, 30, 40, { rollingResetsAt: "2026-12-08T12:15:00.000Z" });
    t.mock.timers.tick(600_000);
    await flush();

    assert.equal(harness.pushed.length, 1);
    assert.match(harness.pushed[0]?.title ?? "", /OpenCode Go is over its cap/);

    // Both primary and alternate Go models are blocked (switching Go models cannot bypass cap).
    for (const model of ["opencode-go/deepseek-v4.1-flash", "opencode-go/glm-5.3-flash", "opencode-go/kimi-k3"]) {
      await assert.rejects(
        () =>
          createBefore(
            {
              request: {
                config: { provider: "opencode", model, modeId: "plan", cwd: "/repo" },
                metadata: {},
                workspaceId: null,
              },
            },
            { paseo: harness.paseo },
          ),
        /OpenCode Go: 5h window at 95%/,
      );
    }

    // A Go limit message in the same capped period produces no second cap alert.
    await turnAfter(
      {
        agent: {
          id: "oc-1",
          workspaceId: null,
          parentAgentId: null,
          provider: "opencode",
          cwd: "/repo",
          title: "Explorer",
          background: false,
          metadata: { "agent-policy.model": "opencode-go/deepseek-v4.1-flash" },
        },
        turnId: "t-1",
        outcome: { kind: "failed", error: { message: "OpenCode Go 5-hour allowance reached" } },
      },
      { paseo: harness.paseo },
    );
    assert.equal(harness.pushed.length, 1);

    // Next poll drops below cap: assignments resume.
    goPayload = goUsageJson(10, 30, 40, { rollingResetsAt: "2026-12-08T22:00:00.000Z" });
    t.mock.timers.tick(600_000);
    await flush();

    const resumed = (await createBefore(
      {
        request: {
          config: { provider: "opencode", model: "opencode-go/glm-5.3-flash", modeId: "plan", cwd: "/repo" },
          metadata: {},
          workspaceId: null,
        },
      },
      { paseo: harness.paseo },
    )) as { config: { provider: string; model?: string } };
    assert.equal(resumed.config.provider, "opencode");
    assert.equal(resumed.config.model, "opencode-go/glm-5.3-flash");

    // Weekly cap in a new period produces a new cap alert and stays blocked until weekly also drops below cap.
    goPayload = goUsageJson(20, 92, 40, { weeklyResetsAt: "2026-12-14T00:00:00.000Z" });
    t.mock.timers.tick(600_000);
    await flush();
    assert.equal(harness.pushed.length, 2);
    assert.match(harness.pushed[1]?.body ?? "", /weekly window at 92%/);

    await assert.rejects(
      () =>
        createBefore(
          {
            request: {
              config: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", modeId: "plan", cwd: "/repo" },
              metadata: {},
              workspaceId: null,
            },
          },
          { paseo: harness.paseo },
        ),
      /OpenCode Go: weekly window at 92%/,
    );
    // Generic OpenCode / non-Go models remain allowed even while Go is capped.
    for (const model of ["opencode/big-pickle", "anthropic/claude-sonnet-4", undefined]) {
      const generic = (await createBefore(
        {
          request: {
            config: { provider: "opencode", ...(model ? { model } : {}), modeId: "plan", cwd: "/repo" },
            metadata: {},
            workspaceId: null,
          },
        },
        { paseo: harness.paseo },
      )) as { config: { provider: string; model?: string } };
      assert.equal(generic.config.provider, "opencode");
      assert.equal(generic.config.model, model);
    }
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("transient/model failures do not cap Go and remote errors are not surfaced in status", async (t) => {
  const baseMs = Date.parse("2026-12-08T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let mode: "ok" | "remote-error" | "throw" = "ok";
  const exec: ExecFn = async () => ({
    stdout: agyJson(0.9, 0.9, "2026-12-08T17:00:00.000Z", "2026-12-14T00:00:00.000Z"),
    stderr: "",
  });
  const fetch: FetchFn = async () => {
    if (mode === "throw") {
      throw new Error("ECONNREFUSED 10.0.0.5:443 internal-secret");
    }
    if (mode === "remote-error") {
      return {
        ok: false,
        status: 502,
        text: async () => JSON.stringify({ type: "error", error: { message: "upstream secret trace" } }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => goUsageJson(20, 30, 40),
    };
  };

  const harness = createPluginHarness({
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
    now: () => Date.now(),
  });

  const cleanup = contribute(harness.server, {
    exec,
    fetch,
    openCodeApiKey: "disposable-test-key",
    now: () => Date.now(),
    paseoHome: makeTempPaseoHome(t),
  });
  try {
    await flush();

    const createBefore = harness.hooks.get("agent.create.before");
    const turnAfter = harness.hooks.get("agent.turn.after");
    const readStatus = harness.handlers.get("agent-policy.status");
    const refreshStatus = harness.handlers.get("agent-policy.refresh");
    assert.ok(createBefore && turnAfter && readStatus && refreshStatus);

    // Transient 429 / model-unavailability failures must not mark Go capped.
    for (const msg of ["HTTP 429 rate-limit: retry later", "model unavailable: deepseek-v4.1-flash"]) {
      await turnAfter(
        {
          agent: {
            id: "oc-transient",
            workspaceId: null,
            parentAgentId: null,
            provider: "opencode",
            cwd: "/repo",
            title: "Explorer",
            background: false,
            metadata: { "agent-policy.model": "opencode-go/deepseek-v4.1-flash" },
          },
          turnId: "t-transient",
          outcome: { kind: "failed", error: { message: msg } },
        },
        { paseo: harness.paseo },
      );
    }

    const stillAllowed = (await createBefore(
      {
        request: {
          config: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", modeId: "plan", cwd: "/repo" },
          metadata: {},
          workspaceId: null,
        },
      },
      { paseo: harness.paseo },
    )) as { config: { provider: string } };
    assert.equal(stillAllowed.config.provider, "opencode");
    assert.equal(harness.pushed.length, 0);

    // Remote error JSON and fetch exceptions are not surfaced in status (and keep last good estimate).
    mode = "remote-error";
    const s1 = (await refreshStatus({}, { paseo: harness.paseo })) as {
      opencode?: { over: string | null; usage: { error: string | null; estimate: boolean } | null };
    };
    assert.equal(s1.opencode?.over, null);
    assert.equal(s1.opencode?.usage?.estimate, true);
    assert.doesNotMatch(s1.opencode?.usage?.error ?? "", /upstream secret trace/);

    // Fresh plugin instance without prior good reading surfaces only fixed generic error strings.
    const harness2 = createPluginHarness({
      settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
      now: () => Date.now(),
    });
    const cleanup2 = contribute(harness2.server, {
      exec,
      fetch,
      openCodeApiKey: "disposable-test-key",
      now: () => Date.now(),
      paseoHome: makeTempPaseoHome(t),
    });
    try {
      const refresh2 = harness2.handlers.get("agent-policy.refresh");
      assert.ok(refresh2);
      const r1 = (await refresh2({}, { paseo: harness2.paseo })) as {
        opencode?: { over: string | null; usage: { error: string | null } | null };
      };
      assert.equal(r1.opencode?.over, null);
      assert.equal(r1.opencode?.usage?.error, "OpenCode Go usage unavailable");
      assert.doesNotMatch(r1.opencode?.usage?.error ?? "", /upstream secret trace/);

      mode = "throw";
      const r2 = (await refresh2({}, { paseo: harness2.paseo })) as {
        opencode?: { over: string | null; usage: { error: string | null } | null };
      };
      assert.equal(r2.opencode?.over, null);
      assert.equal(r2.opencode?.usage?.error, "OpenCode Go usage request failed");
      assert.doesNotMatch(r2.opencode?.usage?.error ?? "", /internal-secret/);
    } finally {
      if (typeof cleanup2 === "function") cleanup2();
    }
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("previously capped Go window survives failed/malformed refresh until reset or fresh below-cap report", async (t) => {
  const baseMs = Date.parse("2026-12-08T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let mode: "capped" | "http-502" | "malformed-json" | "below-cap" = "capped";
  const exec: ExecFn = async () => ({
    stdout: agyJson(0.9, 0.9, "2026-12-08T17:00:00.000Z", "2026-12-14T00:00:00.000Z"),
    stderr: "",
  });
  const fetch: FetchFn = async () => {
    if (mode === "http-502") {
      return { ok: false, status: 502, text: async () => JSON.stringify({ error: { message: "bad gateway" } }) };
    }
    if (mode === "malformed-json") {
      return { ok: true, status: 200, text: async () => "{not-json" };
    }
    if (mode === "below-cap") {
      return {
        ok: true,
        status: 200,
        text: async () => goUsageJson(15, 20, 30, { rollingResetsAt: "2026-12-08T22:00:00.000Z" }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => goUsageJson(95, 20, 30, { rollingResetsAt: "2026-12-08T17:00:00.000Z" }),
    };
  };

  const harness = createPluginHarness({
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
    now: () => Date.now(),
  });

  const cleanup = contribute(harness.server, {
    exec,
    fetch,
    openCodeApiKey: "disposable-test-key",
    now: () => Date.now(),
    paseoHome: makeTempPaseoHome(t),
  });
  try {
    await flush();

    const createBefore = harness.hooks.get("agent.create.before");
    const refreshStatus = harness.handlers.get("agent-policy.refresh");
    assert.ok(createBefore && refreshStatus);

    const requestGo = () =>
      createBefore(
        {
          request: {
            config: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", modeId: "plan", cwd: "/repo" },
            metadata: {},
            workspaceId: null,
          },
        },
        { paseo: harness.paseo },
      );

    // Initial poll at 12:00 reports 5h window at 95% (reset 17:00): blocked.
    await assert.rejects(requestGo, /OpenCode Go: 5h window at 95%/);

    // Advance 25 minutes (past 2 * pollSeconds = 20m) and fail refresh with HTTP 502.
    mode = "http-502";
    t.mock.timers.tick(25 * 60_000);
    await flush();

    // Known cap must still block before 17:00 even though fetchedAt is > 2 * pollSeconds old.
    await assert.rejects(requestGo, /OpenCode Go: 5h window at 95%/);

    // Another malformed refresh at 12:40 also keeps the known cap.
    mode = "malformed-json";
    t.mock.timers.tick(15 * 60_000);
    await flush();
    await assert.rejects(requestGo, /OpenCode Go: 5h window at 95%/);

    // A fresh valid below-cap report before 17:00 clears the cap and resumes assignments.
    mode = "below-cap";
    await refreshStatus({}, { paseo: harness.paseo });
    const resumed = (await requestGo()) as { config: { provider: string; model?: string } };
    assert.equal(resumed.config.provider, "opencode");

    // Re-cap at 12:45 (reset 17:00), then fail refreshes past 17:00: cap expires at documented reset.
    mode = "capped";
    await refreshStatus({}, { paseo: harness.paseo });
    await assert.rejects(requestGo, /OpenCode Go: 5h window at 95%/);

    mode = "http-502";
    t.mock.timers.tick(4 * 3600_000 + 20 * 60_000); // 17:05
    await flush();
    const afterReset = (await requestGo()) as { config: { provider: string } };
    assert.equal(afterReset.config.provider, "opencode");
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("two overlapping Go caps survive malformed partial payloads until fresh below-cap or each window reset", async (t) => {
  const baseMs = Date.parse("2026-12-08T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let payload: string = goUsageJson(95, 92, 40, {
    rollingResetsAt: "2026-12-08T17:00:00.000Z",
    weeklyResetsAt: "2026-12-14T00:00:00.000Z",
  });
  let failHttp = false;
  const exec: ExecFn = async () => ({
    stdout: agyJson(0.9, 0.9, "2026-12-08T17:00:00.000Z", "2026-12-14T00:00:00.000Z"),
    stderr: "",
  });
  const fetch: FetchFn = async () => {
    if (failHttp) {
      return { ok: false, status: 503, text: async () => "unavailable" };
    }
    return { ok: true, status: 200, text: async () => payload };
  };

  const harness = createPluginHarness({
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
    now: () => Date.now(),
  });

  const cleanup = contribute(harness.server, {
    exec,
    fetch,
    openCodeApiKey: "disposable-test-key",
    now: () => Date.now(),
    paseoHome: makeTempPaseoHome(t),
  });
  try {
    await flush();

    const createBefore = harness.hooks.get("agent.create.before");
    const refreshStatus = harness.handlers.get("agent-policy.refresh");
    assert.ok(createBefore && refreshStatus);

    const requestGo = () =>
      createBefore(
        {
          request: {
            config: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", modeId: "plan", cwd: "/repo" },
            metadata: {},
            workspaceId: null,
          },
        },
        { paseo: harness.paseo },
      );

    // Both 5h (until 17:00) and weekly (until Dec 14) are over cap.
    await assert.rejects(requestGo, /OpenCode Go: 5h window at 95%/);

    // Malformed partial payload: rolling is valid below-cap (10%), weekly is malformed, monthly is omitted.
    payload = JSON.stringify({
      usage: {
        rolling: { status: "ok", percent: 10, resetsAt: "2026-12-08T22:00:00.000Z" },
        weekly: { status: "ok", percent: "not-a-number" },
      },
    });
    await refreshStatus({}, { paseo: harness.paseo });

    // Rolling cleared, but weekly cap MUST survive the malformed partial payload.
    await assert.rejects(requestGo, /OpenCode Go: weekly window at 92%/);

    // Advance past 5h reset (17:05) with HTTP 503 failure: weekly still blocks.
    failHttp = true;
    t.mock.timers.tick(5 * 3600_000 + 5 * 60_000);
    await flush();
    await assert.rejects(requestGo, /OpenCode Go: weekly window at 92%/);

    // Fresh valid below-cap report for all windows clears weekly cap and resumes assignments.
    failHttp = false;
    payload = goUsageJson(10, 20, 30, {
      rollingResetsAt: "2026-12-08T22:00:00.000Z",
      weeklyResetsAt: "2026-12-14T00:00:00.000Z",
    });
    await refreshStatus({}, { paseo: harness.paseo });
    const resumed = (await requestGo()) as { config: { provider: string } };
    assert.equal(resumed.config.provider, "opencode");

    // Re-cap both overlapping windows, then fail refreshes past both resets.
    payload = goUsageJson(95, 92, 40, {
      rollingResetsAt: "2026-12-08T22:00:00.000Z",
      weeklyResetsAt: "2026-12-14T00:00:00.000Z",
    });
    await refreshStatus({}, { paseo: harness.paseo });
    await assert.rejects(requestGo, /OpenCode Go: 5h window at 95%/);

    // Past 5h reset (22:05), still before weekly reset (Dec 14): weekly still blocks on failed refresh.
    failHttp = true;
    t.mock.timers.tick(5 * 3600_000); // 22:05
    await flush();
    await assert.rejects(requestGo, /OpenCode Go: weekly window at 92%/);

    // Past weekly reset (Dec 14 00:05): assignments resume even while refreshes fail.
    t.mock.timers.tick(6 * 86400_000);
    await flush();
    const afterWeeklyReset = (await requestGo()) as { config: { provider: string } };
    assert.equal(afterWeeklyReset.config.provider, "opencode");
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});

test("OpenCode Go launch selects GLM-5.3-Flash on unavailable model signals and skips both at Go cap", async (t) => {
  const baseMs = Date.parse("2026-12-08T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: baseMs });

  let goPayload = goUsageJson(20, 30, 40);
  let models: Array<{ provider: string; id: string; aliases?: string[]; isSelectable?: boolean; label: string }> = [
    { provider: "opencode", id: "opencode-go/deepseek-v4.1-flash", isSelectable: true, label: "DeepSeek V4.1 Flash" },
    { provider: "opencode", id: "opencode-go/glm-5.3-flash", isSelectable: true, label: "GLM-5.3-Flash" },
  ];

  const exec: ExecFn = async () => ({
    stdout: agyJson(0.9, 0.9, "2026-12-08T17:00:00.000Z", "2026-12-14T00:00:00.000Z"),
    stderr: "",
  });
  const fetch: FetchFn = async (url) => {
    assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
    return {
      ok: true,
      status: 200,
      text: async () => goPayload,
    };
  };

  const harness = createPluginHarness({
    settings: makeSettings({ pollSeconds: 600, switchHintPct: 100 }),
    openCodeModels: () => models,
    now: () => Date.now(),
  });
  harness.paseo.config.get = async () => ({
    config: {
      agentProfiles: [
        {
          id: "explorer",
          provider: "opencode",
          model: "opencode-go/deepseek-v4.1-flash",
          modeId: "explorer-opencode",
          thinkingOptionId: "low",
          systemPrompt: "Read-only review. Do not edit, create or delete files.",
        },
      ],
    },
  });

  const cleanup = contribute(harness.server, {
    exec,
    fetch,
    openCodeApiKey: "test-go-key",
    now: () => Date.now(),
    paseoHome: makeTempPaseoHome(t),
  });
  try {
    await flush();

    const createBefore = harness.hooks.get("agent.create.before");
    assert.ok(createBefore);

    const launchExplorer = () =>
      createBefore(
        {
          request: {
            config: {
              provider: "opencode",
              model: "opencode-go/deepseek-v4.1-flash",
              modeId: "explorer-opencode",
              thinkingOptionId: "low",
              systemPrompt: "Read-only review. Do not edit, create or delete files.",
              cwd: "/repo",
            },
            metadata: {},
            workspaceId: null,
          },
        },
        { paseo: harness.paseo },
      ) as Promise<{
        config: { provider: string; model?: string; modeId?: string };
        metadata: Record<string, unknown>;
      }>;

    // 1. Normal launch below cap with primary available keeps DeepSeek V4.1 Flash.
    const normal = await launchExplorer();
    assert.equal(normal.config.provider, "opencode");
    assert.equal(normal.config.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(normal.config.modeId, "explorer-opencode");
    assert.equal(normal.metadata["agent-policy.role"], "explorer");
    assert.equal(normal.metadata["agent-policy.readOnly"], true);
    assert.equal(normal.metadata["agent-policy.model"], "opencode-go/deepseek-v4.1-flash");

    // 2. Launch-time unavailable signal #1: primary omitted from listProviderModels -> selects GLM-5.3-Flash.
    models = [{ provider: "opencode", id: "opencode-go/glm-5.3-flash", isSelectable: true, label: "GLM-5.3-Flash" }];
    const omittedFallback = await launchExplorer();
    assert.equal(omittedFallback.config.provider, "opencode");
    assert.equal(omittedFallback.config.model, "opencode-go/glm-5.3-flash");
    assert.equal(omittedFallback.config.modeId, "explorer-opencode");
    assert.equal(omittedFallback.metadata["agent-policy.role"], "explorer");
    assert.equal(omittedFallback.metadata["agent-policy.readOnly"], true);
    assert.equal(omittedFallback.metadata["agent-policy.model"], "opencode-go/glm-5.3-flash");
    assert.ok(harness.pushed.some((n) => n.title === "OpenCode Go model replaced"));

    // 3. Launch-time unavailable signal #2: primary marked isSelectable: false -> selects GLM-5.3-Flash.
    models = [
      { provider: "opencode", id: "opencode-go/deepseek-v4.1-flash", isSelectable: false, label: "DeepSeek V4.1 Flash" },
      { provider: "opencode", id: "opencode-go/glm-5.3-flash", isSelectable: true, label: "GLM-5.3-Flash" },
    ];
    const unselectableFallback = await launchExplorer();
    assert.equal(unselectableFallback.config.model, "opencode-go/glm-5.3-flash");
    assert.equal(unselectableFallback.metadata["agent-policy.readOnly"], true);

    // 4. Both Go models unavailable -> blocks launch.
    models = [
      { provider: "opencode", id: "opencode-go/deepseek-v4.1-flash", isSelectable: false, label: "DeepSeek V4.1 Flash" },
      { provider: "opencode", id: "opencode-go/glm-5.3-flash", isSelectable: false, label: "GLM-5.3-Flash" },
    ];
    await assert.rejects(launchExplorer, /OpenCode Go:.*unavailable/);

    // 5. Go cap skips BOTH models even when primary is unavailable and backup is selectable.
    models = [
      { provider: "opencode", id: "opencode-go/deepseek-v4.1-flash", isSelectable: false, label: "DeepSeek V4.1 Flash" },
      { provider: "opencode", id: "opencode-go/glm-5.3-flash", isSelectable: true, label: "GLM-5.3-Flash" },
    ];
    goPayload = goUsageJson(95, 30, 40, { rollingResetsAt: "2026-12-08T17:00:00.000Z" });
    t.mock.timers.tick(600_000);
    await flush();
    await assert.rejects(launchExplorer, /OpenCode Go: 5h window at 95%/);
  } finally {
    if (typeof cleanup === "function") cleanup();
  }
});
