# agent-policy (Paseo plugin)

Enforces Gemini-only models on Antigravity (`agy`) agents for the host's single Google account, falls back between Antigravity and Claude at a usage cap, and sends quota alerts. Account switching is always manual in `agy` itself.

## One account per host

Each host uses one Google account stored in the daemon user's home directory (`~`). There is no account list or automatic rotation.

To switch the Google account on a host manually:

```bash
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy
```

Inside `agy`, run `/logout`, then `/login` to sign in with the other Google account. If `agy` reports an auth failure, the plugin marks Antigravity signed out and re-checks `agy` automatically on the next agent start or handoff that can use Antigravity, and on the poll timer (at least every 5 minutes, or `pollSeconds` if longer). Repeated sign-in failures enforce a 60-second cooldown, and you can also run a manual Refresh in Settings > Agent policy at any time.

## What it does

| Hook / Source | Action |
| --- | --- |
| `agent.create.before` | Detects the agent's role from daemon profiles (`agent-policy.role`), sets `agent-policy.readOnly` on the final config, and enforces model/fallback policy. For Antigravity agents: injects `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and ensures `model` is in `geminiModels` (rewriting missing or disallowed models to `fallback.geminiModel` and notifying). At the Antigravity cap: starts the agent on Claude using `fallback.claudeByRole[role]` (falling back to `fallback.claudeModel`). Claude agent at the Claude cap: starts it on Antigravity (`agy`) with `fallback.geminiModel`. For OpenCode Go agents (`opencode-go/*`): blocks both primary (`opencode-go/deepseek-v4.1-flash`) and backup (`opencode-go/glm-5.3-flash`) at the Go cap; below cap, selects `opencode-go/glm-5.3-flash` when `paseo.providers.listModels("opencode")` reports `deepseek-v4.1-flash` unavailable (missing or `isSelectable: false`). Sets `agent-policy.model` metadata to the final model. Rejects a read-only OpenCode launch in any mode other than `explorer-opencode`, rejects `explorer-opencode` and `implementer-fast` with a non-Go model, and forces `auto_accept: false` for both. Internal helper agents are skipped. |
| `agent.open.before` | On `reason === "create"` with `paseo.parent-agent-id`: blocks worker roles (`implementer`, `explorer`, `reviewer`) from starting child agents and sends a priority 4 alert. |
| `workspace.create.before` | When `callerAgentId` is set: blocks worker roles from creating workspaces and sends a priority 4 alert. |
| `agent.create.after` | Alert for each fallback, opens the agent on tap. |
| `agent.permission.before` | For read-only agents: approves read, list, and search tool calls, read-only shell commands, and the workspace `check` script at once, and denies every other request with a hint. For implementers on providers with shell approval support: approves single `gh issue comment` commands, including `--repo` or `-R` for the workspace's GitHub origin. OpenCode implementer requests stay pending for the parent. |
| `agent.turn.after` | Detects "usage limit reached" (Claude), `RESOURCE_EXHAUSTED` (Antigravity / Gemini) and OpenCode Go allowance messages in a short final reply or a failed turn. Marks the provider as capped until the reported reset, or one hour as an estimate. When `handoff.enabled` is true and the agent references a GitHub ticket (`#<n>` or `<owner/repo>#<n>` in metadata, title, or its first user prompt), starts a replacement agent on the other provider in the same workspace/worktree (max once per ticket/chain, never raising `plan` permissions or exceeding caps). An OpenCode Go implementer in `implementer-fast` mode (used by `implementer-fast` and `implementer-standard`) hands off to the Antigravity handoff profile. The replacement uses that profile's permissions, not the OpenCode approval gates. Other OpenCode agents get no replacement. |
| `agent-policy.antigravity` | Registers a Paseo usage source for Antigravity returning cached 5h and weekly Gemini windows (re-polling only when older than `pollSeconds`). |

A fallback keeps the mode but never raises autonomy: `full-access` and `bypassPermissions` become accept-edits.

### Read-only agents

An agent is read-only when it runs in `auto`, `plan`, or `explorer-opencode` mode and its `systemPrompt` starts with `Read-only review.` (`reviewer`, `reviewer-claude`, `explorer`, and `explorer-opencode` profiles). `agent.create.before` then sets the `agent-policy.readOnly` metadata flag and drops a flag that the caller set. Every permission request is answered at once by `server/readonly.ts` so no request waits for a human:

