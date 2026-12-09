import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import contribute from "../index.server.ts";
import { createEventLog } from "./event-log.ts";
import type { ProfileLike } from "./roles.ts";
import { agyJson, createPluginHarness, flush, makeSettings, makeTempPaseoHome } from "./test-harness.ts";

const PROFILES: ProfileLike[] = [
  {
    id: "implementer-fast",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    modeId: "implementer-fast",
    thinkingOptionId: "low",
    systemPrompt: "You are a worker. Implement the ticket in the brief. Start no other agents.",
  },
  {
    id: "implementer-standard",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    modeId: "implementer-fast",
    thinkingOptionId: "high",
    systemPrompt: "You are a worker. Implement the ticket in the brief. Start no other agents.",
  },
  {
    id: "implementer",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    modeId: "full-access",
    thinkingOptionId: "medium",
    systemPrompt: "You are a worker. Implement the ticket in the brief. Start no other agents.",
  },
  {
    id: "implementer-hard",
    provider: "antigravity",
    model: "gemini-4-neon",
    modeId: "full-access",
    thinkingOptionId: "medium",
    systemPrompt: "You are a worker. Implement the ticket in the brief. Start no other agents.",
  },
  {
    id: "explorer",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    modeId: "explorer-opencode",
    thinkingOptionId: "low",
    systemPrompt: "Read-only review. Do not edit files.",
  },
  {
    id: "reviewer",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    modeId: "full-access",
    thinkingOptionId: "medium",
    systemPrompt: "Read-only review. Review the diff.",
  },
];

function configFor(profileId: string) {
  const profile = PROFILES.find((p) => p.id === profileId);
  assert.ok(profile, `missing test profile ${profileId}`);
  return {
    provider: profile.provider,
    model: profile.model ?? undefined,
    modeId: profile.modeId ?? undefined,
    thinkingOptionId: profile.thinkingOptionId ?? undefined,
    systemPrompt: typeof profile.systemPrompt === "string" ? profile.systemPrompt : undefined,
    cwd: "/repo",
  };
}

function readCreateEvents(paseoHome: string, ym = "2026-12"): Array<Record<string, unknown>> {
  const filePath = path.join(paseoHome, "plugin-settings", "agent-policy", `events-${ym}.jsonl`);
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((ev) => ev.type === "create_agent");
}

function setupHarness(
  t: TestContext,
  options?: { monthlyPct?: number; opencodePaceMarginPct?: number; nowIso?: string },
) {
  const paseoHome = makeTempPaseoHome(t);
  const nowMs = Date.parse(options?.nowIso ?? "2026-12-16T12:00:00.000Z");
  const harness = createPluginHarness({
    settings: makeSettings({
      providerMode: "auto",
      switchHintPct: 100,
      ...(options?.opencodePaceMarginPct !== undefined
        ? { opencodePaceMarginPct: options.opencodePaceMarginPct }
        : {}),
    }),
    openCodeModels: () => [
      { provider: "opencode", id: "opencode-go/deepseek-v4.1-flash", isSelectable: true, label: "DeepSeek" },
    ],
    now: () => nowMs,
  });
  harness.paseo.config.get = async () => ({ config: { agentProfiles: PROFILES } });

  const exec = async () => ({
    stdout: agyJson(0.9, 0.9, "2026-12-16T15:00:00Z", "2026-12-22T12:00:00Z"),
    stderr: "",
  });

  const fetch =
    options?.monthlyPct !== undefined
      ? async () =>
          new Response(
            JSON.stringify({
              usage: {
                rolling: { status: "ok", percent: 10, resetsAt: "2026-12-16T17:00:00.000Z" },
                weekly: { status: "ok", percent: 20, resetsAt: "2026-12-21T00:00:00.000Z" },
                monthly: { status: "ok", percent: options.monthlyPct, resetsAt: "2027-01-01T00:00:00.000Z" },
              },
            }),
            { status: 200 },
          )
      : undefined;

  const eventLog = createEventLog({
    dir: path.join(paseoHome, "plugin-settings", "agent-policy"),
    now: () => nowMs,
  });

  const cleanup = contribute(harness.server, {
    exec,
    ...(fetch ? { fetch, openCodeApiKey: "test-key" } : {}),
    now: () => nowMs,
    paseoHome,
    eventLog,
  });
  t.after(() => cleanup?.());

  let seq = 0;
  const launchConfig = async (
    config: ReturnType<typeof configFor>,
    labels: Record<string, string> = {},
    openReason: "create" | "resume" | "refresh" | "import" = "create",
  ) => {
    await flush();
    const createBefore = harness.hooks.get("agent.create.before");
    const openBefore = harness.hooks.get("agent.open.before");
    assert.ok(createBefore, "agent.create.before hook must be registered");
    assert.ok(openBefore, "agent.open.before hook must be registered");

    const created = (await createBefore(
      {
        request: {
          config,
          metadata: {},
          workspaceId: null,
        },
      },
      { paseo: harness.paseo },
    )) as { config: { provider: string }; metadata: Record<string, unknown> };

    const agentId = `agent-${++seq}`;
    try {
      await openBefore(
        {
          request: {
            agentId,
            workspaceId: null,
            provider: created.config.provider,
            cwd: "/repo",
            reason: openReason,
            purpose: "interactive",
            title: null,
            background: false,
            labels,
            metadata: created.metadata,
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: harness.paseo },
      );
    } finally {
      await eventLog.flush();
    }

    return { agentId, created };
  };

  return {
    paseoHome,
    harness,
    launchConfig,
    launch(
      profileId: string,
      labels: Record<string, string> = {},
      openReason: "create" | "resume" | "refresh" | "import" = "create",
    ) {
      return launchConfig(configFor(profileId), labels, openReason);
    },
  };
}

test("rejects an implementer launch without routing.label in agent.open.before and logs blocked event", async (t) => {
  const { paseoHome, launch } = setupHarness(t);

  await assert.rejects(
    () => launch("implementer-fast", { "routing.ticket": "83" }),
    /routing\.label/,
  );

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 1);
  assert.equal(guardEvents[0]!.decision, "blocked");
  assert.equal(guardEvents[0]!.role, "implementer");
  assert.equal(guardEvents[0]!.profile, "implementer-fast");
  assert.match(String(guardEvents[0]!.reason ?? ""), /routing\.label/);
});

