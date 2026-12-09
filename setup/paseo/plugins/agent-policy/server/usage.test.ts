import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUTH_ERROR_MESSAGE,
  collectPaceAlerts,
  collectSwitchHints,
  detectThirdPartyIncrease,
  evaluateMonthlyPace,
  isAuthFailureText,
  isLimitMessage,
  parseAgyReport,
  parseOpenCodeGoUsage,
} from "./usage.ts";
import type { Usage } from "./policy.ts";

const SAMPLE_USAGE = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.93, reset_time: "2026-12-08T13:28:05Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.999, reset_time: "2026-12-02T22:57:52Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-04T17:24:57Z" },
            { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
          ],
        },
      ],
    },
  },
});

test("parses agy usage sample into gemini and thirdParty", () => {
  const report = parseAgyReport(SAMPLE_USAGE, "2026-12-02T19:00:00Z");
  assert.equal(report.authError, false);
  assert.equal(report.gemini.weeklyPct, 7);
  assert.equal(report.gemini.fiveHourPct, 0.1);
  assert.equal(report.gemini.weeklyResetsAt, "2026-12-08T13:28:05Z");
  assert.equal(report.gemini.fiveHourResetsAt, "2026-12-02T22:57:52Z");
  assert.deepEqual(report.thirdParty, { fiveHourPct: 0, weeklyPct: 50 });
});

test("never treats SUCCESS with usage groups as auth failure, but checks response/error without groups", () => {
  const withGroups = JSON.stringify({
    status: "SUCCESS",
    response: "login",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-02T22:57:52Z" }],
          },
        ],
      },
    },
  });
  const okReport = parseAgyReport(withGroups, "2026-12-02T19:00:00Z");
  assert.equal(okReport.authError, false);
  assert.equal(okReport.gemini.fiveHourPct, 50);

  const noGroupsAuth = parseAgyReport('{"status":"SUCCESS","response":"Please sign in first"}', "2026-12-02T19:00:00Z");
  assert.equal(noGroupsAuth.authError, true);
  assert.equal(noGroupsAuth.gemini.error, AUTH_ERROR_MESSAGE);
});

test("flags non-SUCCESS and auth failure text with sign-in message", () => {
  const nonSuccess = parseAgyReport('{"status":"FAILED","error":"token expired"}', "2026-12-02T19:00:00Z");
  assert.equal(nonSuccess.authError, true);
  assert.equal(nonSuccess.gemini.error, AUTH_ERROR_MESSAGE);
  assert.equal(nonSuccess.thirdParty, null);

  const network = parseAgyReport('{"status":"FAILED","error":"network unreachable"}', "2026-12-02T19:00:00Z");
  assert.equal(network.authError, false);
  assert.match(network.gemini.error ?? "", /network unreachable/);

  for (const text of [
    "User is not logged in",
    "Please sign in to continue",
    "Run /login first",
    "Account is not eligible",
    "Authentication required",
    "Open https://accounts.google.com/o/oauth2/auth",
  ]) {
    assert.ok(isAuthFailureText(text), text);
    const parsed = parseAgyReport(text, "2026-12-02T19:00:00Z");
    assert.equal(parsed.authError, true);
    assert.equal(parsed.gemini.error, AUTH_ERROR_MESSAGE);
  }
});

test("switch hint fires once per reset window, skips resetsAt fallback, and clears when below threshold", () => {
  const sent = new Set<string>();
  const base: Usage = {
    fiveHourPct: 86,
    weeklyPct: 20,
    resetsAt: "2026-12-08T13:28:05Z",
    fiveHourResetsAt: null,
    weeklyResetsAt: "2026-12-08T13:28:05Z",
    fetchedAt: "2026-12-02T19:00:00Z",
    estimate: false,
    limitUntil: null,
    error: null,
  };

  // Without fiveHourResetsAt, key must use "unknown" rather than falling back to usage.resetsAt.
  const first = collectSwitchHints(base, 85, sent);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, "5h");
  assert.equal(first[0].resetsAt, null);
  assert.equal(first[0].key, "switch-hint:5h:unknown");

  const repeat = collectSwitchHints({ ...base, fiveHourPct: 92 }, 85, sent);
  assert.equal(repeat.length, 0);

  // Dropping below threshold deletes the sent key so rising again fires a hint.
  const below = collectSwitchHints({ ...base, fiveHourPct: 80 }, 85, sent);
  assert.equal(below.length, 0);
  assert.equal(sent.has("switch-hint:5h:unknown"), false);

  const risenAgain = collectSwitchHints({ ...base, fiveHourPct: 87 }, 85, sent);
  assert.equal(risenAgain.length, 1);

  const nextWindow = collectSwitchHints(
    { ...base, fiveHourResetsAt: "2026-12-03T03:57:52Z" },
    85,
    sent,
  );
  assert.equal(nextWindow.length, 1);
  assert.match(nextWindow[0].key, /2026-12-03T03:57:52Z/);

  const errored = collectSwitchHints({ ...base, weeklyPct: 90, error: AUTH_ERROR_MESSAGE }, 85, sent);
  assert.equal(errored.length, 0);
});

