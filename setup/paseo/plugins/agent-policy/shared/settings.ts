import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { migrateSettings } from "./migrate.ts";

const pct = z.number().int().min(1).max(100);
const caps = z.object({ fiveHourPct: pct, weeklyPct: pct });
const goCaps = z.object({ fiveHourPct: pct, weeklyPct: pct, monthlyPct: pct.default(95) });
const nonEmpty = z.string().trim().min(1);

export const PROVIDER_MODES = ["auto", "claude-only", "antigravity-only"] as const;
export type ProviderMode = (typeof PROVIDER_MODES)[number];

export const DEFAULT_CLAUDE_BY_ROLE = {
  orchestrator: "claude-sonnet-5-5",
  implementer: "claude-sonnet-5-5",
  explorer: "claude-haiku-5-5",
  reviewer: "reviewer-claude",
} as const;

const claudeByRoleSchema = z.object({
  orchestrator: nonEmpty.optional(),
  implementer: nonEmpty.optional(),
  explorer: nonEmpty.optional(),
  reviewer: nonEmpty.optional(),
});

export const DEFAULT_GEMINI_MODELS = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-pro-orchestrator-neon",
] as const;

export const DEFAULT_HANDOFF = {
  enabled: false,
  claudeProfile: "implementer-claude",
  geminiProfile: "implementer",
} as const;

// Host scope: each host keeps its own quota settings and caps for its single agy sign-in.
export const guardSettings = defineSettings({
  id: "agent-policy",
  scope: "host",
  version: 4,
  migrate: migrateSettings,
  schema: z.object({
    providerMode: z.enum(PROVIDER_MODES).default("auto"),
    caps: z
      .object({
        gemini: caps,
        claude: caps,
        opencode: goCaps.default({ fiveHourPct: 90, weeklyPct: 90, monthlyPct: 95 }),
      })
      .default({
        gemini: { fiveHourPct: 90, weeklyPct: 90 },
        claude: { fiveHourPct: 70, weeklyPct: 80 },
        opencode: { fiveHourPct: 90, weeklyPct: 90, monthlyPct: 95 },
      }),
    fallback: z
      .object({
        enabled: z.boolean(),
        claudeModel: nonEmpty,
        geminiModel: nonEmpty,
        claudeByRole: claudeByRoleSchema.default({ ...DEFAULT_CLAUDE_BY_ROLE }),
      })
      .default({
        enabled: true,
        claudeModel: "claude-sonnet-5-5",
        geminiModel: "gemini-4-hydrogen",
        claudeByRole: { ...DEFAULT_CLAUDE_BY_ROLE },
      }),
    ntfy: z
      .object({
        enabled: z.boolean(),
        url: z.url({ protocol: /^https$/ }),
        topic: z.string().regex(/^[A-Za-z0-9_-]{0,64}$/, "Use letters, digits, - or _"),
      })
      .default({ enabled: false, url: "https://ntfy.sh", topic: "" }),
    pollSeconds: z.number().int().min(60).max(3600).default(600),
    /** Case-insensitive substring of the agy usage group name. */
    geminiUsageGroups: z.string().trim().min(1).max(128).default("gemini"),
    switchHintPct: pct.default(85),
    paceMarginPct: z.number().int().min(0).max(100).default(15),
    opencodePaceMarginPct: z.number().int().min(0).max(100).default(10),
    geminiModels: z.array(z.string().trim().min(1)).min(1).default([...DEFAULT_GEMINI_MODELS]),
    handoff: z
      .object({
        enabled: z.boolean().default(false),
        claudeProfile: z.string().trim().min(1).default(DEFAULT_HANDOFF.claudeProfile),
        geminiProfile: z.string().trim().min(1).default(DEFAULT_HANDOFF.geminiProfile),
        claudeModel: z.string().trim().min(1).optional(),
        geminiModel: z.string().trim().min(1).optional(),
      })
      .default({ ...DEFAULT_HANDOFF }),
  }),
});