test("rejects profile/label mismatches with a hint naming the expected profile", async (t) => {
  const { paseoHome, launch } = setupHarness(t);

  await assert.rejects(
    () => launch("implementer", { "routing.ticket": "83", "routing.label": "route:fast" }),
    /implementer-fast/,
  );
  await assert.rejects(
    () => launch("implementer-fast", { "routing.ticket": "83", "routing.label": "route:standard" }),
    /implementer-standard/,
  );
  await assert.rejects(
    () => launch("implementer-standard", { "routing.ticket": "83", "routing.label": "route:complex" }),
    /expected profile "implementer"/,
  );
  await assert.rejects(
    () => launch("implementer-fast", { "routing.ticket": "83", "routing.label": "route:unknown" }),
    /route:fast.*route:standard.*route:complex/,
  );

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 4);
  for (const event of guardEvents) {
    assert.equal(event.decision, "blocked");
  }
});

test("accepts matching label/profile pairs and logs allow decision", async (t) => {
  const { paseoHome, launch } = setupHarness(t);

  for (const [label, profileId] of [
    ["route:fast", "implementer-fast"],
    ["route:standard", "implementer-standard"],
    ["route:complex", "implementer"],
  ] as const) {
    const { created } = await launch(profileId, { "routing.ticket": "83", "routing.label": label });
    assert.equal(created.metadata["agent-policy.role"], "implementer");
    assert.equal(created.metadata["agent-policy.profile"], profileId);
  }

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 3);
  assert.deepEqual(
    guardEvents.map((e) => [e.decision, e.profile]),
    [
      ["allow", "implementer-fast"],
      ["allow", "implementer-standard"],
      ["allow", "implementer"],
    ],
  );
});

test("accepts escalation fast -> standard with routing.reason=escalated", async (t) => {
  const { paseoHome, launch } = setupHarness(t);
  await launch("implementer-standard", {
    "routing.ticket": "83",
    "routing.label": "route:fast",
    "routing.reason": "escalated",
  });

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 1);
  assert.equal(guardEvents[0]!.decision, "allow");
  assert.equal(guardEvents[0]!.reason, "escalated");
});

test("accepts escalation standard -> implementer with routing.reason=escalated", async (t) => {
  const { paseoHome, launch } = setupHarness(t);
  await launch("implementer", {
    "routing.ticket": "83",
    "routing.label": "route:standard",
    "routing.reason": "escalated",
  });

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 1);
  assert.equal(guardEvents[0]!.decision, "allow");
  assert.equal(guardEvents[0]!.reason, "escalated");
});

test("accepts escalation fast -> implementer after both tiers with routing.reason=escalated", async (t) => {
  const { paseoHome, launch } = setupHarness(t);
  await launch("implementer", {
    "routing.ticket": "83",
    "routing.label": "route:fast",
    "routing.reason": "escalated",
  });

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 1);
  assert.equal(guardEvents[0]!.decision, "allow");
  assert.equal(guardEvents[0]!.reason, "escalated");
});

