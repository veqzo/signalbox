import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import type { HandoffPaseoPort } from "./handoff.ts";
import { READ_ONLY_META } from "./readonly.ts";
import { agyJson, createPluginHarness, flush, makeSettings, makeTempPaseoHome } from "./test-harness.ts";

const LABEL = "agent-policy.forwardResult";
const DELEGATION_META = "agent-policy.delegationId";
const REVIEW_PROMPT = "Read-only review. Inspect the diff.";
const TIMELINE_OPTIONS = { direction: "tail", limit: 1, wholeTurns: true };
const PERMISSION_DELAY_MS = 100;
const RETRY_DELAY_MS = 500;
const COMPLETED = { kind: "completed" } satisfies PluginTurnOutcome;
const LIMIT = { kind: "failed", error: { message: "RESOURCE_EXHAUSTED" } } satisfies PluginTurnOutcome;

type CreateOptions = Parameters<ReturnType<HandoffPaseoPort["workspaces"]["ref"]>["agents"]["create"]>[0];
type Metadata = PluginHookAgent["metadata"];
type SendOptions = { messageId?: string; sourceAgentId: string; activeTurnBehavior: string };

function setup(t: TestContext, options: {
  handoff?: boolean; rejectSettings?: boolean; rejectCreate?: boolean; defaultPermissionDelay?: boolean;
} = {}) {
  const settings = makeSettings();
  const h = createPluginHarness({
    settings: { ...settings, handoff: { ...settings.handoff, enabled: options.handoff ?? false } },
    settingsInvalid: options.rejectSettings,
  });
  const agents = new Map<string, PluginHookAgent>();
  const modes = new Map<string, string>();
  const labels = new Map<string, Record<string, string>>();
  const messages: unknown[] = [];
  const sendAttempts: unknown[] = [];
  const sendFailures: Error[] = [];
  const receipts = new Map<string, unknown>();
  let loseNextSendAck = false;
  const responses: Array<{ requestId: string; response: { behavior: string } }> = [];
  const pending = new Set<string>();
  const rejectPermission = new Set<string>();
  const permissionRefreshes: string[] = [];
  let rejectNextRefresh = false;
  let nextRefreshPause: Promise<void> | undefined;
  const timelines = new Map<string, Array<{ turnId: string; item: { type: string; text: string } }>>();
  const initialPrompts = new Map<string, string>();
  const refetches: unknown[] = [];
  const creations: CreateOptions[] = [];
  const profiles = [
    { id: "implementer-claude", name: "Implementer", provider: "claude", modeId: "acceptEdits", model: "sonnet" },
    { id: "reviewer-claude", name: "Reviewer", provider: "claude", modeId: "auto", model: "sonnet", systemPrompt: REVIEW_PROMPT },
  ];
  const paseo = {
    ...h.paseo,
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    agents: {
      ref: (id: string) => ({
        async refresh() {
          const agent = agents.get(id);
          if (agent) permissionRefreshes.push(id);
          if (rejectNextRefresh) {
            rejectNextRefresh = false;
            throw new Error("Agent refresh timed out");
          }
          const snapshot = agent ? {
            agent: {
              ...agent, labels: labels.get(id), currentModeId: modes.get(id),
              pendingPermissions: [...pending].map((id) => ({ id })),
            },
          } : null;
          const pause = nextRefreshPause;
          nextRefreshPause = undefined;
          await pause;
          return snapshot;
        },
        async respondToPermission(response: (typeof responses)[number]) {
          responses.push(response);
          if (rejectPermission.has(response.requestId)) throw new Error("Permission response failed");
          // The SDK resolves as soon as the response has been sent to the daemon.
        },
        async send(text: string, sendOptions: SendOptions) {
          const message = { to: id, text, options: sendOptions };
          sendAttempts.push(message);
          const failure = sendFailures.shift();
          if (failure) throw failure;
          if (sendOptions.messageId) {
            const key = JSON.stringify([id, sendOptions.messageId]);
            const receipt = receipts.get(key);
            if (receipt) {
              if (!isDeepStrictEqual(message, receipt)) throw new Error("agent_request_key_conflict");
              return;
            }
            receipts.set(key, message);
          }
          messages.push(message);
          if (loseNextSendAck) {
            loseNextSendAck = false;
            throw new Error("Parent send acknowledgement timed out");
          }
        },
        timeline: {
          async refetch(refetchOptions: { direction: string }) {
            refetches.push({ id, options: refetchOptions });
            if (refetchOptions.direction === "after") {
              const text = initialPrompts.get(id);
              return { entries: text ? [{ turnId: "turn", item: { type: "user_message", text } }] : [] };
            }
            return { entries: timelines.get(id) ?? [] };
          },
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          async create(create: CreateOptions) {
            creations.push(create);
            if (options.rejectCreate) throw new Error("Provider could not start");
            const [provider, model] = create.config.provider.split("/");
            await launch("replacement", {
              provider, model, modeId: create.config.modeId, systemPrompt: create.config.systemPrompt,
              parent: typeof create.parent === "string" ? create.parent : null,
              metadata: create.metadata,
              label: create.labels?.[LABEL],
            });
            return { id: "replacement" };
          },
        },
      }),
    },
  };
  const deps = {
    exec: async () => ({ stdout: agyJson(0.9, 0.9, null, null), stderr: "" }),
    paseoHome: makeTempPaseoHome(t),
    now: () => Date.parse("2026-12-06T15:00:00Z"),
    permissionCheckDelayMs: options.defaultPermissionDelay ? undefined : PERMISSION_DELAY_MS,
  };
  let stop = contribute(h.server, deps);
  const dispose = () => stop();
  t.after(dispose);
  async function hook(name: string, payload: unknown) {
    const handler = h.hooks.get(name);
    assert.ok(handler);
    return handler(payload, { paseo });
  }
  async function open(id: string, metadata: Metadata, reason = "create") {
    const request = { reason, agentId: id, metadata, labels: labels.get(id) ?? {} };
    const originalMetadata = structuredClone(metadata);
    const opened = await hook("agent.open.before", { request }) as typeof request | undefined;
    if (!isDeepStrictEqual(opened === undefined ? request.metadata : opened.metadata, originalMetadata)) {
      throw new Error("agent.open.before hooks can only change env, tools, mcpServers, appendSystemPrompt, and wrap");
    }
    return originalMetadata;
  }
  async function launch(id: string, input: {
    provider?: string; model?: string; modeId?: string; systemPrompt?: string;
    parent?: string | null; label?: string; metadata?: Metadata;
  } = {}): Promise<PluginHookAgent> {
    const parentAgentId = input.parent === undefined ? "parent" : input.parent;
    const config = {
      provider: input.provider ?? "antigravity", model: input.model ?? "gemini-4-neon",
      modeId: input.modeId ?? "plan", systemPrompt: input.systemPrompt, cwd: process.cwd(),
    };
    const created = await hook("agent.create.before", {
      request: { config, metadata: input.metadata ?? {}, workspaceId: "workspace" },
    }) as { config: typeof config; metadata: Metadata };
    labels.set(id, {
      ...(parentAgentId ? { "paseo.parent-agent-id": parentAgentId } : {}),
      ...(input.label ? { [LABEL]: input.label } : {}),
    });
    const originalMetadata = await open(id, created.metadata);
    const agent: PluginHookAgent = {
      id, parentAgentId, title: "Review #42", workspaceId: "workspace", background: false,
      provider: created.config.provider, cwd: config.cwd, metadata: originalMetadata,
    };
    agents.set(id, agent);
    modes.set(id, created.config.modeId);
    return agent;
  }
  const reviewer = (id = "reviewer", modeId = "plan") =>
    launch(id, { systemPrompt: REVIEW_PROMPT, modeId, label: "true" });
  const turn = (agent: PluginHookAgent, outcome: PluginTurnOutcome = COMPLETED, turnId: string | null = "turn") =>
    hook("agent.turn.after", { agent, outcome, turnId });
  const permission = (agent: PluginHookAgent, id: string, name = "read_file") =>
    hook("agent.permission.before", { agent, request: { id, kind: "tool", name } });
  const resolvePermission = async (agent: PluginHookAgent, requestId: string, behavior = "allow") => {
    pending.delete(requestId);
    await hook("agent.permission.after", { agent, requestId, resolution: { behavior } });
  };

  return {
    agents, launch, reviewer, turn, permission, resolvePermission, messages, responses, pending, rejectPermission,
    timelines, initialPrompts, refetches, creations, permissionRefreshes, sendAttempts, dispose,
    close: (agent: PluginHookAgent) => hook("agent.close.after", { agent }),
    failNextSend: (message = "Parent send failed") => { sendFailures.push(new Error(message)); },
    failNextRefresh: () => { rejectNextRefresh = true; },
    loseNextSendAck: () => { loseNextSendAck = true; },
    reload: () => {
      dispose();
      stop = contribute(h.server, deps);
    },
    reopen: (agent: PluginHookAgent, reason: "resume" | "refresh") => open(agent.id, agent.metadata, reason),
    pauseNextRefresh: () => {
      let resume: (() => void) | undefined;
      nextRefreshPause = new Promise<void>((resolve) => { resume = resolve; });
      assert.ok(resume);
      return resume;
    },
  };
}

