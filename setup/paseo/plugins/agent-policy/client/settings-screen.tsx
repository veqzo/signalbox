import { useCallback, useEffect, useMemo, useState } from "react";
import { Text } from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { guardSettings, type ProviderMode } from "../shared/settings.ts";
import {
  readHandoffOptions,
  readStatus,
  refreshStatus,
  sendTest,
  type GuardStatus,
  type HandoffModelOption,
  type HandoffOptions,
  type HandoffProfileOption,
} from "../shared/rpc.ts";

type Ready = Extract<SettingsState<typeof guardSettings.schema>, { status: "ready" }>;
type UsageView = GuardStatus["claude"]["usage"];
type ThirdPartyView = GuardStatus["gemini"]["thirdParty"];

function pct(value: number | null): string {
  return value === null ? "?" : `${Math.round(value)}%`;
}

function describe(usage: UsageView, over: string | null): string {
  if (!usage) return "No data yet";
  if (usage.error && usage.fiveHourPct === null && usage.weeklyPct === null) {
    return /sign in/i.test(usage.error)
      ? "Run AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy, then /login, then Refresh."
      : "Usage check failed; retrying on next poll.";
  }
  const parts = [`5h ${pct(usage.fiveHourPct)}`, `week ${pct(usage.weeklyPct)}`];
  if (usage.resetsAt) parts.push(`resets ${new Date(usage.resetsAt).toLocaleString()}`);
  if (usage.estimate) parts.push("estimate");
  if (over) parts.push(`OVER CAP: ${over}`);
  return parts.join(" · ");
}

function describeThirdParty(thirdParty: ThirdPartyView): string | null {
  if (!thirdParty) return null;
  if (thirdParty.fiveHourPct === null && thirdParty.weeklyPct === null) return null;
  return `5h ${pct(thirdParty.fiveHourPct)} · week ${pct(thirdParty.weeklyPct)}`;
}

