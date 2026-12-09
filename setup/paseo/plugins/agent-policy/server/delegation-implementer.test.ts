import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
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
  makeDisposableRepo,
  setup,
} from "./delegation-test-helpers.ts";

test("opted-in implementer auto-allows gh issue comment without alert and forwards its final reply", async (t) => {
  const h = setup(t);
  const repoDir = makeDisposableRepo(t);
  const child = await h.implementer("imp", { cwd: repoDir });
  assert.equal(child.metadata[READ_ONLY_META], undefined);
  h.pending.add("comment");
  await h.permission(child, "comment", "run_command", {
    CommandLine: 'gh issue comment 68 --repo example/disposable --body "Step 1 done."',
  });
  await h.resolvePermission(child, "comment");
  assert.deepEqual(h.responses.map(({ response }) => response.behavior), ["allow"]);
  assert.equal(h.messages.length, 0);

  h.timelines.set(child.id, [
    { turnId: "turn", item: { type: "assistant_message", text: "STATUS: done" } },
  ]);
  await h.turn(child);
  await h.turn(child, COMPLETED, "later");
  assert.deepEqual(h.messages, [{
    to: "parent",
    text: "Child agent imp completed. Child output follows.\n\n```\nSTATUS: done\n```",
    options: { sourceAgentId: child.id, activeTurnBehavior: "queue", messageId: "agent-policy:delegation:imp" },
  }]);

  const ordinary = await h.launch("ordinary-imp", {
    model: "gemini-4-hydrogen",
    modeId: "auto",
    cwd: repoDir,
    labels: { "routing.label": "route:complex" },
  });
  h.timelines.set(ordinary.id, [{ turnId: "turn", item: { type: "assistant_message", text: "Ordinary reply" } }]);
  await h.turn(ordinary);
  assert.equal(h.messages.length, 1);
});

test("opted-in implementer alerts once for pending failed or manual permissions and ignores resolved ones", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const repoDir = makeDisposableRepo(t);
  const child = await h.implementer("imp", { cwd: repoDir });
  const commentCmd = { CommandLine: 'gh issue comment 68 --repo example/disposable --body "Progress"' };
  const pushCmd = { CommandLine: "git push -u origin feat/x" };

  h.pending.add("failed-pending").add("manual-pending").add("manual-resolved");
  h.rejectPermission.add("failed-pending").add("failed-resolved");
  await h.permission(child, "failed-resolved", "run_command", commentCmd);
  await h.permission(child, "failed-pending", "run_command", commentCmd);
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent imp.*request failed-pending.*Resolve/);

  await h.permission(child, "manual-pending", "run_command", pushCmd);
  await h.permission(child, "manual-resolved", "write_file");
  await h.resolvePermission(child, "manual-resolved");
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.equal(h.messages.length, 2);
  assert.match(JSON.stringify(h.messages[1]), /Child agent imp.*request manual-pending.*Resolve/);

  const ordinary = await h.launch("ordinary-imp", {
    model: "gemini-4-hydrogen",
    modeId: "auto",
    cwd: repoDir,
    labels: { "routing.label": "route:complex" },
  });
  await h.permission(ordinary, "failed-pending", "run_command", commentCmd);
  await h.permission(ordinary, "manual-pending", "write_file");
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.equal(h.messages.length, 2);
});

test("opted-in implementer forwards failure, cancellation, missing reply, and quota handoff", async (t) => {
  const h = setup(t, { handoff: true });
  const failed = await h.implementer("imp-failed");
  const canceled = await h.implementer("imp-canceled");
  const missing = await h.implementer("imp-missing");
  await h.turn(failed, { kind: "failed", error: { message: "Build crashed" } });
  await h.turn(canceled, { kind: "canceled", reason: "Stopped" });
  await h.turn(missing, COMPLETED, null);
  assert.equal(h.messages.length, 3);
  assert.match(JSON.stringify(h.messages[0]), /Child agent imp-failed.*failed.*Build crashed/);
  assert.match(JSON.stringify(h.messages[1]), /Child agent imp-canceled.*canceled.*Stopped/);
  assert.match(JSON.stringify(h.messages[2]), /Child agent imp-missing.*no final reply/);

  const original = await h.implementer("imp-original");
  h.timelines.set(original.id, [{ turnId: "turn", item: { type: "assistant_message", text: "RESOURCE_EXHAUSTED" } }]);
  await Promise.all([h.turn(original), h.turn(original)]);
  assert.equal(h.creations.length, 1);
  assert.equal(h.creations[0]?.config.provider, "claude/sonnet");
  assert.equal(h.creations[0]?.config.modeId, "acceptEdits");
  const replacement = h.agents.get("replacement");
  assert.ok(replacement);
  assert.equal(replacement.metadata[READ_ONLY_META], undefined);
  assert.equal(replacement.metadata[DELEGATION_META], original.id);
  assert.equal(h.messages.length, 3);

  h.timelines.set(replacement.id, [{ turnId: "turn", item: { type: "assistant_message", text: "STATUS: done" } }]);
  await h.turn(replacement);
  await h.turn(replacement, COMPLETED, "later");
  assert.equal(h.messages.length, 4);
  assert.match(JSON.stringify(h.messages[3]), /Child agent replacement.*STATUS: done.*"sourceAgentId":"replacement"/);

  const failedHandoff = setup(t, { handoff: true, rejectCreate: true });
  const cantHandoff = await failedHandoff.implementer("imp-cant-handoff");
  await failedHandoff.turn(cantHandoff, LIMIT);
  await failedHandoff.turn(cantHandoff, LIMIT);
  assert.equal(failedHandoff.messages.length, 1);
  assert.match(JSON.stringify(failedHandoff.messages[0]), /Child agent imp-cant-handoff.*quota limit.*create failed.*Inspect/);
});

