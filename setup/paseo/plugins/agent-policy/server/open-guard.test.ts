import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { EventLog, LogEventInput } from "./event-log.ts";
import type { Guard, Settings } from "./guard.ts";
import { HANDOFF_META, type HandoffManager } from "./handoff.ts";
import { createOpenGuard, type AgentOpenRequest, type OpenGuardDeps } from "./open-guard.ts";
import type { Usage } from "./policy.ts";
import { ROLE_META } from "./roles.ts";

function validOpenCodeUsage(): Usage {
  return {
    fiveHourPct: 10,
    weeklyPct: 20,
    monthlyPct: 25,
    resetsAt: null,
    fiveHourResetsAt: null,
    weeklyResetsAt: null,
    monthlyResetsAt: "2027-01-01T00:00:00.000Z",
    fetchedAt: "2026-12-16T12:00:00.000Z",
    estimate: false,
    limitUntil: null,
    error: null,
  };
}

function buildGuard(options: {
  profiles: Array<{ id: string; provider: string }>;
  pendingFrom?: string;
  events: LogEventInput[];
  opencodeGo?: Usage | undefined;
  hasOpencodeGo?: boolean;
  agentsList?: () => Promise<{
    entries: Array<{ agent: { id: string; workspaceId?: string; labels?: Record<string, string> } }>;
    pageInfo?: { hasMore: boolean; nextCursor: string | null; prevCursor: string | null };
  }>;
}) {
  const handoff = {
    isPendingFrom: (agentId: string) => agentId === options.pendingFrom,
  } as unknown as HandoffManager;
  const eventLog = {
    write: (event: LogEventInput) => options.events.push(event),
    currentFilePath: () => "",
    flush: async () => {},
  } as unknown as EventLog;
  const paseo = {
    config: {
      get: async () => ({ config: { agentProfiles: options.profiles } }),
    },
    ...(options.agentsList ? { agents: { list: options.agentsList } } : {}),
  } as unknown as PluginHookContext["paseo"];
  const opencodeGo = options.hasOpencodeGo === false ? undefined : (options.opencodeGo ?? validOpenCodeUsage());
  const deps: OpenGuardDeps = {
    guard: { opencodeGo } as Guard,
    handoff,
    eventLog,
    agentLabels: new Map(),
    optedInAgents: new Map(),
    profileMetaKey: "agent-policy.profile",
    clock: () => Date.parse("2026-12-16T12:00:00.000Z"),
    getCurrentSettings: () => ({ opencodePaceMarginPct: 10 }) as Settings,
    loadSettings: async () => ({ opencodePaceMarginPct: 10 }) as Settings,
    notify: () => {},
  };
  return { guard: createOpenGuard(deps), paseo };
}

function openRequest(
  metadata: Record<string, unknown>,
  labels: Record<string, string> = { "routing.label": "route:complex" },
): AgentOpenRequest {
  return {
    agentId: "new-agent",
    workspaceId: null,
    provider: "antigravity",
    reason: "create",
    labels,
    metadata,
  };
}

test("a copied handoff fromAgentId without a daemon handoff profile does not exempt implementer-hard", async () => {
  const events: LogEventInput[] = [];
  const { guard, paseo } = buildGuard({
    profiles: [{ id: "implementer-hard", provider: "antigravity" }],
    pendingFrom: "source-agent",
    events,
  });

  await assert.rejects(
    () =>
      guard.handleOpenBefore(
        openRequest({
          [ROLE_META]: "implementer",
          "agent-policy.profile": "implementer-hard",
          [HANDOFF_META.fromAgentId]: "source-agent",
        }),
        paseo,
      ),
    /implementer-hard.*blocker/,
  );

  assert.equal(events.length, 1);
  assert.equal(events[0]!.decision, "blocked");
  assert.equal(events[0]!.profile, "implementer-hard");
});

test("a pending handoff whose profile exists on the daemon keeps the routing exemption", async () => {
  const events: LogEventInput[] = [];
  const { guard, paseo } = buildGuard({
    profiles: [
      { id: "implementer-hard", provider: "antigravity" },
      { id: "implementer", provider: "antigravity" },
    ],
    pendingFrom: "source-agent",
    events,
  });

  await guard.handleOpenBefore(
    openRequest({
      [ROLE_META]: "implementer",
      "agent-policy.profile": "implementer-hard",
      [HANDOFF_META.fromAgentId]: "source-agent",
      [HANDOFF_META.profile]: "implementer",
    }),
    paseo,
  );

  assert.equal(events.length, 1);
  assert.equal(events[0]!.decision, "allow");
  assert.equal(events[0]!.reason, "usage-handoff");
});

