import { OPENCODE, isOpenCodeGoModel } from "./policy.ts";
import { READ_ONLY_MARKER } from "./readonly.ts";

// The modes that scripts/agents/sync-agents.js generates. OpenCode enforces their
// permission rules itself, so a wrong mode is not visible to this plugin later.
const EXPLORER_MODE = "explorer-opencode";
const GENERATED_MODES = new Set<unknown>([EXPLORER_MODE, "implementer-fast"]);

interface LaunchConfig {
  readonly provider: string;
  readonly model?: string;
  readonly modeId?: string;
  readonly systemPrompt?: string;
}

/** Why an OpenCode launch must not start, or null. */
export function openCodeLaunchError(config: LaunchConfig): string | null {
  if (config.provider !== OPENCODE) return null;
  const readOnly = config.systemPrompt?.trimStart().startsWith(READ_ONLY_MARKER) === true;
  if (readOnly && config.modeId !== EXPLORER_MODE) {
    return `A read-only OpenCode agent needs modeId "${EXPLORER_MODE}".`;
  }
  if (GENERATED_MODES.has(config.modeId) && !isOpenCodeGoModel(config.model)) {
    return `OpenCode mode "${config.modeId}" needs an opencode-go/* model.`;
  }
  return null;
}

/** The generated modes keep their "ask" rules: auto-accept would answer every one with allow. */
export function pinOpenCodeApproval<
  T extends {
    readonly provider: string;
    readonly modeId?: string;
    readonly providerOptions?: Record<string, unknown>;
    readonly featureValues?: Record<string, unknown>;
  },
>(config: T): T {
  if (config.provider !== OPENCODE || !GENERATED_MODES.has(config.modeId)) return config;
  return {
    ...config,
    providerOptions: { ...config.providerOptions, auto_accept: false },
    // Daemons before providerOptions read featureValues.
    featureValues: { ...config.featureValues, auto_accept: false },
  };
}