test("OpenCode Go quota handoff preserves one parent alert and one replacement result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t, { handoff: true });
  const child = await h.launch("go-fast", {
    provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", modeId: "implementer-fast", label: "true",
    labels: { "routing.label": "route:fast" },
  });
  h.pending.add("resolved");
  await h.permission(child, "resolved", "shell");
  await h.resolvePermission(child, "resolved");
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.equal(h.messages.length, 0);

  h.pending.add("pending");
  await h.permission(child, "pending", "shell");
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent go-fast.*request pending.*Resolve/);
  await h.resolvePermission(child, "pending");

  const exhausted = { kind: "failed", error: { message: "OpenCode Go 5-hour allowance reached" } } as const;
  await Promise.all([h.turn(child, exhausted), h.turn(child, exhausted)]);
  assert.equal(h.creations.length, 1);
  assert.equal(h.creations[0]?.config.provider, "antigravity/gemini-4-hydrogen");
  assert.equal(h.creations[0]?.parent, "parent");
  assert.equal(h.messages.length, 1);
  const replacement = h.agents.get("replacement");
  assert.ok(replacement);
  assert.equal(replacement.metadata[DELEGATION_META], child.id);
  h.timelines.set(replacement.id, [{ turnId: "turn", item: { type: "assistant_message", text: "Checks passed" } }]);
  await h.turn(replacement);
  await h.turn(child, exhausted);
  await h.turn(replacement);
  assert.equal(h.messages.length, 2);
  assert.match(JSON.stringify(h.messages[1]), /Child agent replacement completed.*Checks passed/);
});

test("OpenCode Go quota handoff starts from an implementer-standard worker", async (t) => {
  const h = setup(t, { handoff: true });
  const child = await h.launch("go-standard", {
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    modeId: "implementer-fast",
    thinkingOptionId: "high",
    label: "true",
    labels: { "routing.label": "route:standard" },
  });
  assert.equal(child.metadata[ROLE_META], "implementer");

  const exhausted = { kind: "failed", error: { message: "OpenCode Go 5-hour allowance reached" } } as const;
  await h.turn(child, exhausted);
  assert.equal(h.creations.length, 1);
  assert.equal(h.creations[0]?.config.provider, "antigravity/gemini-4-hydrogen");
  assert.equal(h.creations[0]?.parent, "parent");
  const replacement = h.agents.get("replacement");
  assert.ok(replacement);
  assert.equal(replacement.metadata[DELEGATION_META], child.id);
  h.timelines.set(replacement.id, [{ turnId: "turn", item: { type: "assistant_message", text: "Checks passed" } }]);
  await h.turn(replacement);
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent replacement completed.*Checks passed/);
});

test("OpenCode quota handoff requires a Go launch and the fast editing mode", async (t) => {
  const h = setup(t, { handoff: true });
  const goModel = "opencode-go/deepseek-v4.1-flash";
  await assert.rejects(
    h.launch("other-fast", { provider: "opencode", model: "other/model", modeId: "implementer-fast", label: "true" }),
    /needs an opencode-go/,
  );
  const otherModel = await h.launch("other-plan", {
    provider: "opencode", model: "other/model", modeId: "plan", parent: null, label: "true",
    metadata: { "agent-policy.model": goModel },
  });
  assert.equal(otherModel.metadata["agent-policy.model"], undefined);
  const plan = await h.launch("go-plan", {
    provider: "opencode", model: goModel, modeId: "plan", label: "true",
    labels: { "routing.label": "route:fast" },
  });
  const limit = { kind: "failed", error: { message: "OpenCode Go weekly limit exhausted" } } as const;
  await h.turn(otherModel, limit);
  await h.turn(plan, limit);
  assert.equal(h.creations.length, 0);
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent go-plan.*quota limit.*skipped.*Inspect/);
});

