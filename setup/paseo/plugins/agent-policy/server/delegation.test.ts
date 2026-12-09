import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { READ_ONLY_META } from "./readonly.ts";
import { ROLE_META } from "./roles.ts";
import { agyJson, flush } from "./test-harness.ts";
import {
  COMPLETED,
  DELEGATION_META,
  LABEL,
  LIMIT,
  PERMISSION_DELAY_MS,
  RETRY_DELAY_MS,
  REVIEW_PROMPT,
  TIMELINE_OPTIONS,
  setup,
} from "./delegation-test-helpers.ts";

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
  assert.equal(h.messages.length, 0);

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
  await assert.rejects(
    () => h.launch("writable", { label: "true", metadata: { [READ_ONLY_META]: true, [DELEGATION_META]: "forged" } }),
    /routing\.label/,
  );
  const standalone = await h.launch("standalone", { systemPrompt: REVIEW_PROMPT, label: "true", parent: null });
  for (const agent of [plain, standalone]) {
    assert.equal(agent.metadata[DELEGATION_META], undefined);
    await h.turn(agent);
  }
  assert.equal(h.messages.length, 0);
});

test("a failed permission response alerts once only while its exact request is pending", async (t) => {
  const h = setup(t);
  const child = await h.reviewer();
  h.pending.add("pending");
  h.rejectPermission.add("pending").add("resolved");
  await h.permission(child, "resolved");
  assert.equal(h.messages.length, 0);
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
  assert.equal(h.messages.length, 0);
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
  assert.equal(h.messages.length, 0);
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
  assert.equal(h.messages.length, 0);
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
  assert.equal(h.messages.length, 0);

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
