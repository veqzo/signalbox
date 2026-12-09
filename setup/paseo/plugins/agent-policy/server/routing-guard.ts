// Pure routing guard for implementer launches. No I/O, no SDK imports, so `node --test`
// runs it directly with type stripping.

import type { Role } from "./roles.ts";

export const ROUTING_LABEL_META = "routing.label";
export const ROUTING_REASON_META = "routing.reason";

const LABEL_TO_PROFILE: Readonly<Record<string, string>> = {
  "route:fast": "implementer-fast",
  "route:standard": "implementer-standard",
  "route:complex": "implementer",
};

const ALLOWED_ESCALATIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  "route:fast": new Set(["implementer-standard", "implementer"]),
  "route:standard": new Set(["implementer"]),
};

const HANDOFF_PROFILES = new Set(["implementer", "implementer-claude"]);

export interface RoutingGuardInput {
  readonly role: Role;
  readonly profileId: string | null;
  readonly labels: Readonly<Record<string, string>> | undefined;
  readonly isPendingHandoff: boolean;
  readonly opencodeMonthlyPace?: {
    readonly over: boolean;
    readonly monthlyPct: number;
    readonly elapsedPct: number;
    readonly marginPct: number;
  } | null;
}

export type RoutingGuardResult =
  | { readonly ok: true; readonly reason?: string }
  | { readonly ok: false; readonly error: string };

/** Validates an implementer launch against `routing.label` and allowed exceptions. */
export function checkRoutingGuard(input: RoutingGuardInput): RoutingGuardResult {
  if (input.role !== "implementer") return { ok: true };
  if (input.isPendingHandoff) return { ok: true, reason: "usage-handoff" };

  const rawLabel = input.labels?.[ROUTING_LABEL_META];
  const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
  if (!label) {
    return {
      ok: false,
      error:
        'agent-policy: implementer launches require a "routing.label" label (route:fast, route:standard, or route:complex).',
    };
  }

  const rawReason = input.labels?.[ROUTING_REASON_META];
  const reason = typeof rawReason === "string" ? rawReason.trim() : "";

  if (label === "none") {
    if (input.profileId === "implementer" && reason === "no-label") {
      return { ok: true, reason: "no-label" };
    }
    return {
      ok: false,
      error:
        'agent-policy: routing.label "none" requires profile "implementer" and routing.reason="no-label".',
    };
  }

  const expectedProfile = LABEL_TO_PROFILE[label];
  if (!expectedProfile) {
    return {
      ok: false,
      error: `agent-policy: unknown routing.label "${label}" (expected route:fast, route:standard, or route:complex).`,
    };
  }

  if (input.profileId === "implementer-hard") {
    if (reason === "blocker") {
      return { ok: true, reason: "blocker" };
    }
    return {
      ok: false,
      error: `agent-policy: profile "implementer-hard" is escalation-only after a concrete blocker (set routing.reason="blocker"); expected profile for "${label}" is "${expectedProfile}".`,
    };
  }

  if (
    label === "route:standard" &&
    input.profileId === "implementer-standard" &&
    input.opencodeMonthlyPace?.over
  ) {
    const { monthlyPct, elapsedPct, marginPct } = input.opencodeMonthlyPace;
    return {
      ok: false,
      error: `agent-policy: OpenCode monthly usage (${Math.round(monthlyPct)}%) is more than ${marginPct} points above elapsed month (${Math.round(elapsedPct)}%); relaunch on "implementer" with label routing.reason="budget-downgrade".`,
    };
  }

  if (input.profileId === expectedProfile) {
    return { ok: true };
  }

  if (reason === "escalated" && input.profileId && ALLOWED_ESCALATIONS[label]?.has(input.profileId)) {
    return { ok: true, reason: "escalated" };
  }
  if (reason === "budget-downgrade" && label === "route:standard" && input.profileId === "implementer") {
    return { ok: true, reason: "budget-downgrade" };
  }
  if (reason === "usage-handoff" && input.profileId && HANDOFF_PROFILES.has(input.profileId)) {
    return { ok: true, reason: "usage-handoff" };
  }

  return {
    ok: false,
    error: `agent-policy: profile "${input.profileId ?? "unknown"}" does not match "${label}" (expected profile "${expectedProfile}").`,
  };
}