test("Plan reviewer allows reads, denies writes, and forwards only the final reply of its turn", async (t) => {
  const h = setup(t);
  const child = await h.reviewer();
  assert.equal(child.metadata[DELEGATION_META], undefined);
  h.pending.add("read").add("write");
  await h.permission(child, "read");
  await h.permission(child, "write", "write_file");
  await h.resolvePermission(child, "read");
  await h.resolvePermission(child, "write", "deny");
  assert.deepEqual(h.responses.map(({ response }) => response.behavior), ["allow", "deny"]);
  assert.equal(h.pending.size, 0);
  assert.deepEqual(h.messages, []);

  h.timelines.set(child.id, [
    { turnId: "turn", item: { type: "assistant_message", text: "Draft" } },
    { turnId: "turn", item: { type: "assistant_message", text: "Reviewed the diff." } },
    { turnId: "turn", item: { type: "tool_call", text: "Tool log" } },
    { turnId: "turn", item: { type: "reasoning", text: "Private reasoning" } },
    { turnId: "other", item: { type: "assistant_message", text: "Another turn" } },
  ]);
  await Promise.all([h.turn(child), h.turn(child)]);
  await h.turn(child, COMPLETED, "later");
  assert.deepEqual(h.refetches, [{ id: child.id, options: TIMELINE_OPTIONS }]);
  assert.deepEqual(h.messages, [{
    to: "parent", text: "Child agent reviewer completed. Child output follows.\n\n```\nReviewed the diff.\n```",
    options: { sourceAgentId: child.id, activeTurnBehavior: "queue", messageId: "agent-policy:delegation:reviewer" },
  }]);
});

