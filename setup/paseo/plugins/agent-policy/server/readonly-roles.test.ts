import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { createPluginHarness, flush, makeSettings, makeTempPaseoHome } from "./test-harness.ts";
import { guardSettings } from "../shared/settings.ts";
import type { ExecFn, Settings } from "./guard.ts";
import { READ_ONLY_META, withReadOnlyFlag } from "./readonly.ts";
import { routerPermissionDecision } from "./router-permissions.ts";

test("only plan or auto mode with the reviewer prompt sets the flag", () => {
  const prompt = "Read-only review. Do not edit files.";
  for (const modeId of ["plan", "auto", "explorer-opencode"]) {
    assert.deepEqual(withReadOnlyFlag({ a: 1 }, { systemPrompt: prompt, modeId }), { a: 1, [READ_ONLY_META]: true }, modeId);
    assert.deepEqual(withReadOnlyFlag({}, { systemPrompt: `  ${prompt}`, modeId }), { [READ_ONLY_META]: true }, modeId);
    assert.deepEqual(withReadOnlyFlag({}, { systemPrompt: "Implement. Read-only review.", modeId }), {}, modeId);
    assert.deepEqual(withReadOnlyFlag({}, { modeId }), {}, modeId);
  }
  for (const modeId of ["full-access", "bypassPermissions", "acceptEdits", "default", undefined]) {
    assert.deepEqual(withReadOnlyFlag({}, { systemPrompt: prompt, modeId }), {}, String(modeId));
  }
});

test("a flag set by the caller is dropped", () => {
  assert.deepEqual(withReadOnlyFlag({ [READ_ONLY_META]: true, a: 1 }, { modeId: "auto" }), { a: 1 });
});

