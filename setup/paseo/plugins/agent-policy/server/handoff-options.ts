import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { HandoffModelOption, HandoffProfileOption } from "../shared/rpc.ts";
import { withTimeout, type Settings } from "./guard.ts";
import { CLAUDE, GEMINI } from "./policy.ts";

const MODEL_LIST_TIMEOUT_MS = 5_000;

/** Builds available Claude and Antigravity profiles and models for the handoff UI RPC. */
export async function buildHandoffOptions(settingsNow: Settings, paseo: PluginHandlerContext["paseo"]) {
  const [daemonConfig, claudeModelsRes, geminiModelsRes] = await Promise.all([
    paseo.config.get().catch(() => null),
    withTimeout(paseo.providers.listModels(CLAUDE), MODEL_LIST_TIMEOUT_MS, "Claude models").catch(() => null),
    withTimeout(paseo.providers.listModels(GEMINI), MODEL_LIST_TIMEOUT_MS, "Antigravity models").catch(() => null),
  ]);

  const rawProfiles = daemonConfig?.config.agentProfiles ?? [];
  const toProfileOption = (profile: (typeof rawProfiles)[number]): HandoffProfileOption => ({
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    model: profile.model ?? null,
    modeId: profile.modeId ?? null,
    thinkingOptionId: profile.thinkingOptionId ?? null,
  });

  const claudeModelList: HandoffModelOption[] = [];
  const seenClaudeModels = new Set<string>();
  for (const model of claudeModelsRes?.models ?? []) {
    if (model.isSelectable === false || seenClaudeModels.has(model.id)) continue;
    seenClaudeModels.add(model.id);
    claudeModelList.push({ id: model.id, label: model.label || model.id });
  }
  if (!seenClaudeModels.has(settingsNow.fallback.claudeModel)) {
    claudeModelList.push({ id: settingsNow.fallback.claudeModel, label: settingsNow.fallback.claudeModel });
  }

  const geminiLabelMap = new Map((geminiModelsRes?.models ?? []).map((entry) => [entry.id, entry.label || entry.id]));
  const geminiModelList: HandoffModelOption[] = [...new Set(settingsNow.geminiModels)].map((id) => ({
    id,
    label: geminiLabelMap.get(id) ?? id,
  }));

  return {
    profiles: {
      claude: rawProfiles.filter((profile) => profile.provider === CLAUDE).map(toProfileOption),
      gemini: rawProfiles.filter((profile) => profile.provider === GEMINI).map(toProfileOption),
    },
    models: {
      claude: claudeModelList,
      gemini: geminiModelList,
    },
  };
}