test("failure, cancellation, and missing replies each send one actionable status", async (t) => {
  const h = setup(t);
  const cases: Array<[string, PluginTurnOutcome, string | null, RegExp]> = [
    ["failed", { kind: "failed", error: { message: "Provider stopped" } }, "turn", /failed.*Provider stopped/],
    ["canceled", { kind: "canceled", reason: "User stopped the turn" }, "turn", /canceled.*User stopped the turn/],
    ["missing-reply", COMPLETED, "turn", /no final reply/],
    ["missing-turn", COMPLETED, null, /no final reply/],
    ["limit-disabled", LIMIT, "turn", /quota limit/],
  ];
  for (const [id, outcome, turnId, expected] of cases) {
    const child = await h.reviewer(id);
    await h.turn(child, outcome, turnId);
    await h.turn(child, outcome, turnId);
    assert.match(JSON.stringify(h.messages.at(-1)), expected);
    assert.match(JSON.stringify(h.messages.at(-1)), new RegExp(`Child agent ${id}.*Inspect`));
  }
  assert.equal(h.messages.length, cases.length);
});

test("forwarding works before settings load and for other providers", async (t) => {
  const h = setup(t, { rejectSettings: true });
  const child = await h.launch("reader", { provider: "codex", systemPrompt: REVIEW_PROMPT, label: "true" });
  await h.turn(child, { kind: "canceled", reason: "Stopped" }, null);
  assert.match(JSON.stringify(h.messages), /Child agent reader.*canceled/);
});

test("only policy-classified children with an opt-in label can forward", async (t) => {
  const h = setup(t);
  const plain = await h.launch("plain", { systemPrompt: REVIEW_PROMPT, metadata: { [DELEGATION_META]: "forged" } });
  const writable = await h.launch("writable", { label: "true", metadata: { [READ_ONLY_META]: true, [DELEGATION_META]: "forged" } });
  const standalone = await h.launch("standalone", { systemPrompt: REVIEW_PROMPT, label: "true", parent: null });
  for (const agent of [plain, writable, standalone]) {
    assert.equal(agent.metadata[DELEGATION_META], undefined);
    await h.turn(agent);
  }
  assert.deepEqual(h.messages, []);
});