test("agent.create.before sets read-only flag for auto and plan modes with marker prompt, not other modes", async (t) => {
  const nowIso = "2026-12-05T12:00:00Z";
  const nowMs = Date.parse(nowIso);
  const fiveHourReset = "2026-12-05T14:00:00Z";
  const weeklyReset = "2026-12-09T12:00:00Z";
  const settings: Settings = guardSettings.schema.parse({});
  const markerPrompt = "Read-only review. Do not edit files.";

  type CreateBeforeHook = (
    payload: {
      request: {
        config: { provider: string; model: string; modeId: string; systemPrompt: string; cwd: string };
        metadata: Record<string, unknown>;
        workspaceId: string | null;
      };
    },
    ctx: { paseo: unknown },
  ) => Promise<{ metadata: Record<string, unknown> }>;

  let createBefore: CreateBeforeHook | undefined;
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
      if (name === "agent.create.before") createBefore = fn as CreateBeforeHook;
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
    stdout: JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: fiveHourReset },
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: weeklyReset },
              ],
            },
          ],
        },
      },
    }),
    stderr: "",
  });

  const paseo = {
    config: {
      async get() {
        return { config: { agentProfiles: [] } };
      },
    },
    providers: {
      async listUsage() {
        return {
          requestId: "req-1",
          fetchedAt: nowIso,
          providers: [
            {
              providerId: "claude",
              status: "available",
              fetchedAt: nowIso,
              windows: [
                { id: "five_hour", label: "5h", usedPct: 10, durationSeconds: 5 * 3600, resetsAt: fiveHourReset },
                { id: "seven_day", label: "Weekly", usedPct: 10, durationSeconds: 7 * 86400, resetsAt: weeklyReset },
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

  const paseoHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-ro-"));
  t.after(() => fs.rmSync(paseoHome, { recursive: true, force: true }));
  const cleanup = contribute(server, { exec, now: () => nowMs, paseoHome });
  try {
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(createBefore, "agent.create.before hook was not registered");

    for (const modeId of ["auto", "plan"]) {
      const res = await createBefore(
        {
          request: {
            config: {
              provider: "antigravity",
              model: "gemini-4-hydrogen",
              modeId,
              systemPrompt: markerPrompt,
              cwd: "/repo",
            },
            metadata: {},
            workspaceId: null,
          },
        },
        { paseo },
      );
      assert.equal(res.metadata[READ_ONLY_META], true, modeId);
    }

    for (const [provider, model, modeId] of [
      ["antigravity", "gemini-4-hydrogen", "full-access"],
      ["antigravity", "gemini-4-hydrogen", "default"],
      ["claude", "claude-sonnet-5-5", "bypassPermissions"],
      ["claude", "claude-sonnet-5-5", "acceptEdits"],
    ]) {
      const res = await createBefore(
        {
          request: {
            config: {
              provider,
              model,
              modeId,
              systemPrompt: markerPrompt,
              cwd: "/repo",
            },
            metadata: {},
            workspaceId: null,
          },
        },
        { paseo },
      );
      assert.equal(res.metadata[READ_ONLY_META], undefined, modeId);
    }
  } finally {
    cleanup();
  }
});

test("routerPermissionDecision allows reads, gh issue view/edit, gh label, and Paseo MCP, and denies other writes", () => {
  const ctx = { router: true, workspaceDir: "/repo" };
  assert.equal(
    routerPermissionDecision({ kind: "tool", name: "read_file", input: { path: "README.md" } }, { router: false }),
    null,
  );

  for (const req of [
    { kind: "tool", name: "read_file", detail: { type: "read", filePath: "README.md" }, input: { path: "README.md" } },
    { kind: "tool", name: "grep_search", detail: { type: "search" }, input: { pattern: "foo" } },
    { kind: "tool", name: "mcp__paseo__create_agent", input: { title: "Explore" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "git status --short", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh issue view 86 --json title,body", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh issue edit 86 --add-label route:standard", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh label create route:fast --color 0e8a16", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh label edit route:fast --description 'Fast route'", cwd: "/repo" } },
  ]) {
    const decision = routerPermissionDecision(req, ctx);
    assert.equal(decision?.behavior, "allow", JSON.stringify(req));
  }

  for (const req of [
    { kind: "tool", name: "write_file", detail: { type: "write", filePath: "a.ts" }, input: { path: "a.ts" } },
    { kind: "tool", name: "read_file", detail: { type: "read", filePath: ".env" }, input: { path: ".env" } },
    { kind: "tool", name: "Agent", detail: { type: "sub_agent" }, input: {} },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "git push origin feat/x", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh pr create --title test", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh issue comment 86 --body 'hi'", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh issue close 86", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh issue delete 86", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh issue transfer 86 veqzo/other", cwd: "/repo" } },
    { kind: "tool", name: "Bash", detail: { type: "shell", command: "gh label delete route:fast", cwd: "/repo" } },
  ]) {
    const decision = routerPermissionDecision(req, ctx);
    assert.equal(decision?.behavior, "deny", JSON.stringify(req));
  }

  for (const name of [
    "list_profiles",
    "create_workspace",
    "create_agent",
    "list_agents",
    "get_agent_status",
    "get_agent_activity",
    "list_workspaces",
    "list_hosts",
    "list_providers",
    "list_models",
  ]) {
    assert.equal(routerPermissionDecision({ kind: "tool", name: `mcp__paseo__${name}`, input: {} }, ctx)?.behavior, "allow", name);
    assert.equal(routerPermissionDecision({ kind: "tool", name: `mcp_paseo_${name}`, input: {} }, ctx)?.behavior, "allow", `mcp_paseo_${name}`);
  }

  // archive_agent / archive_workspace require owned child/workspace ids.
  for (const [tool, input] of [
    ["archive_agent", { agentId: "child-1" }],
    ["archive_workspace", { workspaceId: "wks-child-1" }],
  ] as const) {
    const denied = routerPermissionDecision({ kind: "tool", name: `mcp__paseo__${tool}`, input }, ctx);
    assert.equal(denied?.behavior, "deny", tool);
    assert.ok(denied && denied.behavior === "deny" && denied.message.length > 0, tool);
  }

  const ownedCtx = {
    ...ctx,
    ownedAgentIds: new Set(["child-1"]),
    ownedWorkspaceIds: new Set(["wks-child-1"]),
  };
  assert.equal(
    routerPermissionDecision({ kind: "tool", name: "mcp__paseo__archive_agent", input: { agentId: "child-1" } }, ownedCtx)?.behavior,
    "allow",
  );
  assert.equal(
    routerPermissionDecision({ kind: "tool", name: "mcp_paseo_archive_agent", input: { agentId: "orch-1" } }, ownedCtx)?.behavior,
    "deny",
  );
  assert.equal(
    routerPermissionDecision({ kind: "tool", name: "mcp__paseo__archive_workspace", input: { workspaceId: "wks-child-1" } }, ownedCtx)?.behavior,
    "allow",
  );
  assert.equal(
    routerPermissionDecision({ kind: "tool", name: "mcp_paseo_archive_workspace", input: { workspaceId: "wks-other" } }, ownedCtx)?.behavior,
    "deny",
  );

  for (const name of [
    "create_terminal",
    "send_terminal_keys",
    "start_workspace_script",
    "list_workspace_scripts",
    "respond_to_permission",
    "create_schedule",
    "kill_agent",
  ]) {
    const decision = routerPermissionDecision({ kind: "tool", name: `mcp__paseo__${name}`, input: {} }, ctx);
    assert.equal(decision?.behavior, "deny", name);
    assert.ok(decision && decision.behavior === "deny" && decision.message.length > 0, name);
    assert.equal(routerPermissionDecision({ kind: "tool", name: `mcp_paseo_${name}`, input: {} }, ctx)?.behavior, "deny", `mcp_paseo_${name}`);
  }

  for (const [name, input] of [
    ["start_workspace_script", { scriptName: "check" }],
    ["start_workspace_script", { scriptName: "check", workspaceId: "wks-any" }],
    ["mcp__paseo__start_workspace_script", { scriptName: "check", workspaceId: "wks-any" }],
    ["mcp_paseo_start_workspace_script", { scriptName: "check", workspaceId: "wks-any" }],
    ["list_workspace_scripts", {}],
    ["list_workspace_scripts", { workspaceId: "wks-any" }],
    ["mcp__paseo__list_workspace_scripts", { workspaceId: "wks-any" }],
    ["mcp_paseo_list_workspace_scripts", { workspaceId: "wks-any" }],
  ] as const) {
    const decision = routerPermissionDecision({ kind: "tool", name, input }, ctx);
    assert.equal(decision?.behavior, "deny", `${name} ${JSON.stringify(input)}`);
  }

  // Any mcp__paseo__* / mcp_paseo_* tool not on the router allowlist stays denied.
  for (const name of ["mcp__paseo__future_unlisted_tool", "mcp_paseo_future_unlisted_tool"]) {
    const decision = routerPermissionDecision({ kind: "tool", name, input: {} }, ctx);
    assert.equal(decision?.behavior, "deny", name);
  }
});

test("router gh issue edit allows only label and body flags, gh label denies clone and force, and gh api keeps strict paths", () => {
  const ctx = { router: true, workspaceDir: "/repo" };
  const decide = (command: string) =>
    routerPermissionDecision(
      { kind: "tool", name: "Bash", detail: { type: "shell", command, cwd: "/repo" } },
      ctx,
    );

  for (const command of [
    "gh issue edit 5 --add-label route:fast",
    "gh issue edit 86 --add-label route:fast",
    "gh issue edit 86 --remove-label route:standard --add-label route:complex",
    "gh issue edit 86 --add-label=route:fast,route:standard",
    "gh issue edit 86 --body 'Updated routing facts'",
    "gh issue edit 86 --body '- item'",
    "gh issue edit 86 --body-file comments.md",
    "gh issue edit 86 --body-file=comments.md",
    "gh label list",
    "gh label create route:fast --color 0e8a16",
    "gh label create regression -d -fast",
    "gh label create route:complex -c ffffff",
    "gh label edit route:fast --description 'Fast route'",
    "gh label edit route:standard --description -f",
  ]) {
    assert.equal(decide(command)?.behavior, "allow", command);
  }

  for (const command of [
    "gh issue edit 86 --add-label ready-for-agent",
    "gh issue edit 86 --add-label=ready-for-human",
    "gh issue edit 86 --add-label route:fast,ready-for-agent",
    "gh issue edit 86 --remove-label ready-for-agent",
    "gh issue edit 86 --remove-label route:slow",
    "gh issue edit 86 --add-label '-triage'",
    "gh label create ready-for-agent --color 0e8a16",
    "gh label create x -d -fast",
    "gh label edit route:fast --name ready-for-agent",
    "gh label edit route:fast --name=ready-for-human",
    "gh issue edit https://github.com/other/repo/issues/1 --add-label route:fast",
    "gh issue edit 1 2 3 --add-label route:fast",
    "gh issue edit --add-label route:fast",
    "gh label list --repo other/repo",
    "gh label create route:fast --repo other/repo",
    "gh label edit route:fast -R other/repo",
    "gh issue edit 86 --title 'New title'",
    "gh issue edit 86 -b 'Updated routing facts'",
    "gh issue edit 86 --body '- item' --title 'New title'",
    "gh issue edit 86 --add-assignee alice",
    "gh issue edit 86 --remove-assignee alice",
    "gh issue edit 86 --milestone v1",
    "gh issue edit 86 --repo owner/repo",
    "gh issue edit 86 -R owner/repo",
    "gh issue edit 86 --body-file /etc/passwd",
    "gh issue edit 86 --body-file ../secrets.md",
    "gh issue edit 86 --body-file C:/secrets.md",
    "gh label clone source target",
    "gh label create route:fast --force",
    "gh label create route:fast -f",
    "gh label create route:fast -cf",
    "gh label create route:fast -fd",
    "gh label edit route:fast --force",
    "gh label edit route:fast -f",
    "gh api C:/secrets",
    "gh api env:/secrets",
  ]) {
    assert.equal(decide(command)?.behavior, "deny", command);
  }
});

test("router archive_agent and archive_workspace allow own children and deny orchestrator or unrelated targets", async (t) => {
  const paseoHome = makeTempPaseoHome(t);
  const harness = createPluginHarness({
    settings: makeSettings({ providerMode: "auto" }),
  });
  const responses: Array<{ agentId: string; requestId: string; response: { behavior: string; message?: string } }> = [];
  (harness.paseo.agents as { list?: unknown }).list = async () => ({
    requestId: "list-1",
    entries: [
      { agent: { id: "other-1", workspaceId: "wks-other", labels: { "paseo.parent-agent-id": "orch-1" } } },
    ],
    pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
  });
  (harness.paseo.agents as { ref: (agentId: string) => unknown }).ref = (agentId: string) => ({
    refresh: async () =>
      agentId === "router-1"
        ? { agent: { metadata: { "agent-policy.role": "router" } } }
        : agentId === "orch-1"
          ? { agent: { metadata: { "agent-policy.role": "orchestrator" } } }
          : null,
    timeline: { refetch: async () => ({ entries: [] }) },
    respondToPermission: async ({ requestId, response }: { requestId: string; response: { behavior: string; message?: string } }) => {
      responses.push({ agentId, requestId, response });
    },
  });

  const cleanup = contribute(harness.server, { paseoHome });
  t.after(() => cleanup?.());
  await flush();

  const openBefore = harness.hooks.get("agent.open.before");
  const permBefore = harness.hooks.get("agent.permission.before");
  assert.ok(openBefore && permBefore);

  // Router starts child-1 in wks-child-1; orch-1 starts other-1 in wks-other.
  await openBefore(
    {
      request: {
        agentId: "child-1",
        workspaceId: "wks-child-1",
        provider: "opencode",
        cwd: "/repo",
        reason: "create",
        purpose: "interactive",
        title: null,
        background: false,
        labels: { "paseo.parent-agent-id": "router-1" },
        metadata: { "agent-policy.role": "explorer", [READ_ONLY_META]: true },
        tools: [],
        env: {},
        mcpServers: {},
      },
    },
    { paseo: harness.paseo },
  );
  await openBefore(
    {
      request: {
        agentId: "other-1",
        workspaceId: "wks-other",
        provider: "opencode",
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
    { paseo: harness.paseo },
  );
  // Router launches child-2 into the foreign workspace wks-other: must NOT make wks-other archivable.
  await openBefore(
    {
      request: {
        agentId: "child-2",
        workspaceId: "wks-other",
        provider: "opencode",
        cwd: "/repo",
        reason: "create",
        purpose: "interactive",
        title: null,
        background: false,
        labels: { "paseo.parent-agent-id": "router-1" },
        metadata: { "agent-policy.role": "explorer", [READ_ONLY_META]: true },
        tools: [],
        env: {},
        mcpServers: {},
      },
    },
    { paseo: harness.paseo },
  );

  const routerAgent = {
    id: "router-1",
    provider: "antigravity",
    cwd: "/repo",
    workspaceId: "wks-router",
    parentAgentId: null,
    metadata: { "agent-policy.role": "router" },
  };

  const cases = [
    { id: "r1", name: "mcp__paseo__archive_agent", input: { agentId: "child-1" }, expected: "allow" },
    { id: "r2", name: "mcp__paseo__archive_workspace", input: { workspaceId: "wks-child-1" }, expected: "allow" },
    { id: "r3", name: "mcp__paseo__archive_agent", input: { agentId: "orch-1" }, expected: "deny" },
    { id: "r4", name: "mcp__paseo__archive_agent", input: { agentId: "other-1" }, expected: "deny" },
    { id: "r5", name: "mcp__paseo__archive_workspace", input: { workspaceId: "wks-other" }, expected: "deny" },
  ];

  for (const c of cases) {
    await permBefore(
      {
        agent: routerAgent,
        request: { id: c.id, kind: "tool", name: c.name, input: c.input },
      },
      { paseo: harness.paseo },
    );
  }

  assert.equal(responses.length, cases.length);
  for (let i = 0; i < cases.length; i++) {
    assert.equal(responses[i]!.response.behavior, cases[i]!.expected, cases[i]!.id);
    if (cases[i]!.expected === "deny") {
      assert.ok((responses[i]!.response.message ?? "").length > 0, `${cases[i]!.id} hint`);
    }
  }
});