test("3p alarm fires only on increase after a previous poll", () => {
  assert.equal(detectThirdPartyIncrease(null, { fiveHourPct: 0, weeklyPct: 50 }), null);
  assert.equal(detectThirdPartyIncrease({ fiveHourPct: 0, weeklyPct: 50 }, { fiveHourPct: 0, weeklyPct: 50 }), null);
  assert.equal(detectThirdPartyIncrease({ fiveHourPct: 10, weeklyPct: 50 }, { fiveHourPct: 0, weeklyPct: 50 }), null);

  const weeklyUp = detectThirdPartyIncrease({ fiveHourPct: 0, weeklyPct: 50 }, { fiveHourPct: 0, weeklyPct: 55 });
  assert.match(weeklyUp ?? "", /weekly 50% -> 55%/);

  const fiveHourUp = detectThirdPartyIncrease({ fiveHourPct: 0, weeklyPct: 50 }, { fiveHourPct: 5, weeklyPct: 50 });
  assert.match(fiveHourUp ?? "", /5h 0% -> 5%/);
});

test("pace alert fires once per day when weekly usage exceeds even pace + margin", () => {
  const DAY = 86_400_000;
  const resetsAt = "2026-12-08T00:00:00Z";
  const resetMs = Date.parse(resetsAt);
  const day2Ms = resetMs - 5 * DAY;
  const base: Usage = {
    fiveHourPct: 10,
    weeklyPct: 40,
    resetsAt,
    fiveHourResetsAt: null,
    weeklyResetsAt: resetsAt,
    fetchedAt: "2026-12-03T00:00:00Z",
    estimate: false,
    limitUntil: null,
    error: null,
  };
  const sent = new Set<string>();

  // Below pace (40% <= ~28.57% + 15%): no alert.
  assert.deepEqual(collectPaceAlerts(base, 15, sent, day2Ms), []);

  // Above pace (45% > ~28.57% + 15%): one alert with expectedPct.
  const first = collectPaceAlerts({ ...base, weeklyPct: 45 }, 15, sent, day2Ms);
  assert.equal(first.length, 1);
  assert.equal(first[0].key, `pace:${resetsAt}:2`);
  assert.equal(first[0].usedPct, 45);
  assert.ok(Math.abs(first[0].expectedPct - (2 / 7) * 100) < 1e-9);
  assert.equal(first[0].resetsAt, resetsAt);

  // Same day again: suppressed.
  assert.deepEqual(collectPaceAlerts({ ...base, weeklyPct: 50 }, 15, sent, day2Ms + 3600_000), []);

  // Next day (day 3, expected ~42.86% + 15% = ~57.86%): new alert.
  const day3 = collectPaceAlerts({ ...base, weeklyPct: 60 }, 15, sent, resetMs - 4 * DAY);
  assert.equal(day3.length, 1);
  assert.equal(day3[0].key, `pace:${resetsAt}:3`);

  // New weeklyResetsAt: new key.
  const nextWeekResetsAt = "2026-12-15T00:00:00Z";
  const nextWeekMs = Date.parse(nextWeekResetsAt) - 5 * DAY;
  const nextWeek = collectPaceAlerts(
    { ...base, weeklyPct: 50, resetsAt: nextWeekResetsAt, weeklyResetsAt: nextWeekResetsAt },
    15,
    sent,
    nextWeekMs,
  );
  assert.equal(nextWeek.length, 1);
  assert.equal(nextWeek[0].key, `pace:${nextWeekResetsAt}:2`);

  // marginPct 0 disables the alert.
  assert.deepEqual(collectPaceAlerts({ ...base, weeklyPct: 90 }, 0, new Set(), day2Ms), []);

  // weeklyResetsAt null -> none.
  assert.deepEqual(collectPaceAlerts({ ...base, weeklyPct: 90, weeklyResetsAt: null }, 15, new Set(), day2Ms), []);

  // usage.error -> none.
  assert.deepEqual(collectPaceAlerts({ ...base, weeklyPct: 90, error: AUTH_ERROR_MESSAGE }, 15, new Set(), day2Ms), []);

  // Unparseable reset time -> none.
  assert.deepEqual(collectPaceAlerts({ ...base, weeklyPct: 90, weeklyResetsAt: "soon" }, 15, new Set(), day2Ms), []);

  // Reset time already passed -> expected pace is 100 %, so no alert.
  assert.deepEqual(collectPaceAlerts({ ...base, weeklyPct: 99 }, 15, new Set(), resetMs + DAY), []);

  // Reset more than 7 days ahead -> elapsed clamps to 0, so expected pace is 0 %.
  const early = collectPaceAlerts({ ...base, weeklyPct: 20 }, 15, new Set(), resetMs - 8 * DAY);
  assert.equal(early.length, 1);
  assert.equal(early[0].expectedPct, 0);
  assert.equal(early[0].key, `pace:${resetsAt}:0`);
});

