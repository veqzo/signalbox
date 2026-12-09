import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { EventLog, RoutingLabels } from "./event-log.ts";
import { policySettings, type Guard, type Settings } from "./guard.ts";
import type { Alert, Notifier } from "./notify.ts";
import {
  CLAUDE,
  DEFAULT_OPENCODE_CAPS,
  GEMINI,
  OPENCODE,
  capCheck,
  isFreshNumbers,
  pollWindowMs,
  type Caps,
  type Usage,
} from "./policy.ts";
import { collectPaceAlerts, collectSwitchHints, detectThirdPartyIncrease } from "./usage.ts";

export interface UsagePollerDeps {
  readonly guard: Guard;
  readonly eventLog: EventLog;
  readonly notifier: Notifier;
  readonly notify: (alert: Alert) => void;
  readonly clock: () => number;
  readonly nowDate: () => Date;
  readonly agentLabels: ReadonlyMap<string, RoutingLabels>;
  readonly providerNames: Readonly<Record<string, string>>;
  readonly isDisposed: () => boolean;
  readonly getLastPaseo: () => PluginHandlerContext["paseo"] | null;
}

/** Coordinates usage polling, cap-state event logging, and cap/pace notifications. */
export function createUsagePoller(deps: UsagePollerDeps) {
  const { guard, eventLog, notifier, notify, clock, nowDate, agentLabels, providerNames, isDisposed, getLastPaseo } =
    deps;
  const lastCapState = new Map<string, string | null>();

  const openCodeUsageSnapshot = () =>
    guard.opencodeGo
      ? {
          fiveHourPct: guard.opencodeGo.fiveHourPct,
          weeklyPct: guard.opencodeGo.weeklyPct,
          monthlyPct: guard.opencodeGo.monthlyPct ?? null,
        }
      : undefined;

  const announceProviderCap = (
    provider: typeof GEMINI | typeof CLAUDE | typeof OPENCODE,
    usage: Usage | undefined,
    caps: Caps,
    values: Settings,
    now: Date,
    agentId?: string,
  ) => {
    const maxAgeMs = pollWindowMs(values.pollSeconds);
    const status = capCheck(usage, caps, now, maxAgeMs, {
      keepCappedUntilReset: provider === OPENCODE,
    });
    const nextCapReason = status ? status.reason : null;
    const prevCapReason = lastCapState.get(provider);
    if (
      (prevCapReason !== undefined && prevCapReason !== nextCapReason) ||
      (prevCapReason === undefined && nextCapReason !== null)
    ) {
      lastCapState.set(provider, nextCapReason);
      eventLog.write({
        type: "usage",
        ...(agentId ? { agentId } : {}),
        ...(agentId && agentLabels.get(agentId) ? { labels: agentLabels.get(agentId) } : {}),
        provider,
        capChange: true,
        capped: status !== null,
        ...(status ? { reason: status.reason } : {}),
      });
    } else if (prevCapReason === undefined) {
      lastCapState.set(provider, nextCapReason);
    }
    if (status) {
      const other = provider === GEMINI ? CLAUDE : GEMINI;
      const singleProvider = values.providerMode !== "auto" || provider === OPENCODE;
      const resetIso = status.resetsAtMs !== null ? new Date(status.resetsAtMs).toISOString() : null;
      const resetNote = resetIso ? ` Resets at ${resetIso}.` : "";
      const limitUntil = singleProvider ? resetIso : usage?.limitUntil;
      const summary =
        status.reason === "limit message" && limitUntil
          ? `Capped until about ${limitUntil}.`
          : `${status.reason}.${singleProvider ? resetNote : ""}`;
      const action =
        provider === OPENCODE
          ? "New OpenCode Go assignments are blocked."
          : values.providerMode !== "auto"
            ? `New starts are blocked (${values.providerMode}).`
            : `New ${providerNames[provider]} agents fall back to ${providerNames[other]}.`;
      const body = `${summary} ${action}`;
      void notifier.cap(
        {
          provider,
          title: `${providerNames[provider]} is over its cap`,
          body,
          resetsAtMs: status.resetsAtMs,
          priority: 4,
          tags: status.reason === "limit message" ? ["rotating_light"] : ["warning"],
          ...(agentId ? { agentId } : {}),
        },
        values.ntfy,
      );
      return;
    }
    const fresh = Boolean(
      usage &&
        !usage.error &&
        !usage.estimate &&
        (usage.fiveHourPct !== null || usage.weeklyPct !== null || (usage.monthlyPct ?? null) !== null) &&
        isFreshNumbers(usage, now.getTime(), maxAgeMs),
    );
    notifier.syncCap(provider, fresh);
  };

  /** Sends one cap alert per provider per capped period, shared by poll, limit message, and agent paths. */
  const announceCaps = (
    values: Settings,
    source?: { provider: typeof GEMINI | typeof CLAUDE | typeof OPENCODE; agentId?: string },
  ) => {
    if (isDisposed()) return;
    const now = nowDate();
    const policy = policySettings(values);
    const { gemini, claude, opencodeGo } = guard.snapshot(values, now);
    if (values.providerMode !== "claude-only") {
      announceProviderCap(
        GEMINI,
        gemini,
        policy.caps.gemini,
        values,
        now,
        source?.provider === GEMINI ? source.agentId : undefined,
      );
    }
    if (values.providerMode !== "antigravity-only") {
      announceProviderCap(
        CLAUDE,
        claude,
        policy.caps.claude,
        values,
        now,
        source?.provider === CLAUDE ? source.agentId : undefined,
      );
    }
    announceProviderCap(
      OPENCODE,
      opencodeGo,
      policy.caps.opencode ?? DEFAULT_OPENCODE_CAPS,
      values,
      now,
      source?.provider === OPENCODE ? source.agentId : undefined,
    );
  };

  const pollProviderLogged = async (
    provider: typeof CLAUDE | typeof OPENCODE,
    poll: () => Promise<unknown>,
    readUsage: () => Usage | undefined,
    includeMonthly = false,
  ) => {
    await poll();
    const usage = readUsage();
    eventLog.write({
      type: "usage",
      provider,
      fiveHourPct: usage?.fiveHourPct ?? null,
      weeklyPct: usage?.weeklyPct ?? null,
      ...(includeMonthly ? { monthlyPct: usage?.monthlyPct ?? null } : {}),
      ...(usage?.error ? { error: usage.error } : {}),
    });
  };

  const pollClaudeLogged = (paseo: PluginHandlerContext["paseo"]) =>
    pollProviderLogged(CLAUDE, () => guard.pollClaude(paseo), () => guard.claude);

  const pollOpenCodeGoLogged = () =>
    pollProviderLogged(OPENCODE, () => guard.pollOpenCodeGo(), () => guard.opencodeGo, true);

  const pollGemini = async (values: Settings, options?: { manual?: boolean }) => {
    const report = await guard.pollGemini(values, options);
    eventLog.write({
      type: "usage",
      provider: GEMINI,
      fiveHourPct: report.gemini.fiveHourPct,
      weeklyPct: report.gemini.weeklyPct,
      ...(report.gemini.error ? { error: report.gemini.error } : {}),
      authBlocked: report.authError,
    });
    if (report.authError) {
      return report;
    }
    if (report.gemini.error === null) {
      for (const hint of collectSwitchHints(guard.gemini, values.switchHintPct, guard.sentSwitchHints)) {
        notify({
          title: "Google account near limit",
          body: "Consider switching: run /logout and /login in agy.",
          key: hint.key,
          cooldownMs: 0,
          priority: 3,
          tags: ["warning"],
        });
      }
      for (const alert of collectPaceAlerts(guard.gemini, values.paceMarginPct, guard.sentPaceAlerts, clock())) {
        notify({
          title: "Gemini ahead of weekly pace",
          body: `Gemini week at ${Math.round(alert.usedPct)}% vs ${Math.round(alert.expectedPct)}% expected. Let builds wait or use implementer-claude.`,
          key: alert.key,
          cooldownMs: 0,
          priority: 3,
          tags: ["warning"],
        });
      }
      const increase = detectThirdPartyIncrease(guard.lastSuccessfulThirdParty, report.thirdParty);
      if (increase) {
        notify({
          title: "Antigravity used Claude/GPT quota",
          body: `Third-party quota increased (${increase}).`,
          key: `third-party:${report.gemini.fetchedAt ?? clock()}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["rotating_light"],
        });
      }
      guard.lastSuccessfulThirdParty = report.thirdParty;
    }
    announceCaps(values);
    return report;
  };

  const pollAll = async (values: Settings) => {
    const now = nowDate();
    const lastPaseo = getLastPaseo();
    const shouldPollGemini =
      values.providerMode !== "claude-only" && (!guard.authBlocked || guard.canRecheckAuthOnTimer(values, now));
    const shouldPollClaude = values.providerMode !== "antigravity-only" && Boolean(lastPaseo);
    await Promise.all([
      shouldPollGemini ? pollGemini(values) : undefined,
      shouldPollClaude && lastPaseo ? pollClaudeLogged(lastPaseo) : undefined,
      pollOpenCodeGoLogged(),
    ]);
    announceCaps(values);
  };

  return {
    openCodeUsageSnapshot,
    announceCaps,
    pollClaudeLogged,
    pollOpenCodeGoLogged,
    pollGemini,
    pollAll,
  };
}
