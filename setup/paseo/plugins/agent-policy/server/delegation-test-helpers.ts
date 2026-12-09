import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import type { HandoffPaseoPort } from "./handoff.ts";
import { READ_ONLY_META } from "./readonly.ts";
import { ROLE_META } from "./roles.ts";
import { agyJson, createPluginHarness, flush, makeSettings, makeTempPaseoHome } from "./test-harness.ts";

export const LABEL = "agent-policy.forwardResult";
export const DELEGATION_META = "agent-policy.delegationId";
export const REVIEW_PROMPT = "Read-only review. Inspect the diff.";
export const TIMELINE_OPTIONS = { direction: "tail", limit: 1, wholeTurns: true };
export const PERMISSION_DELAY_MS = 100;
export const RETRY_DELAY_MS = 500;
export const COMPLETED = { kind: "completed" } satisfies PluginTurnOutcome;
export const LIMIT = { kind: "failed", error: { message: "RESOURCE_EXHAUSTED" } } satisfies PluginTurnOutcome;

export type CreateOptions = Parameters<ReturnType<HandoffPaseoPort["workspaces"]["ref"]>["agents"]["create"]>[0];
export type Metadata = PluginHookAgent["metadata"];
export type SendOptions = { messageId?: string; sourceAgentId: string; activeTurnBehavior: string };

export function setup(t: TestContext, options: {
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
    { id: "implementer", name: "Implementer (agy)", provider: "antigravity", modeId: "auto", model: "gemini-4-hydrogen" },
    {
      id: "implementer-fast",
      name: "implementer-fast",
      provider: "opencode",
      modeId: "implementer-fast",
      model: "opencode-go/deepseek-v4.1-flash",
      thinkingOptionId: "low",
    },
    {
      id: "implementer-standard",
      name: "implementer-standard",
      provider: "opencode",
      modeId: "implementer-fast",
      model: "opencode-go/deepseek-v4.1-flash",
      thinkingOptionId: "high",
    },
    { id: "implementer-claude", name: "Implementer", provider: "claude", modeId: "acceptEdits", model: "sonnet" },
    { id: "reviewer-claude", name: "Reviewer", provider: "claude", modeId: "auto", model: "sonnet", systemPrompt: REVIEW_PROMPT },
    { id: "explorer", name: "Explorer", provider: "antigravity", modeId: "plan", model: "gemini-4-hydrogen", systemPrompt: "Read-only explore." },
    {
      id: "router",
      name: "Router",
      provider: "claude",
      modeId: "default",
      model: "claude-opus-5-5",
      thinkingOptionId: "medium",
      systemPrompt:
        "You are a ticket router. Run /route-tickets. You may read code, run gh issue view, gh issue edit, and gh label commands, and start explorer agents. Do not edit files, commit, push, or start implementers.",
    },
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
    provider?: string; model?: string; modeId?: string; thinkingOptionId?: string; systemPrompt?: string;
    parent?: string | null; label?: string; labels?: Record<string, string>; metadata?: Metadata; cwd?: string;
  } = {}): Promise<PluginHookAgent> {
    const parentAgentId = input.parent === undefined ? "parent" : input.parent;
    const config = {
      provider: input.provider ?? "antigravity", model: input.model ?? "gemini-4-neon",
      modeId: input.modeId ?? "plan", thinkingOptionId: input.thinkingOptionId,
      systemPrompt: input.systemPrompt, cwd: input.cwd ?? process.cwd(),
    };
    const created = await hook("agent.create.before", {
      request: { config, metadata: input.metadata ?? {}, workspaceId: "workspace" },
    }) as { config: typeof config; metadata: Metadata };
    labels.set(id, {
      ...(parentAgentId ? { "paseo.parent-agent-id": parentAgentId } : {}),
      ...(input.label ? { [LABEL]: input.label } : {}),
      ...input.labels,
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
  const implementer = (id = "implementer", input: { label?: string; cwd?: string } = {}) =>
    launch(id, {
      model: "gemini-4-hydrogen",
      modeId: "auto",
      label: input.label ?? "true",
      cwd: input.cwd,
      labels: { "routing.label": "route:complex" },
    });
  const turn = (agent: PluginHookAgent, outcome: PluginTurnOutcome = COMPLETED, turnId: string | null = "turn") =>
    hook("agent.turn.after", { agent, outcome, turnId });
  const permission = (
    agent: PluginHookAgent, id: string, name = "read_file", input?: Record<string, unknown>, description?: string,
  ) => hook("agent.permission.before", { agent, request: { id, kind: "tool", name, input, description } });
  const resolvePermission = async (agent: PluginHookAgent, requestId: string, behavior = "allow") => {
    pending.delete(requestId);
    await hook("agent.permission.after", { agent, requestId, resolution: { behavior } });
  };

  return {
    agents, launch, reviewer, implementer, turn, permission, resolvePermission, messages, responses, pending, rejectPermission,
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

export function makeDisposableRepo(t: TestContext, originUrl = "https://github.com/example/disposable.git"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-policy-repo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", originUrl], { cwd: dir, stdio: "ignore" });
  return dir;
}