test("rejects downward escalation even with routing.reason=escalated", async (t) => {
  const { launch } = setupHarness(t);
  await assert.rejects(
    () =>
      launch("implementer-standard", {
        "routing.ticket": "83",
        "routing.label": "route:complex",
        "routing.reason": "escalated",
      }),
    /expected profile "implementer"/,
  );
});

test("accepts budget-downgrade from route:standard to implementer and rejects it for route:fast", async (t) => {
  const { paseoHome, launch } = setupHarness(t);

  await launch("implementer", {
    "routing.ticket": "83",
    "routing.label": "route:standard",
    "routing.reason": "budget-downgrade",
  });

  await assert.rejects(
    () =>
      launch("implementer", {
        "routing.ticket": "83",
        "routing.label": "route:fast",
        "routing.reason": "budget-downgrade",
      }),
    /expected profile "implementer-fast"/,
  );

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 2);
  assert.equal(guardEvents[0]!.decision, "allow");
  assert.equal(guardEvents[0]!.reason, "budget-downgrade");
  assert.equal(guardEvents[1]!.decision, "blocked");
});

test("accepts usage-handoff for implementer and logs reason=usage-handoff", async (t) => {
  const { paseoHome, launch } = setupHarness(t);

  await launch("implementer", {
    "routing.ticket": "83",
    "routing.label": "route:fast",
    "routing.reason": "usage-handoff",
  });

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 1);
  assert.equal(guardEvents[0]!.decision, "allow");
  assert.equal(guardEvents[0]!.reason, "usage-handoff");
});

test("accepts implementer-hard only with routing.reason=blocker", async (t) => {
  const { paseoHome, launch } = setupHarness(t);

  await assert.rejects(
    () =>
      launch("implementer-hard", {
        "routing.ticket": "83",
        "routing.label": "route:complex",
      }),
    /blocker/,
  );

  await assert.rejects(
    () =>
      launch("implementer-hard", {
        "routing.ticket": "83",
        "routing.label": "route:complex",
        "routing.reason": "escalated",
      }),
    /blocker/,
  );

  await launch("implementer-hard", {
    "routing.ticket": "83",
    "routing.label": "route:complex",
    "routing.reason": "blocker",
  });

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 3);
  assert.equal(guardEvents[0]!.decision, "blocked");
  assert.equal(guardEvents[1]!.decision, "blocked");
  assert.equal(guardEvents[2]!.decision, "allow");
  assert.equal(guardEvents[2]!.reason, "blocker");
});

test("does not affect non-implementer launches (explorer, reviewer) or non-create opens", async (t) => {
  const { paseoHome, launch } = setupHarness(t);

  const explorer = await launch("explorer", {});
  assert.equal(explorer.created.metadata["agent-policy.role"], "explorer");

  const reviewer = await launch("reviewer", {});
  assert.equal(reviewer.created.metadata["agent-policy.role"], "reviewer");

  await launch("implementer-fast", {}, "resume");

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 0);
});

test("downgrades route:standard when OpenCode monthly usage exceeds elapsed month + margin and logs budget-downgrade", async (t) => {
  // 2026-12-16T12:00Z is 50% through December; default margin is 10 -> 61% is over pace.
  const { paseoHome, launch } = setupHarness(t, { monthlyPct: 61 });

  await assert.rejects(
    () =>
      launch("implementer-standard", {
        "routing.ticket": "84",
        "routing.label": "route:standard",
      }),
    /budget-downgrade/,
  );

  await launch("implementer", {
    "routing.ticket": "84",
    "routing.label": "route:standard",
    "routing.reason": "budget-downgrade",
  });

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 2);
  assert.equal(guardEvents[0]!.decision, "blocked");
  assert.equal(guardEvents[0]!.profile, "implementer-standard");
  assert.equal(guardEvents[1]!.decision, "allow");
  assert.equal(guardEvents[1]!.profile, "implementer");
  assert.equal(guardEvents[1]!.reason, "budget-downgrade");
});

test("allows route:standard when OpenCode monthly usage is at or below elapsed month + margin", async (t) => {
  // 50% elapsed + 10% default margin = 60% -> at boundary, no downgrade.
  const atBoundary = setupHarness(t, { monthlyPct: 60 });
  await atBoundary.launch("implementer-standard", {
    "routing.ticket": "84",
    "routing.label": "route:standard",
  });

  // Custom margin 20 -> 50% + 20% = 70%, so 65% is allowed.
  const customMargin = setupHarness(t, { monthlyPct: 65, opencodePaceMarginPct: 20 });
  await customMargin.launch("implementer-standard", {
    "routing.ticket": "84",
    "routing.label": "route:standard",
  });
});