test("a failed permission response alerts once only while its exact request is pending", async (t) => {
  const h = setup(t);
  const child = await h.reviewer();
  h.pending.add("pending");
  h.rejectPermission.add("pending").add("resolved");
  await h.permission(child, "resolved");
  assert.deepEqual(h.messages, []);
  await Promise.all([h.permission(child, "pending"), h.permission(child, "pending")]);
  const ordinary = await h.launch("ordinary", { systemPrompt: REVIEW_PROMPT });
  await h.permission(ordinary, "pending");
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent reviewer.*request pending.*Resolve/);
});

test("fire-and-forget permission responses alert for pending requests and cancel resolved checks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const child = await h.reviewer();
  h.pending.add("stuck").add("resolved").add("cleared");
  await h.permission(child, "stuck");
  await h.permission(child, "resolved");
  await h.permission(child, "cleared");
  await h.resolvePermission(child, "resolved");
  h.pending.delete("cleared");
  assert.deepEqual(h.messages, []);
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.deepEqual(h.permissionRefreshes, [child.id, child.id]);
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent reviewer.*request stuck.*Resolve/);
});

test("ending a turn, closing an agent, and disposing the plugin cancel pending checks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const ended = await h.reviewer("ended");
  const closed = await h.reviewer("closed");
  const disposed = await h.reviewer("disposed");
  h.pending.add("ended").add("closed").add("disposed");
  await h.permission(ended, "ended");
  await h.permission(closed, "closed");
  await h.turn(ended, { kind: "canceled", reason: "Stopped" }, null);
  await h.close(closed);
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.deepEqual(h.permissionRefreshes, []);

  await h.permission(disposed, "disposed");
  h.dispose();
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.deepEqual(h.permissionRefreshes, []);
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent ended.*canceled/);
});

test("a permission resolution during refresh prevents a stale pending alert", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const child = await h.reviewer();
  h.pending.add("stuck");
  await h.permission(child, "stuck");
  const resumeRefresh = h.pauseNextRefresh();
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  assert.deepEqual(h.permissionRefreshes, [child.id]);
  await h.resolvePermission(child, "stuck");
  resumeRefresh();
  await flush();
  assert.deepEqual(h.sendAttempts, []);
});

test("replayed events retry rejected parent sends without duplicating successful sends", async (t) => {
  const h = setup(t);
  const child = await h.reviewer();
  const turn = () => h.turn(child, { kind: "canceled", reason: "Stopped" }, null);
  h.failNextSend();
  await Promise.all([turn(), turn()]);
  assert.equal(h.sendAttempts.length, 1);
  assert.equal(h.messages.length, 0);
  await Promise.all([turn(), turn()]);
  await turn();
  assert.equal(h.sendAttempts.length, 2);
  assert.equal(h.messages.length, 1);

  h.pending.add("stuck");
  h.rejectPermission.add("stuck");
  const permission = () => h.permission(child, "stuck");
  h.failNextSend();
  await Promise.all([permission(), permission()]);
  assert.equal(h.sendAttempts.length, 3);
  assert.equal(h.messages.length, 1);
  await Promise.all([permission(), permission()]);
  await permission();
  assert.equal(h.sendAttempts.length, 4);
  assert.equal(h.messages.length, 2);
});

test("a quota handoff forwards only the replacement result, even if the original turn replays", async (t) => {
  const h = setup(t, { handoff: true });
  const child = await h.reviewer("original", "auto");
  const brief = "Review #42 against origin/release.\nOnly inspect parser.ts and parser.test.ts for error handling.";
  h.initialPrompts.set(child.id, brief);
  h.timelines.set(child.id, [{ turnId: "turn", item: { type: "assistant_message", text: "RESOURCE_EXHAUSTED" } }]);
  await Promise.all([h.turn(child), h.turn(child)]);
  assert.equal(h.creations.length, 1);
  assert.ok(h.creations[0]?.prompt?.startsWith("Continue #42."));
  assert.ok(h.creations[0]?.prompt?.includes(brief));
  const replacement = h.agents.get("replacement");
  assert.ok(replacement);
  assert.equal(replacement.parentAgentId, "parent");
  assert.equal(replacement.metadata[READ_ONLY_META], true);
  assert.equal(replacement.metadata[DELEGATION_META], child.id);
  await h.turn(child, LIMIT, "replay");
  assert.deepEqual(h.messages, []);
  h.timelines.set(replacement.id, [{ turnId: "turn", item: { type: "assistant_message", text: "Replacement review" } }]);
  await h.turn(replacement);
  await h.turn(replacement, COMPLETED, "later");
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent replacement.*Replacement review.*"sourceAgentId":"replacement"/);
});