test("OpenCode quota handoff reports a failure when the editing mode cannot be verified", async (t) => {
  const h = setup(t, { handoff: true });
  const child = await h.launch("go-unverified", {
    provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", modeId: "implementer-fast", label: "true",
    labels: { "routing.label": "route:fast" },
  });
  h.failNextRefresh();
  await h.turn(child, { kind: "failed", error: { message: "OpenCode Go weekly limit exhausted" } });
  assert.equal(h.creations.length, 0);
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent go-unverified.*quota limit.*failed.*Inspect/);
});

test("OpenCode fast implementer leaves shell approvals to the parent and forwards its result once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup(t);
  const repoDir = makeDisposableRepo(t);
  const child = await h.launch("imp-fast", {
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    modeId: "implementer-fast",
    cwd: repoDir,
    label: "true",
    labels: { "routing.label": "route:fast" },
  });
  assert.equal(child.metadata[READ_ONLY_META], undefined);
  assert.equal(child.metadata[ROLE_META], "implementer");

  const comment = 'gh issue comment 70 --repo example/disposable --body "Progress"';
  h.pending.add("comment-resolved");
  await h.permission(child, "comment-resolved", "shell", { command: comment, cwd: repoDir });
  assert.deepEqual(h.responses, []);
  await h.resolvePermission(child, "comment-resolved");
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.equal(h.messages.length, 0);

  h.pending.add("comment-pending");
  await h.permission(child, "comment-pending", "shell", undefined, comment);
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.deepEqual(h.responses, []);
  assert.equal(h.messages.length, 1);
  assert.match(JSON.stringify(h.messages[0]), /Child agent imp-fast.*request comment-pending.*Resolve/);
  await h.resolvePermission(child, "comment-pending");

  h.pending.add("push");
  await h.permission(child, "push", "shell", {
    command: "git push -u origin feat/x",
    cwd: repoDir,
  });
  t.mock.timers.tick(PERMISSION_DELAY_MS);
  await flush();
  assert.deepEqual(h.responses, []);
  assert.equal(h.messages.length, 2);
  assert.match(JSON.stringify(h.messages[1]), /Child agent imp-fast.*request push.*Resolve/);
  await h.resolvePermission(child, "push", "deny");

  h.timelines.set(child.id, [
    { turnId: "turn", item: { type: "assistant_message", text: "STATUS: done" } },
  ]);
  await h.turn(child);
  await h.turn(child, COMPLETED, "later");
  assert.equal(h.messages.length, 3);
  assert.match(
    JSON.stringify(h.messages[2]),
    /Child agent imp-fast completed\. Child output follows\.\\n\\n```\\nSTATUS: done\\n```/,
  );
});

test("router parent may start an explorer and is rejected when starting any implementer", async (t) => {
  const h = setup(t);
  const routerPrompt =
    "You are a ticket router. Run /route-tickets. You may read code, run gh issue view, gh issue edit, and gh label commands, and start explorer agents. Do not edit files, commit, push, or start implementers.";
  const routerAgent = await h.launch("router-1", {
    parent: null,
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "default",
    thinkingOptionId: "medium",
    systemPrompt: routerPrompt,
  });
  assert.equal(routerAgent.metadata[ROLE_META], "router");

  // Starting an explorer is allowed.
  const explorerChild = await h.launch("exp-child", {
    parent: routerAgent.id,
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    modeId: "plan",
    systemPrompt: "Read-only explore.",
  });
  assert.equal(explorerChild.metadata[ROLE_META], "explorer");

  // Starting any implementer is rejected even when a valid routing label is supplied.
  await assert.rejects(
    () =>
      h.launch("imp-child", {
        parent: routerAgent.id,
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        modeId: "auto",
        systemPrompt: "You are a worker.",
        labels: { "routing.label": "route:complex" },
      }),
    /router.*explorer/i,
  );
  await assert.rejects(
    () =>
      h.launch("imp-fast-child", {
        parent: routerAgent.id,
        provider: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
        modeId: "implementer-fast",
        thinkingOptionId: "low",
        labels: { "routing.label": "route:fast" },
      }),
    /router.*explorer/i,
  );
});