test("never downgrades route:fast or explorer launches even when monthly usage is over pace", async (t) => {
  const { launch } = setupHarness(t, { monthlyPct: 85 });

  await launch("implementer-fast", {
    "routing.ticket": "84",
    "routing.label": "route:fast",
  });

  await launch("explorer", {});
});

test("fails closed for non-read-only unknown-role child agents and allows top-level or read-only unknown agents", async (t) => {
  const { paseoHome, harness, launchConfig } = setupHarness(t);
  (harness.paseo.agents as { ref: () => unknown }).ref = () => ({
    refresh: async () => ({ agent: { metadata: { "agent-policy.role": "orchestrator" } } }),
    timeline: { refetch: async () => ({ entries: [] }) },
  });

  const modifiedPromptConfig = {
    ...configFor("implementer"),
    systemPrompt: "Custom prompt that matches no profile.",
  };

  // Child launch without routing.label -> blocked as implementer.
  await assert.rejects(
    () => launchConfig(modifiedPromptConfig, { "paseo.parent-agent-id": "orch-1" }),
    /routing\.label/,
  );

  // Child launch with routing.label -> blocked because unmatched profile is unknown.
  await assert.rejects(
    () =>
      launchConfig(modifiedPromptConfig, {
        "paseo.parent-agent-id": "orch-1",
        "routing.label": "route:complex",
      }),
    /unknown.*route:complex/,
  );

  // Top-level user launch (no paseo.parent-agent-id) -> allowed.
  const topLevel = await launchConfig(modifiedPromptConfig, {});
  assert.equal(topLevel.created.metadata["agent-policy.role"], "unknown");

  // Read-only child launch with unknown role -> allowed.
  const readOnlyChild = await launchConfig(
    {
      ...configFor("reviewer"),
      modeId: "auto",
      systemPrompt: "Read-only review. Custom read-only prompt.",
    },
    { "paseo.parent-agent-id": "orch-1" },
  );
  assert.equal(readOnlyChild.created.metadata["agent-policy.role"], "unknown");
  assert.equal(readOnlyChild.created.metadata["agent-policy.readOnly"], true);

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 2);
  assert.equal(guardEvents[0]!.decision, "blocked");
  assert.equal(guardEvents[1]!.decision, "blocked");
});

test("accepts routing.label=none only for implementer with routing.reason=no-label and logs no-label", async (t) => {
  const { paseoHome, launch } = setupHarness(t);

  await launch("implementer", {
    "routing.ticket": "85",
    "routing.label": "none",
    "routing.reason": "no-label",
  });

  for (const profile of ["implementer-fast", "implementer-standard", "implementer-hard"] as const) {
    await assert.rejects(
      () =>
        launch(profile, {
          "routing.ticket": "85",
          "routing.label": "none",
          "routing.reason": "no-label",
        }),
      /none|no-label|implementer/,
    );
  }

  await assert.rejects(
    () =>
      launch("implementer", {
        "routing.ticket": "85",
        "routing.label": "none",
      }),
    /none|no-label/,
  );

  const guardEvents = readCreateEvents(paseoHome).filter((e) => e.agentId !== undefined);
  assert.equal(guardEvents.length, 5);
  assert.equal(guardEvents[0]!.decision, "allow");
  assert.equal(guardEvents[0]!.reason, "no-label");
  for (let i = 1; i < 5; i++) {
    assert.equal(guardEvents[i]!.decision, "blocked");
  }
});

test("logs warning and continues without pacing when loading settings fails in agent.open.before", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const harness = createPluginHarness({
    settingsInvalid: true,
    now: () => Date.parse("2026-12-16T12:00:00.000Z"),
  });
  const cleanup = contribute(harness.server, { paseoHome });
  t.after(() => cleanup?.());
  await flush();

  const openBefore = harness.hooks.get("agent.open.before");
  assert.ok(openBefore);

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.warn = origWarn;
  });

  await openBefore(
    {
      request: {
        agentId: "agent-pace-err",
        workspaceId: null,
        provider: "opencode",
        cwd: "/repo",
        reason: "create",
        purpose: "interactive",
        title: null,
        background: false,
        labels: { "routing.ticket": "84", "routing.label": "route:standard" },
        metadata: {
          "agent-policy.role": "implementer",
          "agent-policy.profile": "implementer-standard",
        },
        tools: [],
        env: {},
        mcpServers: {},
      },
    },
    { paseo: harness.paseo },
  );

  assert.ok(
    warnings.some((w) => w.includes("[agent-policy]") && w.includes("pacing")),
    `expected console.warn about pacing settings failure, got: ${JSON.stringify(warnings)}`,
  );
});