test("parseOpenCodeGoUsage parses rolling, weekly, and monthly windows and error payloads", () => {
  const fetchedAt = "2026-11-21T12:00:00.000Z";
  const parsed = parseOpenCodeGoUsage(
    JSON.stringify({
      usage: {
        rolling: { status: "ok", percent: 30, resetsAt: "2026-11-21T15:00:00.000Z" },
        weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-23T00:00:00.000Z" },
        monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
      },
    }),
    fetchedAt,
  );
  assert.equal(parsed.error, null);
  assert.equal(parsed.estimate, false);
  assert.equal(parsed.fiveHourPct, 30);
  assert.equal(parsed.fiveHourResetsAt, "2026-11-21T15:00:00.000Z");
  assert.equal(parsed.weeklyPct, 100);
  assert.equal(parsed.weeklyResetsAt, "2026-11-23T00:00:00.000Z");
  assert.equal(parsed.monthlyPct, 50);
  assert.equal(parsed.monthlyResetsAt, "2026-12-01T00:00:00.000Z");
  assert.equal(parsed.resetsAt, "2026-11-23T00:00:00.000Z");

  const rateLimitedLowPct = parseOpenCodeGoUsage(
    JSON.stringify({
      usage: {
        rolling: { status: "rate-limited", percent: 80, resetsAt: "2026-11-21T15:00:00.000Z" },
        weekly: { status: "ok", percent: 20, resetsAt: "2026-11-23T00:00:00.000Z" },
        monthly: { status: "ok", percent: 10, resetsAt: "2026-12-01T00:00:00.000Z" },
      },
    }),
    fetchedAt,
  );
  assert.equal(rateLimitedLowPct.fiveHourPct, 100);

  const entitlement = parseOpenCodeGoUsage(
    JSON.stringify({ type: "error", error: { type: "EntitlementError", message: "Secret upstream detail" } }),
    fetchedAt,
  );
  assert.equal(entitlement.error, "OpenCode Go usage unavailable");
  assert.doesNotMatch(entitlement.error ?? "", /Secret upstream detail/);
  assert.equal(entitlement.fiveHourPct, null);

  const invalid = parseOpenCodeGoUsage("not-json", fetchedAt);
  assert.match(invalid.error ?? "", /no JSON/);

  assert.equal(isLimitMessage("opencode", "OpenCode Go 5-hour allowance reached"), true);
  assert.equal(isLimitMessage("opencode", "weekly limit exhausted"), true);
  assert.equal(isLimitMessage("opencode", "HTTP 429 rate-limit: retry in 2s"), false);
  assert.equal(isLimitMessage("opencode", "model unavailable"), false);
  assert.equal(isLimitMessage("opencode", "OpenCode Go subscription required."), false);
});

test("evaluateMonthlyPace compares monthlyPct against elapsed month + marginPct", () => {
  // Midpoint of 31-day December (15.5 days elapsed -> 50% of month).
  const midDec = Date.parse("2026-12-16T12:00:00.000Z");
  const usageAt60 = parseOpenCodeGoUsage(
    JSON.stringify({
      usage: { monthly: { status: "ok", percent: 60, resetsAt: "2027-01-01T00:00:00.000Z" } },
    }),
    "2026-12-16T12:00:00.000Z",
  );
  const atBoundary = evaluateMonthlyPace(usageAt60, 10, midDec);
  assert.ok(atBoundary);
  assert.equal(atBoundary.elapsedPct, 50);
  assert.equal(atBoundary.over, false);

  const usageAt61 = parseOpenCodeGoUsage(
    JSON.stringify({
      usage: { monthly: { status: "ok", percent: 61, resetsAt: "2027-01-01T00:00:00.000Z" } },
    }),
    "2026-12-16T12:00:00.000Z",
  );
  const over = evaluateMonthlyPace(usageAt61, 10, midDec);
  assert.ok(over);
  assert.equal(over.over, true);

  // Without monthlyResetsAt, falls back to UTC calendar month.
  const withoutReset = { ...usageAt61, monthlyResetsAt: null };
  assert.equal(evaluateMonthlyPace(withoutReset, 10, midDec)?.over, true);

  // Errored, missing, or stale usage returns null.
  assert.equal(evaluateMonthlyPace(undefined, 10, midDec), null);
  assert.equal(evaluateMonthlyPace({ ...usageAt61, error: "failed" }, 10, midDec), null);
  assert.equal(
    evaluateMonthlyPace({ ...usageAt61, monthlyResetsAt: "2026-12-01T00:00:00.000Z" }, 10, midDec),
    null,
  );
});
