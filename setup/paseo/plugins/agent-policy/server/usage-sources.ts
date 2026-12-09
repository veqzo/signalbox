import type { PluginServerContext } from "@getpaseo/plugin/server";
import { windowFromUsedPct } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { Guard, Settings } from "./guard.ts";
import { GEMINI } from "./policy.ts";

/** Registers the Antigravity usage source on the Paseo plugin server. */
export function registerAntigravityUsageSource(
  server: PluginServerContext,
  deps: {
    readonly guard: Guard;
    readonly loadSettings: () => Promise<Settings>;
    readonly nowDate: () => Date;
    readonly pollGemini: (settings: Settings) => Promise<unknown>;
  },
) {
  const { guard, loadSettings, nowDate, pollGemini } = deps;
  server.registerUsageSource({
    id: "agent-policy.antigravity",
    label: "Antigravity",
    providers: [GEMINI],
    input: z.object({}),
    async discover(scope) {
      if (scope.kind === "session" && scope.provider !== GEMINI) return [];
      const settingsNow = await loadSettings().catch(() => null);
      if (settingsNow?.providerMode === "claude-only") return [];
      return [{ key: "active", label: "Antigravity", provider: GEMINI, input: {} }];
    },
    async fetch() {
      const settingsNow = await loadSettings();
      if (settingsNow.providerMode === "claude-only") {
        return { status: "error", error: "Antigravity is disabled (claude-only mode)" };
      }
      if (!guard.authBlocked && guard.geminiStale(settingsNow, nowDate())) {
        await pollGemini(settingsNow);
      }
      const usage = guard.gemini;
      if (!usage) {
        return { status: "error", error: "No Antigravity usage data yet" };
      }
      if (usage.error && usage.fiveHourPct === null && usage.weeklyPct === null) {
        return { status: "error", error: usage.error };
      }
      return {
        status: "available",
        ...(usage.fetchedAt ? { observedAt: usage.fetchedAt } : {}),
        windows: [
          windowFromUsedPct({
            id: "five_hour",
            label: "5-hour",
            shortLabel: "5h",
            summary: true,
            utilizationPct: usage.fiveHourPct,
            durationSeconds: 5 * 3600,
            resetsAt: usage.fiveHourResetsAt ?? null,
          }),
          windowFromUsedPct({
            id: "weekly",
            label: "Weekly",
            shortLabel: "wk",
            summary: true,
            utilizationPct: usage.weeklyPct,
            durationSeconds: 7 * 86400,
            resetsAt: usage.weeklyResetsAt ?? null,
          }),
        ],
      };
    },
  });
}