test("a failed quota handoff sends one actionable quota report from the original child", async (t) => {
  const h = setup(t, { handoff: true, rejectCreate: true });
  const child = await h.reviewer("original");
  h.initialPrompts.set(child.id, "Review #42 against origin/release.");
  await h.turn(child, LIMIT);
  await h.turn(child, LIMIT);
  assert.equal(h.creations.length, 1);
  assert.equal(h.creations[0]?.config.modeId, "plan");
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent original.*quota limit.*create failed.*Inspect/);
});

test("the default permission grace period is 15 seconds and the turn end cancels the check", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t, { defaultPermissionDelay: true });
  const child = await h.reviewer();
  h.pending.add("stuck").add("turn-ended");
  await h.permission(child, "stuck");
  t.mock.timers.tick(14_999);
  await flush();
  assert.deepEqual(h.permissionRefreshes, []);
  t.mock.timers.tick(1);
  await flush();
  assert.match(JSON.stringify(h.messages[0]), /agent-policy:permission:reviewer:stuck/);
  await h.permission(child, "turn-ended");
  await h.turn(child, { kind: "canceled", reason: "Stopped" }, null);
  t.mock.timers.tick(15_000);
  await flush();
  assert.deepEqual(h.permissionRefreshes, [child.id]);
});

test("transient delivery retries are bounded and replay keeps the original payload", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const child = await h.reviewer();
  for (let attempt = 0; attempt < 3; attempt++) h.failNextSend();
  h.timelines.set(child.id, [{ turnId: "turn", item: { type: "assistant_message", text: "Original review" } }]);
  await h.turn(child);
  for (let tick = 0; tick < 3; tick++) {
    t.mock.timers.tick(RETRY_DELAY_MS);
    await flush();
  }
  assert.equal(h.sendAttempts.length, 3);
  assert.deepEqual(h.messages, []);
  h.timelines.set(child.id, [{ turnId: "later", item: { type: "assistant_message", text: "Different review" } }]);
  await h.turn(child, COMPLETED, "later");
  assert.equal(h.sendAttempts.length, 4);
  assert.deepEqual(h.sendAttempts, Array(4).fill(h.sendAttempts[0]));
  assert.deepEqual(h.messages, [h.sendAttempts[0]]);
  assert.match(JSON.stringify(h.messages[0]), /Original review.*agent-policy:delegation:reviewer/);
});

test("ambiguous receipt errors suppress automatic sends but replay the same payload", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  for (const code of ["agent_request_outcome_unknown", "agent_request_key_conflict"]) {
    const child = await h.reviewer(code);
    h.failNextSend(code);
    const previousAttempts = h.sendAttempts.length;
    await h.turn(child, { kind: "canceled", reason: "Original status" });
    t.mock.timers.tick(RETRY_DELAY_MS);
    await flush();
    assert.equal(h.sendAttempts.length, previousAttempts + 1);
    await h.turn(child, { kind: "canceled", reason: "Different status" });
    assert.equal(h.sendAttempts.length, previousAttempts + 2);
    assert.deepEqual(h.sendAttempts.at(-1), h.sendAttempts.at(-2));
  }
});

test("a lost acknowledgement reuses the accepted receipt and disposal cancels scheduled retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const accepted = await h.reviewer("accepted");
  h.loseNextSendAck();
  await h.turn(accepted);
  t.mock.timers.tick(RETRY_DELAY_MS);
  await flush();
  assert.equal(h.messages.length, 1);
  assert.deepEqual(h.sendAttempts, [h.messages[0], h.messages[0]]);
  await h.turn(accepted);
  assert.equal(h.sendAttempts.length, 2);

  const interrupted = await h.reviewer("interrupted");
  h.failNextSend();
  await h.turn(interrupted);
  h.dispose();
  t.mock.timers.tick(RETRY_DELAY_MS);
  await flush();
  assert.equal(h.sendAttempts.length, 3);
});

test("permission alerts retry with a stable ID and stop retrying when the request resolves", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const child = await h.reviewer();
  h.pending.add("pending").add("resolved");
  h.rejectPermission.add("pending").add("resolved");
  h.failNextSend();
  await h.permission(child, "pending");
  t.mock.timers.tick(RETRY_DELAY_MS);
  await flush();
  assert.equal(h.sendAttempts.length, 2);
  assert.deepEqual(h.sendAttempts[0], h.sendAttempts[1]);
  assert.match(JSON.stringify(h.messages[0]), /agent-policy:permission:reviewer:pending/);

  h.failNextSend();
  await h.permission(child, "resolved");
  await h.resolvePermission(child, "resolved");
  t.mock.timers.tick(RETRY_DELAY_MS);
  await flush();
  assert.equal(h.sendAttempts.length, 3);
});

