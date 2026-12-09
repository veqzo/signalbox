import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateSettings } from "./migrate.ts";
import { DEFAULT_CLAUDE_BY_ROLE, DEFAULT_HANDOFF, guardSettings } from "./settings.ts";

test("migrates v2 settings to v3 by dropping accounts and activeAccount without mutating input", () => {
  const input = {
    activeAccount: "a",
    accounts: [
      { id: "a", label: "Google A", home: "~" },
      { id: "b", label: "Google B", home: "~/.agy-homes/b" },
    ],
    caps: { gemini: { fiveHourPct: 80, weeklyPct: 85 }, claude: { fiveHourPct: 75, weeklyPct: 70 } },
    fallback: { enabled: false, claudeModel: "claude-sonnet-5-5", geminiModel: "gemini-4-hydrogen" },
    ntfy: { enabled: true, url: "https://ntfy.example.com", topic: "alerts" },
    pollSeconds: 300,
    geminiUsageGroups: "gemini",
  };
  const snapshot = structuredClone(input);

  const migrated = migrateSettings(input, 2) as Record<string, unknown>;

  assert.deepEqual(input, snapshot);
  assert.notEqual(migrated, input);
  assert.equal("accounts" in migrated, false);
  assert.equal("activeAccount" in migrated, false);
  assert.deepEqual(migrated.caps, input.caps);
  assert.deepEqual(migrated.fallback, input.fallback);
  assert.deepEqual(migrated.ntfy, input.ntfy);
  assert.equal(migrated.pollSeconds, 300);
  assert.equal(migrated.geminiUsageGroups, "gemini");
});

test("copies active account custom caps to caps.gemini only if caps.gemini was not set", () => {
  const copied = migrateSettings(
    {
      activeAccount: "b",
      accounts: [
        { id: "a", label: "A", home: "~", caps: { fiveHourPct: 50, weeklyPct: 60 } },
        { id: "b", label: "B", home: "~/.agy-homes/b", caps: { fiveHourPct: 70, weeklyPct: 75 } },
      ],
      caps: { claude: { fiveHourPct: 85, weeklyPct: 80 } },
    },
    2,
  ) as { caps: Record<string, unknown> };
  assert.deepEqual(copied.caps, {
    claude: { fiveHourPct: 85, weeklyPct: 80 },
    gemini: { fiveHourPct: 70, weeklyPct: 75 },
  });

  const keptExisting = migrateSettings(
    {
      activeAccount: "b",
      accounts: [{ id: "b", label: "B", home: "~/.agy-homes/b", caps: { fiveHourPct: 70, weeklyPct: 75 } }],
      caps: { gemini: { fiveHourPct: 90, weeklyPct: 90 }, claude: { fiveHourPct: 85, weeklyPct: 80 } },
    },
    2,
  ) as { caps: Record<string, unknown> };
  assert.deepEqual(keptExisting.caps.gemini, { fiveHourPct: 90, weeklyPct: 90 });
});

test("migrates v1 and v0 settings to v3 by dropping accounts and activeAccount", () => {
  const v1 = migrateSettings(
    {
      activeAccount: "b",
      accounts: [{ id: "b", label: "Google B", home: "~/.gemini/antigravity-cli-b" }],
      pollSeconds: 600,
    },
    1,
  ) as Record<string, unknown>;
  assert.deepEqual(v1, { pollSeconds: 600 });

  const v0 = migrateSettings({ activeAccount: "a", pollSeconds: 120 }, 0) as Record<string, unknown>;
  assert.deepEqual(v0, { pollSeconds: 120 });
});

test("leaves v3+ and non-objects unchanged", () => {
  const v3 = { activeAccount: "a", accounts: [], pollSeconds: 600 };
  assert.equal(migrateSettings(v3, 3), v3);
  assert.equal(migrateSettings(null, 2), null);
  assert.equal(migrateSettings("bad", 2), "bad");
  assert.deepEqual(migrateSettings([1, 2], 2), [1, 2]);
});

test("migrated settings parsed through guardSettings.schema receive default handoff config", () => {
  const migratedV2 = migrateSettings(
    {
      activeAccount: "a",
      accounts: [{ id: "a", label: "Google A", home: "~" }],
      pollSeconds: 300,
    },
    2,
  );
  const parsed = guardSettings.schema.parse(migratedV2);
  assert.equal(parsed.handoff.enabled, false);
  assert.equal(parsed.handoff.claudeProfile, DEFAULT_HANDOFF.claudeProfile);
  assert.equal(parsed.handoff.geminiProfile, DEFAULT_HANDOFF.geminiProfile);
  assert.equal(parsed.handoff.claudeModel, undefined);
  assert.equal(parsed.handoff.geminiModel, undefined);
});

test("old settings without fallback.claudeByRole parse with default role map", () => {
  const withoutMap = guardSettings.schema.parse({
    fallback: {
      enabled: false,
      claudeModel: "claude-sonnet-5-5",
      geminiModel: "gemini-4-hydrogen",
    },
  });
  assert.deepEqual(withoutMap.fallback.claudeByRole, DEFAULT_CLAUDE_BY_ROLE);

  const empty = guardSettings.schema.parse({});
  assert.deepEqual(empty.fallback.claudeByRole, DEFAULT_CLAUDE_BY_ROLE);
});

test("old settings without providerMode load as auto", () => {
  const migratedV2 = migrateSettings(
    {
      activeAccount: "a",
      accounts: [{ id: "a", label: "Google A", home: "~" }],
      pollSeconds: 300,
    },
    2,
  );
  const parsedV2 = guardSettings.schema.parse(migratedV2);
  assert.equal(parsedV2.providerMode, "auto");

  const parsedEmpty = guardSettings.schema.parse({});
  assert.equal(parsedEmpty.providerMode, "auto");
});

test("migrated v3 settings receive default opencodePaceMarginPct of 10", () => {
  assert.equal(guardSettings.version, 4);
  const v3 = { pollSeconds: 300, paceMarginPct: 15 };
  const migrated = migrateSettings(v3, 3);
  const parsed = guardSettings.schema.parse(migrated);
  assert.equal(parsed.opencodePaceMarginPct, 10);
});
