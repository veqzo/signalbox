# Paseo config sources

The Paseo daemon reads `~/.paseo/config.json` as plain JSON. This folder holds the commented sources for that file.

| File | Content |
| --- | --- |
| `config.base.jsonc` | Settings for every host: relay, profiles, providers, plugins |
| `presets/*.jsonc` | Provider presets: `both` (default), `claude-only`, `agy-only` |
| `hosts/windows-pc.jsonc` | Host #1, the Windows PC |
| `hosts/macbook.jsonc` | MacBook running Paseo Desktop with local Claude and Antigravity agents |
| `hosts/vps.jsonc` | Host #2, the container on the VPS |
| `schema/paseo.config.v1.json` | Copy of https://paseo.sh/schemas/paseo.config.v1.json (Paseo 0.18.2, checked 2026-12-02) |
| `plugins/agent-policy/` | Custom plugin: Gemini model policy, caps, fallback by role, worker guard, ticket handoff, notifications |

## Build

Short way: `node ~/.claude/scripts/setup/apply.js --host windows-pc [--preset both|claude-only|agy-only]` pulls `~/.claude`, runs the agent sync and runs the steps below. It asks you to quit the app and writes only after the daemon is down. On the VPS host use `docker/paseo-vps/apply.sh`.

By hand:

1. Stop the daemon (Desktop: quit the app; VPS: `docker compose stop paseo`).
2. Preview: `node ~/.claude/scripts/paseo/build-config.js --host windows-pc [--preset both|claude-only|agy-only] --dry-run` (or set `PASEO_CONFIG_PRESET`).
3. Write: the same command without `--dry-run`. The old file stays as `config.json.bak`.
4. Start the daemon again.

The build keeps the keys that the daemon owns: `daemon.auth`, `pluginsEnabled`, relay endpoints and installed plugins. It never turns on `pluginsEnabled`. It prints key paths only, never values. `--check` exits with 1 when the file is out of date.

## Antigravity account and model

Each host uses one Google account. Paseo and the terminal must use the same token store, so always set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` before you start `agy` by hand.

Switch the account (manual only, no rotation, never copy token files):

| Host | Command |
| --- | --- |
| Windows (PowerShell) | `$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'; agy` |
| macOS | `bash ~/.claude/scripts/setup/macbook.sh login` |
| VPS | `docker exec -it --user paseo -e AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 paseo agy` |

1. In agy, run `/logout`, then `/login`, and complete the sign-in in the browser.
2. Check with `agy usage --json`.
3. In agent-policy, press refresh. After an auth error, agent-policy stops polling until you refresh.

The default Antigravity implementer and reviewer use Hydrogen. The hard implementer uses Neon for technical escalation. Agent Policy replaces disallowed Antigravity models with Hydrogen.

If a headless `/login` on the VPS shows no URL and code, report it. Do not set `SSH_CONNECTION` in the provider env.

## OpenCode Go

The `both` preset adds OpenCode for exploration and routed fast and standard tickets. Run `sync-agents.js --only opencode` to install the modes on the daemon host. Connect OpenCode Go and supply the daemon usage key. [OpenCode setup and permissions](../../docs/paseo.md#opencode-go)

## Plugins

| Plugin | Source | Setup |
| --- | --- | --- |
| agent-policy | `plugins/agent-policy/` in this repo | [README](plugins/agent-policy/README.md) |
| Turn Speed | Paseo plugin catalog | [plugin guide](plugin-guide.md#turn-speed-142) |

Smart Session and Progress were removed on 2026-12-02. Ticket comments, `/handoff` and the agent-policy handoff replace them.

## Refresh the schema

Download the schema again after a Paseo update and run the tests:

```
curl -fsSL https://paseo.sh/schemas/paseo.config.v1.json -o ~/.claude/paseo/schema/paseo.config.v1.json
node --test ~/.claude/scripts/paseo/build-config.test.js
```