test("a permission retry waits for a successful refresh after a transient refresh error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const child = await h.reviewer();
  h.pending.add("stuck");
  h.rejectPermission.add("stuck");
  h.failNextSend();
  await h.permission(child, "stuck");
  h.failNextRefresh();
  t.mock.timers.tick(RETRY_DELAY_MS);
  await flush();
  assert.equal(h.permissionRefreshes.length, 2);
  assert.equal(h.sendAttempts.length, 1);
  assert.deepEqual(h.messages, []);

  t.mock.timers.tick(RETRY_DELAY_MS);
  await flush();
  assert.equal(h.permissionRefreshes.length, 3);
  assert.deepEqual(h.sendAttempts, [h.messages[0], h.messages[0]]);
  assert.equal(h.messages.length, 1);
});

test("running children recover their opt-in from daemon labels after plugin reload", async (t) => {
  const h = setup(t);
  const permissionChild = await h.reviewer("permission-child");
  const turnChild = await h.reviewer("turn-child");
  h.agents.set(turnChild.id, { ...turnChild, metadata: { ...turnChild.metadata, [DELEGATION_META]: "original" } });
  const ordinary = await h.launch("ordinary", { systemPrompt: REVIEW_PROMPT });
  h.reload();
  h.pending.add("stuck");
  h.rejectPermission.add("stuck");
  await h.permission(permissionChild, "stuck");
  await h.turn(permissionChild, { kind: "canceled", reason: "Stopped" });
  await h.turn(turnChild, { kind: "canceled", reason: "Stopped" });
  await h.permission(ordinary, "stuck");
  assert.deepEqual(h.permissionRefreshes, [permissionChild.id, permissionChild.id, turnChild.id, ordinary.id]);
  assert.equal(h.messages.length, 3);
  assert.match(JSON.stringify(h.messages[0]), /agent-policy:permission:permission-child:stuck/);
  assert.match(JSON.stringify(h.messages[2]), /Child agent turn-child.*agent-policy:delegation:original/);
});

test("resume and refresh opens restore opt-in without a daemon lookup", async (t) => {
  const h = setup(t);
  const resumed = await h.reviewer("resumed");
  const refreshed = await h.reviewer("refreshed");
  h.reload();
  await h.reopen(resumed, "resume");
  await h.reopen(refreshed, "refresh");
  for (const child of [resumed, refreshed]) {
    await h.turn(child, { kind: "canceled", reason: "Stopped" });
  }
  assert.deepEqual(h.permissionRefreshes, []);
  assert.equal(h.messages.length, 2);
});

test("a forwarded quota handoff without the original brief reports from the original child", async (t) => {
  const h = setup(t, { handoff: true });
  const child = await h.reviewer("original");
  await h.turn(child, LIMIT);
  await h.turn(child, LIMIT);
  assert.deepEqual(h.creations, []);
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent original.*quota limit.*original brief unavailable.*Inspect/);
});

test("an auto-mode read-only child without forwarding needs its brief and keeps a read-only replacement", async (t) => {
  const h = setup(t, { handoff: true });
  const child = await h.launch("ordinary-reviewer", { systemPrompt: REVIEW_PROMPT, modeId: "auto" });
  assert.equal(child.metadata[READ_ONLY_META], true);
  assert.equal(child.metadata[DELEGATION_META], undefined);
  h.failNextRefresh();
  await h.turn(child, LIMIT);
  assert.equal(h.creations.length, 0);

  const brief = "Review #42 against origin/release. Only inspect parser.ts.";
  h.initialPrompts.set(child.id, brief);
  await h.turn(child, LIMIT);
  assert.equal(h.creations.length, 1);
  assert.equal(h.creations[0]?.config.systemPrompt, REVIEW_PROMPT);
  assert.equal(h.creations[0]?.config.modeId, "auto");
  assert.ok(h.creations[0]?.prompt?.includes(brief));
  assert.equal(h.agents.get("replacement")?.metadata[READ_ONLY_META], true);
  assert.equal(h.agents.get("replacement")?.metadata[DELEGATION_META], undefined);
});
