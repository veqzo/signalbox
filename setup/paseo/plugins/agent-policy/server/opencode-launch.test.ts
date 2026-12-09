import assert from "node:assert/strict";
import { test } from "node:test";
import { openCodeLaunchError, pinOpenCodeApproval } from "./opencode-launch.ts";

const GO = "opencode-go/deepseek-v4.1-flash";
const READ_ONLY = "Read-only review. Do not edit files.";

test("a read-only OpenCode launch needs the deny-all explorer mode", () => {
  for (const modeId of [undefined, "auto", "plan", "build", "implementer-fast"]) {
    const config = { provider: "opencode", model: GO, modeId, systemPrompt: READ_ONLY };
    assert.match(openCodeLaunchError(config) ?? "", /explorer-opencode/, String(modeId));
  }
  const allowed = { provider: "opencode", model: GO, modeId: "explorer-opencode", systemPrompt: READ_ONLY };
  assert.equal(openCodeLaunchError(allowed), null);
});

test("the generated OpenCode modes run only on OpenCode Go models", () => {
  for (const modeId of ["implementer-fast", "explorer-opencode"]) {
    for (const model of [undefined, "other/model"]) {
      assert.match(openCodeLaunchError({ provider: "opencode", model, modeId }) ?? "", /opencode-go/, modeId);
    }
    assert.equal(openCodeLaunchError({ provider: "opencode", model: GO, modeId }), null);
  }
  const standardWorker = {
    provider: "opencode",
    modeId: "implementer-fast",
    systemPrompt: "You are a worker. Implement the ticket in the brief. Start no other agents.",
  };
  assert.equal(openCodeLaunchError({ ...standardWorker, model: GO }), null);
  assert.match(openCodeLaunchError({ ...standardWorker, model: "other/model" }) ?? "", /opencode-go/);
});

test("other providers and manual OpenCode modes are not gated", () => {
  assert.equal(openCodeLaunchError({ provider: "antigravity", modeId: "auto", systemPrompt: READ_ONLY }), null);
  assert.equal(openCodeLaunchError({ provider: "opencode", model: "other/model", modeId: "build" }), null);
});

test("the generated OpenCode modes cannot auto-accept permission requests", () => {
  const pinned = pinOpenCodeApproval({
    provider: "opencode",
    modeId: "implementer-fast",
    providerOptions: { auto_accept: true, other: 1 },
    featureValues: { auto_accept: true },
  });
  assert.deepEqual(pinned.providerOptions, { auto_accept: false, other: 1 });
  assert.deepEqual(pinned.featureValues, { auto_accept: false });
  const manual = { provider: "opencode", modeId: "build", providerOptions: { auto_accept: true } };
  assert.equal(pinOpenCodeApproval(manual), manual);
});
