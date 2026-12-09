import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const usage = z.object({
  fiveHourPct: z.number().nullable(),
  weeklyPct: z.number().nullable(),
  monthlyPct: z.number().nullable().optional(),
  resetsAt: z.string().nullable(),
  fiveHourResetsAt: z.string().nullable().optional(),
  weeklyResetsAt: z.string().nullable().optional(),
  monthlyResetsAt: z.string().nullable().optional(),
  fetchedAt: z.string().nullable(),
  estimate: z.boolean(),
  limitUntil: z.string().nullable(),
  error: z.string().nullable(),
});

const thirdParty = z.object({
  fiveHourPct: z.number().nullable(),
  weeklyPct: z.number().nullable(),
});

const profileOption = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
});

const modelOption = z.object({
  id: z.string(),
  label: z.string(),
});

const handoffOptions = z.object({
  profiles: z.object({
    claude: z.array(profileOption),
    gemini: z.array(profileOption),
  }),
  models: z.object({
    claude: z.array(modelOption),
    gemini: z.array(modelOption),
  }),
});

export type HandoffOptions = z.infer<typeof handoffOptions>;
export type HandoffProfileOption = z.infer<typeof profileOption>;
export type HandoffModelOption = z.infer<typeof modelOption>;

const status = z.object({
  gemini: z.object({
    over: z.string().nullable(),
    usage: usage.nullable(),
    thirdParty: thirdParty.nullable(),
  }),
  claude: z.object({
    over: z.string().nullable(),
    usage: usage.nullable(),
  }),
  opencode: z
    .object({
      over: z.string().nullable(),
      usage: usage.nullable(),
    })
    .optional(),
});

export type GuardStatus = z.infer<typeof status>;

/** Current usage for Antigravity (Gemini) and Claude, from the cache. */
export const readStatus = defineRpc({ name: "agent-policy.status", input: z.object({}), output: status });

/** Polls agy and Paseo now, then returns the fresh status. */
export const refreshStatus = defineRpc({ name: "agent-policy.refresh", input: z.object({}), output: status });

/** Sends a test message to every configured channel. */
export const sendTest = defineRpc({
  name: "agent-policy.test",
  input: z.object({}),
  output: z.object({ push: z.string(), ntfy: z.string() }),
});

/** Lists profiles and selectable models for handoff settings. */
export const readHandoffOptions = defineRpc({
  name: "agent-policy.handoff-options",
  input: z.object({}),
  output: handoffOptions,
});