- Read, list, and search tool calls (for example `read_file`, `list_dir`, `find_by_name`, `grep_search`, `Read`, `Glob`, `Grep`, `LS`, `WebSearch`) are approved unless they target a real `.env` file.
- The workspace `check` script (`scripts.check.command` in `paseo.json`, or `start_workspace_script` with `scriptName: "check"` and `list_workspace_scripts`) is approved.
- Shell commands are approved with the one-time `allow` action when `server/readonly.ts` accepts the command. The check is an allow-list grammar that must hold for PowerShell and Bash:

- Plain ASCII only. No `$`, backtick, brackets, braces, parentheses, `&`, `<`, `>`, `#`, `!`, `\\` or lone CR. So there are no variables, script blocks, subexpressions, redirects, call operators or comments.
- A left-to-right tokenizer splits statements (`;`, new line), pipes and words. A quoted string must be a whole word and must not contain `"`, `\` or a new line, because Windows PowerShell 5.1 passes them to native programs wrongly. No word starts with `,`. All checks use the real unquoted value of each word.
- Each command starts with an allow-listed reader: `Get-ChildItem`, `Get-Content`, `Select-String`, `rg`, `grep`, `cat`, `head`, `Select-Object`, `Measure-Object` and similar, or `git status|diff|log|show|ls-files|grep|blame|rev-parse`. File readers such as `Get-Content` and `Select-String` must be first in a pipe, because PowerShell reads piped files.
- No argument names a `.env*` file (`.env.example` is fine), an absolute, home, UNC or drive path (`C:`, `env:`), `..`, `~` outside git (8.3 short names such as `ENV~1`), or a glob outside the listing commands.
- `git`, `rg` and `grep` accept only options from exact allow-lists. Git and GNU grep accept abbreviated long options, so a deny-list cannot work. Options such as `-O`, `--output`, `--no-index`, `--pre`, `--hidden` and recursive `grep` stay manual. Git arguments with `%G` (signature placeholders start gpg) and `wc` long options stay manual.
- `cd` needs exactly one relative path. `cd` alone and `cd -` leave the worktree.

- Every other request (writes, edits, sub-agents, non-`check` commands, variables/script blocks such as `$files = ...` or `ForEach-Object { ... }`, `plan`/`question`/`mode` prompts) is denied at once with a hint explaining what to use instead. The check is not a sandbox: `rg` still searches files that are not git-ignored. Keep secrets out of review worktrees.

### Quiet delegations

For a same-daemon, single-turn `reviewer`, `reviewer-claude`, `explorer`, or `implementer` child, pass these extra fields to `create_agent`:

```json
{
  "notifyOnFinish": false,
  "labels": { "agent-policy.forwardResult": "true" }
}
```

Copy the profile settings (including `systemPrompt` for read-only profiles). Paseo suppresses native finish, error, and permission notifications for this launch. Agent Policy queues one result or actionable status for the parent. It also alerts the parent once when a permission request remains pending (after a failed automatic response or for a manual implementer request). If quota handoff starts a replacement, the replacement keeps the original role (read-only or implementer) and reports for the original delegation. Deduplication lasts for the running plugin instance. When launching without this opt-in, check `pendingPermissions` before asking the user about a permission alert.

### Roles

`agent.create.before` detects each non-internal agent's role (`orchestrator`, `implementer`, `explorer`, `reviewer`, or `unknown`) and stores it in `agent-policy.role` metadata (overwriting any caller-supplied value):

- **Role detection**: matches the original `request.config` against `agentProfiles` by `provider`, `model`, and trimmed `systemPrompt`, breaking ties by `modeId` and `thinkingOptionId` (returning `unknown` if tied candidates map to different roles). Profile ids map as `explorer`, `orchestrator`, `implementer*`, `reviewer*`, else `unknown`. For plugin-initiated handoff replacements with no profile match, the role comes from `agent-policy.handoffProfile` (profile id).
- **Role fallback map**: when an Antigravity agent falls back to Claude, `fallback.claudeByRole[role]` (default: `orchestrator` → `claude-sonnet-5-5`, `implementer` → `claude-sonnet-5-5`, `explorer` → `claude-haiku-5-5`, `reviewer` → `reviewer-claude`) is used before `fallback.claudeModel` (used for `unknown` or unset entries). If a Claude profile with that id exists, its `model`, `modeId` (clamped: `bypassPermissions` → `acceptEdits`, source `plan` stays `plan`), `thinkingOptionId`, and `systemPrompt` are applied; otherwise the value is used as a Claude model id. `agent-policy.readOnly` is computed on the final config so a `reviewer` falling back to `reviewer-claude` keeps read-only auto-approval.
- **Worker tool guard**: `agent.open.before` (`reason === "create"` with `paseo.parent-agent-id`) and `workspace.create.before` (`callerAgentId`) refresh the caller agent and reject requests from worker roles (`implementer`, `explorer`, `reviewer`) with a priority 4 alert. If refreshing the caller fails, the hook logs a warning and does not block.
- **Known gap**: Paseo has no plugin hook for `respond_to_permission`, so workers are only guarded against answering permissions via their profile prompt.

### Routing guard limits

`agent.open.before` checks `routing.label` and `routing.reason` metadata for `implementer` launches. The plugin trusts the caller's `routing.reason`. Nothing verifies the stated reason: a caller can claim `escalated`, `budget-downgrade`, `usage-handoff`, or `blocker` to select an allowed exception. The reason is written to the event log, so an allow decision with an unexpected reason is visible there. This is an accepted limit of the metadata-only guard.

## Data sources and alerts

- Antigravity (`agy`): `agy usage --json` in `os.homedir()` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, every `pollSeconds` (default 600). `geminiUsageGroups` matches a literal part of the group name (default `gemini`).
- Third-party usage: parses the "Claude and GPT models" group (`3p-5h`, `3p-weekly`) separately as `thirdParty`. If a third-party percentage increases between two successful polls, sends a priority 4 alert (`Antigravity used Claude/GPT quota`).
- Switch hint: when Gemini 5h or weekly usage reaches `switchHintPct` (default 85%), sends one notification per reset window (`Google account near limit`).
- Pace alert: when Gemini weekly usage exceeds an even pace through the week by more than `paceMarginPct` (default 15%, 0 disables), sends at most one notification per day (`Gemini ahead of weekly pace`).
- Claude: `paseo.providers.listUsage()` (the Paseo usage report), refreshed in hooks when older than one interval.
- Values older than two intervals and values from limit messages show as "estimate".
- Cap alerts: one alert per provider per capped period. Fallback alerts from a capped provider are suppressed during the period. The period ends when a fresh reading shows the provider below its cap after the reset (or 1 hour after the start when no reset time is known). Without fresh readings, the period ends once that point has passed and usage has been unavailable for 1 hour, so a broken usage source cannot suppress alerts forever. The state is kept in `plugin-settings/agent-policy/cap-state.json` under the Paseo home, so a restart does not send the alert again.

## Settings

Settings > Plugins > Agent policy on any client of the host (or Command Center: "Open Agent policy"). Settings are per host (schema version 3 drops legacy `accounts` and `activeAccount`).

| Key | Default |
| --- | --- |
| `providerMode` | `"auto"` (`"auto" \| "claude-only" \| "antigravity-only"`; single-provider modes block at cap with one ntfy reset alert and no fallback) |
| `caps` | Antigravity 90 % / 90 %, Claude 70 % (5h) / 80 % (weekly) |
| `fallback` | on, `claude-sonnet-5-5` and `gemini-4-hydrogen`, plus `claudeByRole` (`orchestrator: claude-sonnet-5-5`, `implementer: claude-sonnet-5-5`, `explorer: claude-haiku-5-5`, `reviewer: reviewer-claude`) |
| `geminiModels` | `["gemini-4-hydrogen", "gemini-4-neon", "gemini-pro-orchestrator-neon"]` |
| `switchHintPct` | `85` |
| `paceMarginPct` | `15` (0 = off) |
| `pollSeconds` | `600` (60-3600) |
| `geminiUsageGroups` | `"gemini"` |
| `handoff` | off (`enabled: false`), `claudeProfile: "implementer-claude"`, `geminiProfile: "implementer"`, optional `claudeModel` / `geminiModel` overrides |
| `ntfy` | off, `https://ntfy.sh`, empty topic |

Daemon environment (OpenBao on the PC, the compose env file on the VPS), never settings:

| Variable | Use |
| --- | --- |
| `OPENCODE_GO_API_KEY` | Dedicated OpenCode Go API key for `GET https://opencode.ai/inference/go/v1/usage` (injected from host secrets: OpenBao on the PC or the compose env file on the VPS; never stored in plugin settings or auth files) |
| `NTFY_TOKEN` | ntfy access token (optional for a public topic) |
| `NTFY_URL` | The only origin that receives the token, e.g. `https://ntfy.example.com` |
| `AGY_COMMAND` | agy executable, default `agy` |

## Develop

```bash
npm ci
npm run typecheck
npm test
```

Paseo bundles the sources itself. `node_modules` is for the type check only and stays out of git.