test("logs pacingSkipped usage event when opencodeGo usage is missing, errored, or stale without blocking", async () => {
  const cases: Array<{ name: string; opencodeGo?: Usage; hasOpencodeGo?: boolean; reasonMatch: RegExp }> = [
    { name: "missing", hasOpencodeGo: false, reasonMatch: /missing usage/ },
    { name: "errored", opencodeGo: { ...validOpenCodeUsage(), error: "timeout" }, reasonMatch: /usage error: timeout/ },
    {
      name: "stale",
      opencodeGo: { ...validOpenCodeUsage(), monthlyResetsAt: "2026-12-01T00:00:00.000Z" },
      reasonMatch: /stale reset time/,
    },
  ];

  for (const entry of cases) {
    const events: LogEventInput[] = [];
    const { guard, paseo } = buildGuard({
      profiles: [{ id: "implementer-standard", provider: "opencode" }],
      events,
      opencodeGo: entry.opencodeGo,
      hasOpencodeGo: entry.hasOpencodeGo,
    });

    await guard.handleOpenBefore(
      openRequest(
        {
          [ROLE_META]: "implementer",
          "agent-policy.profile": "implementer-standard",
        },
        { "routing.label": "route:standard" },
      ),
      paseo,
    );

    const usageEvents = events.filter((e) => e.type === "usage");
    const createEvents = events.filter((e) => e.type === "create_agent");
    assert.equal(usageEvents.length, 1, entry.name);
    assert.equal(usageEvents[0]!.pacingSkipped, true, entry.name);
    assert.match(String(usageEvents[0]!.reason), entry.reasonMatch, entry.name);
    assert.equal(createEvents.length, 1, entry.name);
    assert.equal(createEvents[0]!.decision, "allow", entry.name);
  }
});

test("routerChildWorkspaces tracks own workspace and excludes foreign or uncheckable workspaces", async () => {
  const foreignRequest = (agentId: string, workspaceId: string): AgentOpenRequest => ({
    agentId,
    workspaceId,
    provider: "opencode",
    reason: "create",
    labels: { "paseo.parent-agent-id": "router-1" },
    metadata: { [ROLE_META]: "explorer", "agent-policy.readOnly": true },
  });

  // 1. Own workspace (only router's child) -> tracked.
  const own = buildGuard({
    profiles: [],
    events: [],
    agentsList: async () => ({
      entries: [{ agent: { id: "child-own", workspaceId: "wks-own", labels: { "paseo.parent-agent-id": "router-1" } } }],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    }),
  });
  await own.guard.handleOpenBefore(foreignRequest("child-own", "wks-own"), own.paseo);
  assert.equal(own.guard.routerChildWorkspaces.get("router-1")?.has("wks-own"), true);

  // 2. Foreign workspace (holds a non-router-child agent) -> NOT tracked.
  const foreign = buildGuard({
    profiles: [],
    events: [],
    agentsList: async () => ({
      entries: [
        { agent: { id: "stranger-1", workspaceId: "wks-foreign", labels: { "paseo.parent-agent-id": "orch-1" } } },
        { agent: { id: "child-foreign", workspaceId: "wks-foreign", labels: { "paseo.parent-agent-id": "router-1" } } },
      ],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    }),
  });
  await foreign.guard.handleOpenBefore(foreignRequest("child-foreign", "wks-foreign"), foreign.paseo);
  assert.equal(foreign.guard.routerChildWorkspaces.get("router-1")?.has("wks-foreign") ?? false, false);

  // 3. Uncheckable (agents.list throws or missing) -> fail closed, NOT tracked.
  const failing = buildGuard({
    profiles: [],
    events: [],
    agentsList: async () => {
      throw new Error("daemon unavailable");
    },
  });
  await failing.guard.handleOpenBefore(foreignRequest("child-err", "wks-err"), failing.paseo);
  assert.equal(failing.guard.routerChildWorkspaces.get("router-1")?.has("wks-err") ?? false, false);

  // 4. Truncated pagination (hasMore: true without nextCursor) -> fail closed, NOT tracked.
  const truncated = buildGuard({
    profiles: [],
    events: [],
    agentsList: async () => ({
      entries: [{ agent: { id: "child-trunc", workspaceId: "wks-trunc", labels: { "paseo.parent-agent-id": "router-1" } } }],
      pageInfo: { hasMore: true, nextCursor: null, prevCursor: null },
    }),
  });
  await truncated.guard.handleOpenBefore(foreignRequest("child-trunc", "wks-trunc"), truncated.paseo);
  assert.equal(truncated.guard.routerChildWorkspaces.get("router-1")?.has("wks-trunc") ?? false, false);
});

test("concurrent opens by two routers in the same workspace do not leave both owning it", async () => {
  let listCalls = 0;
  let releaseBoth!: () => void;
  const bothInFlight = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });

  const { guard, paseo } = buildGuard({
    profiles: [],
    events: [],
    agentsList: async () => {
      listCalls += 1;
      const callIndex = listCalls;
      if (callIndex === 2) releaseBoth();
      await bothInFlight;
      // Each list result misses the other concurrent new agent.
      const agentId = callIndex === 1 ? "child-1" : "child-2";
      const parentId = callIndex === 1 ? "router-1" : "router-2";
      return {
        entries: [{ agent: { id: agentId, workspaceId: "wks-shared", labels: { "paseo.parent-agent-id": parentId } } }],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      };
    },
  });

  const openFor = (agentId: string, parentId: string): AgentOpenRequest => ({
    agentId,
    workspaceId: "wks-shared",
    provider: "opencode",
    reason: "create",
    labels: { "paseo.parent-agent-id": parentId },
    metadata: { [ROLE_META]: "explorer", "agent-policy.readOnly": true },
  });

  await Promise.all([
    guard.handleOpenBefore(openFor("child-1", "router-1"), paseo),
    guard.handleOpenBefore(openFor("child-2", "router-2"), paseo),
  ]);

  const router1Owns = guard.routerChildWorkspaces.get("router-1")?.has("wks-shared") ?? false;
  const router2Owns = guard.routerChildWorkspaces.get("router-2")?.has("wks-shared") ?? false;
  assert.equal(router1Owns, false);
  assert.equal(router2Owns, false);
});