function parseIntInRange(text: string, min: number, max: number): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function parseModels(text: string): string[] | null {
  const list = text
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

function useStatus() {
  const read = useRpc(readStatus);
  const refresh = useRpc(refreshStatus);
  const [status, setStatus] = useState<GuardStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(async (call: typeof read) => {
    setBusy(true);
    try {
      setStatus(await call({}));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Status request failed");
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    read({})
      .then((next) => active && setStatus(next))
      .catch((cause: unknown) => active && setError(cause instanceof Error ? cause.message : "Status request failed"));
    return () => {
      active = false;
    };
  }, [read]);

  return { status, error, busy, refresh: useCallback(() => void run(refresh), [run, refresh]) };
}

function StatusSection() {
  const { status, error, busy, refresh } = useStatus();
  const geminiUsage = status?.gemini.usage ?? null;
  const geminiError = geminiUsage?.error ?? null;
  const thirdPartyHint = status ? describeThirdParty(status.gemini.thirdParty) : null;
  const claudeUsage = status?.claude.usage ?? null;
  const claudeError =
    claudeUsage?.error && claudeUsage.fiveHourPct === null && claudeUsage.weeklyPct === null ? claudeUsage.error : null;

  return (
    <SettingsSection title="Usage">
      <SettingsCard>
        {status ? (
          <SettingsRow
            label="Antigravity (Gemini)"
            hint={describe(geminiUsage, status.gemini.over)}
            error={geminiError}
          />
        ) : null}
        {thirdPartyHint ? <SettingsRow label="Antigravity (Claude/GPT)" hint={thirdPartyHint} /> : null}
        {status ? (
          <SettingsRow
            label="Claude"
            hint={describe(claudeUsage, status.claude.over)}
            error={claudeError}
          />
        ) : null}
        <SettingsAction
          label="Usage reports"
          hint="Single host agy account and Paseo usage. Old values are marked as estimate."
          actionLabel={busy ? "Refreshing…" : "Refresh"}
          disabled={busy}
          onPress={refresh}
          error={error}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

const PROVIDER_MODE_OPTIONS: { readonly label: string; readonly value: ProviderMode }[] = [
  { value: "auto", label: "Auto (cap-based fallback)" },
  { value: "claude-only", label: "Claude only" },
  { value: "antigravity-only", label: "Antigravity only" },
];

function CapsAndPolicySection({ settings }: { settings: Ready }) {
  const {
    providerMode,
    caps,
    fallback,
    pollSeconds,
    switchHintPct,
    paceMarginPct,
    opencodePaceMarginPct,
    geminiUsageGroups,
    geminiModels,
  } = settings.values;
  const [draft, setDraft] = useState({
    geminiFive: String(caps.gemini.fiveHourPct),
    geminiWeek: String(caps.gemini.weeklyPct),
    claudeFive: String(caps.claude.fiveHourPct),
    claudeWeek: String(caps.claude.weeklyPct),
    switchHint: String(switchHintPct),
    paceMargin: String(paceMarginPct),
    opencodePaceMargin: String(opencodePaceMarginPct),
    pollSeconds: String(pollSeconds),
    geminiUsageGroups,
    geminiModels: geminiModels.join(", "),
    geminiModel: fallback.geminiModel,
    claudeModel: fallback.claudeModel,
  });
  const [error, setError] = useState<string | null>(null);
  const field = (key: keyof typeof draft) => (text: string) => setDraft((current) => ({ ...current, [key]: text }));

  const save = useCallback(async () => {
    const geminiFive = parseIntInRange(draft.geminiFive, 1, 100);
    const geminiWeek = parseIntInRange(draft.geminiWeek, 1, 100);
    const claudeFive = parseIntInRange(draft.claudeFive, 1, 100);
    const claudeWeek = parseIntInRange(draft.claudeWeek, 1, 100);
    const switchHint = parseIntInRange(draft.switchHint, 1, 100);
    const paceMargin = parseIntInRange(draft.paceMargin, 0, 100);
    const opencodePaceMargin = parseIntInRange(draft.opencodePaceMargin, 0, 100);
    const poll = parseIntInRange(draft.pollSeconds, 60, 3600);
    const models = parseModels(draft.geminiModels);
    const groups = draft.geminiUsageGroups.trim();
    const geminiModel = draft.geminiModel.trim();
    const claudeModel = draft.claudeModel.trim();

    if (
      geminiFive === null ||
      geminiWeek === null ||
      claudeFive === null ||
      claudeWeek === null ||
      switchHint === null
    ) {
      setError("Enter whole numbers from 1 to 100 for percentages.");
      return;
    }
    if (paceMargin === null) {
      setError("Enter a whole number from 0 to 100 for Gemini pace margin.");
      return;
    }
    if (opencodePaceMargin === null) {
      setError("Enter a whole number from 0 to 100 for OpenCode pace margin.");
      return;
    }
    if (poll === null) {
      setError("Poll interval must be a whole number from 60 to 3600 seconds.");
      return;
    }
    if (!models || !groups || !geminiModel || !claudeModel) {
      setError("Usage group, Gemini models, and fallback models cannot be empty.");
      return;
    }
    setError(null);
    await settings.save(
      {
        ...settings.values,
        caps: {
          ...settings.values.caps,
          gemini: { fiveHourPct: geminiFive, weeklyPct: geminiWeek },
          claude: { fiveHourPct: claudeFive, weeklyPct: claudeWeek },
        },
        switchHintPct: switchHint,
        paceMarginPct: paceMargin,
        opencodePaceMarginPct: opencodePaceMargin,
        pollSeconds: poll,
        geminiUsageGroups: groups,
        geminiModels: models,
        fallback: { ...settings.values.fallback, geminiModel, claudeModel },
      },
      settings.revision,
    );
  }, [draft, settings]);

  return (
    <SettingsSection title="Caps and routing">
      <SettingsCard>
        <SettingsSelect
          label="Provider mode"
          hint="Auto falls back between providers; single-provider modes block at the cap."
          value={providerMode}
          options={PROVIDER_MODE_OPTIONS}
          disabled={settings.saving}
          onValueChange={(value) => {
            if (value === "auto" || value === "claude-only" || value === "antigravity-only") {
              void settings.save({ ...settings.values, providerMode: value }, settings.revision);
            }
          }}
        />
        <SettingsInput label="Gemini 5h cap (%)" initialValue={draft.geminiFive} onChangeText={field("geminiFive")} />
        <SettingsInput label="Gemini weekly cap (%)" initialValue={draft.geminiWeek} onChangeText={field("geminiWeek")} />
        <SettingsInput label="Claude 5h cap (%)" initialValue={draft.claudeFive} onChangeText={field("claudeFive")} />
        <SettingsInput label="Claude weekly cap (%)" initialValue={draft.claudeWeek} onChangeText={field("claudeWeek")} />
        <SettingsInput
          label="Switch hint (%)"
          hint="Notify once per reset window when Gemini usage reaches this percentage."
          initialValue={draft.switchHint}
          onChangeText={field("switchHint")}
        />
        <SettingsInput
          label="Gemini pace margin (%)"
          hint="Notify once per day when Gemini weekly usage exceeds even pace by this percentage (0 disables)."
          initialValue={draft.paceMargin}
          onChangeText={field("paceMargin")}
        />
        <SettingsInput
          label="OpenCode pace margin (%)"
          hint="Reject route:standard on implementer-standard when OpenCode monthly usage exceeds elapsed month by more than this percentage."
          initialValue={draft.opencodePaceMargin}
          onChangeText={field("opencodePaceMargin")}
        />
        <SettingsInput
          label="Poll interval (seconds)"
          hint="60 to 3600 seconds."
          initialValue={draft.pollSeconds}
          onChangeText={field("pollSeconds")}
        />
        <SettingsInput
          label="Gemini usage groups"
          hint="Case-insensitive substring matching agy usage group names."
          initialValue={draft.geminiUsageGroups}
          onChangeText={field("geminiUsageGroups")}
        />
        <SettingsInput
          label="Allowed Gemini models"
          hint="Comma-separated list. Non-matching antigravity models are replaced."
          initialValue={draft.geminiModels}
          onChangeText={field("geminiModels")}
        />
        <SettingsInput
          label="Fallback Gemini model"
          initialValue={draft.geminiModel}
          onChangeText={field("geminiModel")}
        />
        <SettingsInput
          label="Fallback Claude model (unknown role)"
          initialValue={draft.claudeModel}
          onChangeText={field("claudeModel")}
        />
        <SettingsAction
          label="Settings apply to new agents"
          actionLabel="Save"
          disabled={settings.saving}
          onPress={() => void save()}
          error={error ?? settings.saveError}
        />
        <SettingsSwitch
          label="Fall back to the other provider"
          hint={`Antigravity > ${fallback.claudeModel}, Claude > ${fallback.geminiModel}`}
          value={fallback.enabled}
          disabled={settings.saving}
          onValueChange={(enabled) =>
            void settings.save(
              { ...settings.values, fallback: { ...settings.values.fallback, enabled } },
              settings.revision,
            )
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}

const PROFILE_DEFAULT = "__profile__";

type SelectOption = { readonly label: string; readonly value: string };

function buildProfileSelectOptions(
  profiles: readonly HandoffProfileOption[],
  currentValue: string,
): SelectOption[] {
  const options: SelectOption[] = [];
  let hasCurrent = false;
  for (const profile of profiles) {
    const label = profile.model ? `${profile.name} (${profile.model})` : profile.name;
    options.push({ value: profile.id, label });
    if (profile.id === currentValue) {
      hasCurrent = true;
    }
  }
  if (!hasCurrent) {
    options.unshift({ value: currentValue, label: currentValue });
  }
  return options;
}

function formatModelLabel(model: HandoffModelOption): string {
  return model.label === model.id ? model.id : `${model.label} (${model.id})`;
}

function buildModelSelectOptions(
  models: readonly HandoffModelOption[],
  extraIds: readonly (string | undefined)[],
): SelectOption[] {
  const options: SelectOption[] = [{ value: PROFILE_DEFAULT, label: "Use profile default" }];
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    options.push({ value: model.id, label: formatModelLabel(model) });
  }
  for (const extra of extraIds) {
    if (!extra || seen.has(extra)) continue;
    seen.add(extra);
    options.push({ value: extra, label: extra });
  }
  return options;
}

function useHandoffOptions() {
  const read = useRpc(readHandoffOptions);
  const [options, setOptions] = useState<HandoffOptions | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    read({})
      .then((next) => {
        if (active) {
          setOptions(next);
          setError(null);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(cause instanceof Error ? cause.message : "Could not load handoff options");
        }
      });
    return () => {
      active = false;
    };
  }, [read]);

  return { options, error };
}

function HandoffSection({ settings }: { settings: Ready }) {
  const { handoff, fallback, geminiModels } = settings.values;
  const { options, error: optionsError } = useHandoffOptions();
  const allowedGemini = useMemo(() => new Set(geminiModels), [geminiModels]);

  const claudeProfiles = useMemo(
    () => (options?.profiles.claude ?? []).filter((profile) => profile.modeId !== "plan"),
    [options],
  );
  const geminiProfiles = useMemo(
    () =>
      (options?.profiles.gemini ?? []).filter(
        (profile) => profile.modeId !== "plan" && (!profile.model || allowedGemini.has(profile.model)),
      ),
    [options, allowedGemini],
  );

  const claudeProfileOptions = useMemo(
    () => buildProfileSelectOptions(claudeProfiles, handoff.claudeProfile),
    [claudeProfiles, handoff.claudeProfile],
  );
  const geminiProfileOptions = useMemo(
    () => buildProfileSelectOptions(geminiProfiles, handoff.geminiProfile),
    [geminiProfiles, handoff.geminiProfile],
  );

  const claudeModelOptions = useMemo(
    () => buildModelSelectOptions(options?.models.claude ?? [], [fallback.claudeModel, handoff.claudeModel]),
    [options, fallback.claudeModel, handoff.claudeModel],
  );
  const geminiModelItems = useMemo(() => {
    const labelMap = new Map((options?.models.gemini ?? []).map((entry) => [entry.id, entry.label]));
    return geminiModels.map((id) => ({ id, label: labelMap.get(id) ?? id }));
  }, [options, geminiModels]);
  const geminiModelOptions = useMemo(
    () => buildModelSelectOptions(geminiModelItems, []),
    [geminiModelItems],
  );

  const effectiveGeminiFallback = allowedGemini.has(fallback.geminiModel)
    ? fallback.geminiModel
    : geminiModels[0];
  const geminiModelDisallowed =
    Boolean(handoff.geminiModel) && !allowedGemini.has(handoff.geminiModel ?? "");
  const geminiModelValue =
    handoff.geminiModel && allowedGemini.has(handoff.geminiModel)
      ? handoff.geminiModel
      : PROFILE_DEFAULT;

  const saveHandoff = useCallback(
    (next: Ready["values"]["handoff"]) => {
      void settings.save({ ...settings.values, handoff: next }, settings.revision);
    },
    [settings],
  );

  return (
    <SettingsSection title="Ticket handoff">
      <SettingsCard>
        <SettingsSwitch
          label="Hand off ticket on limit"
          hint="Starts a replacement agent on the other provider when a ticket agent hits its limit."
          value={handoff.enabled}
          disabled={settings.saving}
          error={settings.saveError}
          onValueChange={(enabled) => saveHandoff({ ...handoff, enabled })}
        />
        {optionsError ? <SettingsRow label="Handoff options" error={optionsError} /> : null}
        <SettingsSelect
          label="Claude handoff profile"
          hint="Profile used when an Antigravity agent hits its limit."
          value={handoff.claudeProfile}
          options={claudeProfileOptions}
          disabled={settings.saving}
          onValueChange={(claudeProfile) => saveHandoff({ ...handoff, claudeProfile })}
        />
        <SettingsSelect
          label="Claude handoff model"
          hint="Optional model override for Claude handoff agents."
          value={handoff.claudeModel ?? PROFILE_DEFAULT}
          options={claudeModelOptions}
          disabled={settings.saving}
          onValueChange={(value) => {
            if (value === PROFILE_DEFAULT) {
              const { claudeModel: _removed, ...rest } = handoff;
              saveHandoff(rest);
            } else {
              saveHandoff({ ...handoff, claudeModel: value });
            }
          }}
        />
        <SettingsSelect
          label="Antigravity handoff profile"
          hint="Profile used when a Claude agent hits its limit."
          value={handoff.geminiProfile}
          options={geminiProfileOptions}
          disabled={settings.saving}
          onValueChange={(geminiProfile) => saveHandoff({ ...handoff, geminiProfile })}
        />
        <SettingsSelect
          label="Antigravity handoff model"
          hint="Optional Gemini model override from Allowed Gemini models."
          value={geminiModelValue}
          options={geminiModelOptions}
          disabled={settings.saving}
          error={
            geminiModelDisallowed
              ? `Saved model "${handoff.geminiModel}" is not in Allowed Gemini models and falls back to ${effectiveGeminiFallback}.`
              : null
          }
          onValueChange={(value) => {
            if (value === PROFILE_DEFAULT) {
              const { geminiModel: _removed, ...rest } = handoff;
              saveHandoff(rest);
            } else {
              saveHandoff({ ...handoff, geminiModel: value });
            }
          }}
        />
        {geminiModelDisallowed ? (
          <SettingsAction
            label="Clear disallowed Antigravity handoff model"
            actionLabel="Reset"
            disabled={settings.saving}
            onPress={() => {
              const { geminiModel: _removed, ...rest } = handoff;
              saveHandoff(rest);
            }}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function NotifySection({ settings }: { settings: Ready }) {
  const test = useRpc(sendTest);
  const [draft, setDraft] = useState({ url: settings.values.ntfy.url, topic: settings.values.ntfy.topic });
  const [result, setResult] = useState<string | null>(null);
  const save = (enabled: boolean) =>
    void settings.save(
      { ...settings.values, ntfy: { enabled, url: draft.url.trim(), topic: draft.topic.trim() } },
      settings.revision,
    );
  const runTest = useCallback(async () => {
    try {
      const delivery = await test({});
      setResult(`Push: ${delivery.push}. ntfy: ${delivery.ntfy}.`);
    } catch (cause) {
      setResult(cause instanceof Error ? cause.message : "Test failed");
    }
  }, [test]);
  return (
    <SettingsSection title="Notifications">
      <SettingsCard>
        <SettingsSwitch
          label="Send to ntfy"
          hint="The token comes from NTFY_TOKEN and goes only to NTFY_URL (daemon environment)."
          value={settings.values.ntfy.enabled}
          disabled={settings.saving}
          onValueChange={save}
        />
        <SettingsInput label="ntfy server" initialValue={draft.url} onChangeText={(url) => setDraft((d) => ({ ...d, url }))} />
        <SettingsInput
          label="ntfy topic"
          initialValue={draft.topic}
          onChangeText={(topic) => setDraft((d) => ({ ...d, topic }))}
        />
        <SettingsAction
          label="ntfy server and topic"
          actionLabel="Save"
          disabled={settings.saving}
          onPress={() => save(settings.values.ntfy.enabled)}
          error={settings.saveError}
        />
        <SettingsAction label="Send a test message" hint={result ?? undefined} actionLabel="Test" onPress={() => void runTest()} />
      </SettingsCard>
    </SettingsSection>
  );
}

export function GuardSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(guardSettings);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "loading") return <Text style={style}>Loading settings…</Text>;
  if (settings.status !== "ready")
    return (
      <SettingsSection title="Agent policy">
        <Text style={style}>{settings.error}</Text>
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction label="Restore default settings" actionLabel="Reset" onPress={settings.reset} />
        ) : null}
      </SettingsSection>
    );
  return (
    <>
      <StatusSection />
      <CapsAndPolicySection settings={settings} />
      <HandoffSection settings={settings} />
      <NotifySection settings={settings} />
    </>
  );
}
