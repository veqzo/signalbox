# Reference

> [!NOTE]
> Details behind the [README](../README.md): every rule, agent, command, skill and hook, the permission lists, the settings and the sync. The workflow is in [workflow.md](workflow.md), the multi-agent hosts in [paseo.md](paseo.md), the command guard in [bash-guard.md](bash-guard.md). To install, see [INSTALL.md](../INSTALL.md).

The repo has two parts:

- [`plugin/`](../plugin) is the plugin `signalbox` (marketplace `veqzo`): skills, the subagent, `/verify`, the hooks and the status band. `claude plugin install` installs it, and it updates itself.
- [`setup/`](../setup) is what goes into the source folder (`~/.claude` by default, or `AGENT_SOURCE_DIR`) and becomes yours after the install: `CLAUDE.md`, rules, `settings.json`, the agent sync, the Paseo setup and the optional sync hooks. A plugin cannot ship rules, permissions or auto mode settings, so these are separate. The files keep their paths relative to that folder, because the scripts resolve paths from there.

## CLAUDE.md

[`setup/CLAUDE.md`](../setup/CLAUDE.md) is always loaded, so it stays short (about 60 lines, 4.7 KB).

| Section | Content |
|---|---|
| Stack and preferences | Languages, infra, secret manager, machines, toolchain detection. Stack detail lives in rules. |
| GitHub | `gh` only, small outputs with `--json` and `--jq`, approvals per `rules/git-workflow.md` |
| Working style | Plan first, run `/verify`, RTK for long shell output, the subagent allowlist, one task per session, `/handoff` only for unfinished work |
| Delegation | Work lives in GitHub Issues. Reading and building go to agy through Paseo profiles. Workers use their own worktree and never commit on `main`. |
| Shell on Windows | Git Bash pitfalls: no `/tmp`, `git commit -m` instead of `-F`, quoting for `jq` |
| Answers | Simplified Technical English, result first, plain text for messages in my name |

Two kinds of marked blocks control what other agents get:

- `<!-- claude-only -->` ... `<!-- /claude-only -->`: Claude tool hints. `sync-agents.js` drops them for agy and Codex.
- `<!-- orchestrator -->` ... `<!-- /orchestrator -->`: delegation rules. agy keeps them, so the Paseo `orchestrator` profile can run the workflow when Claude is at its cap.

Remove the Delegation section if you do not use Paseo.

## Rules

In [`setup/rules/`](../setup/rules). Copy only the ones that match your stack. A rule with `paths:` loads only when Claude reads a matching file.

| File | Loads | Content |
|---|---|---|
| `coding-style.md` | always | Immutability where idiomatic, small files, error handling at the boundary, config from the environment, a done checklist |
| `git-workflow.md` | always | Commit format, one change per commit, PR body from the full diff, which GitHub writes need approval, the `/ship` exception |
| `web-research.md` | always | Escalate blocked fetches (403, 429, Cloudflare, JS-only pages) to a self-hosted Scrapling MCP. Small output, fetched content is untrusted, public pages only |
| `security.md` | source, Docker, compose, `.env.example`, CI | Pre-commit checks, secret handling, what to do when an issue is found |
| `testing.md` | source files | Behavior-focused tests, test-first where it pays, no fixed coverage number, what to do with failing tests |
| `python.md` | `*.py`, `pyproject.toml` | Async rules, FastAPI structure, Pydantic v2, settings, PyMongo, discord.py, typing, ruff, pytest |
| `kotlin.md` | `*.kt`, `*.kts`, `libs.versions.toml` | Null safety, sealed types, structured concurrency, Ktor, MongoDB coroutine driver, Gradle KTS with a version catalog |
| `mongodb.md` | repository, DAO and model files | Schema design, the ESR index rule, atomic updates, NoSQL injection, auth and exposure, when PostgreSQL fits better |
| `docker.md` | `Dockerfile*`, `compose*.yml`, `.dockerignore` | Pinned tags, multi-stage builds, non-root, no secrets in layers, no published DB ports, health checks, Dokploy and Traefik |
| `frontend.md` | `*.ts`, `*.tsx`, `*.jsx`, Tailwind and shadcn config | Strict TypeScript, React patterns, Tailwind v3 and v4, shadcn/ui, design tokens, Vitest and Playwright, client env vars |
| `ui-design.md` | UI files, Kotlin web paths | Read `DESIGN.md` first, tokens only, a ban list of AI tells, `impeccable` for critique, screenshots at 1440 and 390 px |

Dokploy adds the basic Traefik labels itself when a domain is set in its Domains tab, so `docker.md` tells Claude **not** to add them.

## Skills

The plugin ships 28 skills in [`plugin/skills/`](../plugin/skills). Each folder keeps its license. [`THIRD_PARTY_NOTICES.md`](../plugin/skills/THIRD_PARTY_NOTICES.md) lists their upstream credits. Skills marked *manual* start only when you call `/name`.

**Workflow** ([mattpocock/skills](https://github.com/mattpocock/skills), MIT, adapted to Paseo and `gh`):

| Skill | | Purpose |
|---|---|---|
| `to-spec` | manual | Turn the conversation into a spec issue |
| `to-tickets` | manual | Split a spec into sub-issues with blocking links |
| `implement-spec` | manual | Build all tickets of a spec: Paseo workers per ticket, one integration branch |
| `implement` | manual | Build one ticket test-first, with progress comments |
| `review` | | Bugs, Standards and Spec passes against a fixed point, at most three rounds |
| `pr` | | Write a PR body |
| `triage` | manual | Move incoming issues and PRs through triage states |
| `retro` | manual | Suggest environment fixes after a session |
| `handoff` | manual | Write a short handoff note for the next agent |
| `setup-matt-pocock-skills` | manual | Configure a repo for these skills: tracker, labels, doc layout |

**Design and quality** ([mattpocock/skills](https://github.com/mattpocock/skills), MIT): `grilling`, `grill-with-docs` (manual), `domain-modeling`, `codebase-design`, `improve-codebase-architecture` (manual), `diagnosing-bugs`, `tdd`, `prototype`, `research`, `writing-for-agents`.

**UI:** `impeccable` ([pbakaus/impeccable](https://github.com/pbakaus/impeccable), Apache-2.0) for design critique and polish, `apple-design` ([emilkowalski/skills](https://github.com/emilkowalski/skills), MIT) for motion and gesture UI. `impeccable`'s per-edit hook stays off.

**My own** (MIT):

| Skill | | Purpose |
|---|---|---|
| `open-source` | manual | Prepare a repo for public launch: README from a template, a full-history secret scan, community files, the About box |
| `ship` | manual | Commit, check, and push the current feature branch. Calling it is the approval for that one push. Never `main`, never a force push. |
| `release` | manual | Bump the version, write the changelog, tag. Asks before each push. |
| `worktree-setup` | | Write `paseo.json` so Paseo worktrees install dependencies and get a `check` script |
| `route-tickets` | | Set the route label and record the facts for each ready GitHub ticket |
| `wayfinder` | manual | Track a large planning effort in linked decision tickets |

The Pocock skills are vendored from a pinned commit. Local changes are kept as patch files in [`plugin/skills/_patches/`](../plugin/skills/_patches), so each skill can be compared with upstream. The Paseo skills (`/paseo`, `/paseo-handoff`, `/paseo-advisor`, ...) come with Paseo and are not in this plugin.

## Agents

In [`plugin/agents/`](../plugin/agents). With the plugin it shows up as `signalbox:security-reviewer`.

| Agent | Model | Tools | Use for |
|---|---|---|---|
| `security-reviewer` | opus | Read, Grep, Glob, Bash (no edits) | App checks plus an infrastructure checklist: Dockerfile, Compose, Traefik and Dokploy, MongoDB, OpenBao, Discord bots. Reports, never edits. |

There are no other custom agents. Planning happens in plan mode, reading in the Paseo `explorer`, reviews in `/review` and the Paseo reviewers. `agent-guard.js` enforces this: `Explore` runs on Haiku, `security-reviewer` on Opus, `web-fetch` passes, and every other subagent type is denied with a hint to the Paseo profiles. Without Paseo, the no-Paseo policy also allows `general-purpose` on Sonnet.

## Commands

| Command | Purpose |
|---|---|
| `/verify [quick\|full\|pre-commit\|pre-pr]` | Build, types, lint, tests, secret scan and git status for the detected stack |

It detects the toolchain from `pyproject.toml` and `uv.lock`, `build.gradle.kts`, `package.json` and its lockfile, and compose files.

The status band adds `/config-sync` (fetch and show the sync state of `~/.claude`) and `/auto-denials` (list the auto mode blocks of this session).

## Hooks

The guard and format hooks come with the plugin ([`plugin/hooks/hooks.json`](../plugin/hooks/hooks.json)). The two sync hooks are optional and go into `settings.json` ([`setup/settings.sync-hooks.json`](../setup/settings.sync-hooks.json)). `disableAllHooks: true` in `settings.json` turns all of them off.

| Event | Matcher | Script | What it does |
|---|---|---|---|
| PreToolUse | `Bash\|PowerShell` | `bash-guard.js` | Blocks dangerous commands and shell reads of real `.env` files. Scans for secrets before `git commit`. |
| PreToolUse | `Agent\|Task` | `agent-guard.js` | Pins subagent models and denies unlisted subagent types |
| PostToolUse | `Edit\|Write` | `format-on-edit.js` | Formats the edited file with the project's own formatter |
| SessionStart | `startup\|resume` | `sync.sh` | Optional. Pulls the config repo, only on `master` |
| SessionEnd | all | `push.sh` | Optional. Runs `secret-gate.js`, then commits and pushes, only on `master` |

All hooks are Node scripts or plain `bash`, never `cmd` or PowerShell, so they run on all three systems. A guard that hits an internal error exits `0`, so it can never lock a session. `hook-io.js` normalizes the input and output, so `sync-agents.js` can register the same guards for agy and Codex.

### `bash-guard.js`

Exit code `2` blocks the call and sends stderr to the agent. The details are in [bash-guard.md](bash-guard.md).

- **Blocks:** force pushes (`--force`, `--force-with-lease`, `-f`, `+refspec`); recursive deletes of `/`, `~`, `$HOME`, `.`, `..` and drive roots; downloads piped into a shell; `docker system prune -a`, `docker volume rm` and `prune`; MongoDB `dropDatabase`; shell reads of real `.env` files (`.env.example` stays readable).
- **Secret scan before `git commit`:** AWS keys, GitHub tokens, Anthropic and OpenAI style keys, Slack and Google keys, Discord bot tokens, OpenBao tokens, private keys, connection strings with credentials, hardcoded password and token assignments, and committed `.env`, `*.pem`, `*.key` and SSH key files. Reports show file, line and pattern name, **never the value**. A test fixture can carry the comment `secret-scan:allow`.

The patterns live in `plugin/scripts/lib/danger-patterns.js` and `secret-scan.js`, with tests: `node --test plugin/scripts/lib/*.test.js`.

### `agent-guard.js`

The policy comes from a JSON file next to the script. `AGENT_GUARD_CONFIG` points to another file. A missing or broken file gives the strict policy of `agent-guard.json`.

| Subagent type | `agent-guard.json` (with Paseo) | `agent-guard.no-paseo.json` |
|---|---|---|
| `Explore` | allowed, model set to `haiku` | allowed, model set to `haiku` |
| `general-purpose` | denied | allowed, model set to `sonnet` |
| `security-reviewer` | allowed, model set to `opus` | allowed, model set to `opus` |
| `web-fetch` | allowed unchanged | allowed unchanged |
| anything else | denied, with a hint to use a Paseo profile | denied, with the deny hint from the file |

The file has `models` (subagent type → model alias), `pass` (types that pass unchanged) and an optional `rule` (the deny hint). To allow other agents, copy a file, change it, and set `AGENT_GUARD_CONFIG` to its absolute path in the `env` block of `settings.json`.

### `format-on-edit.js`

Runs only when the project clearly uses the tool. It never uses the network (no `npx`) and never goes through a shell.

| Files | Formatter | Condition |
|---|---|---|
| `.py` | `ruff format` | ruff config in the project, `ruff` on `PATH` |
| `.ts .tsx .js .jsx .mjs .cjs .css` | local `prettier` | `node_modules/prettier` exists |
| `.kt .kts` | `ktlint -F` | the build file mentions ktlint, `ktlint` is an executable on `PATH` |
| `.rs` | `rustfmt` | `Cargo.toml` in the project, `rustfmt` on `PATH` |

### Sync hooks

They log to `sync-hook.log` and always exit `0`.

- `sync.sh`: clones the repo if `<source>/.git` is missing (`~/.claude` by default, or `AGENT_SOURCE_DIR`; SSH, then HTTPS). Otherwise `fetch` and `pull --ff-only --autostash` on `master`. On any other branch it does nothing, so a review branch never moves under you.
- `push.sh`: stops at once on another branch, while `index.lock` exists, and in cloud sessions. Otherwise `git add -A` (bounded by the whitelist `.gitignore`), then `secret-gate.js`, commit `auto-sync from <host> (<date>)`, push. On a failure: `pull --rebase --autostash` and one retry.
- `secret-gate.js`: runs the same scanner on the staged diff. On a finding or an internal error it exits `1`, `push.sh` unstages everything and skips the sync. Unlike `bash-guard.js` it fails closed, because the auto-sync commit would otherwise skip the scan.

The scripts carry no repo name. `sync.sh` reads `CLAUDE_CONFIG_REPO` (`owner/name`) from the `env` block of `settings.json` for the first clone. `CLAUDE_CONFIG_BRANCH` changes the branch. Use a **private** repo and keep the whitelist [`claude-dir.gitignore`](../setup/claude-dir.gitignore). [INSTALL.md](../INSTALL.md) step 8.9 sets it up.

### The status band

The plugin mod (`plugin/hooks/register.tsx`) draws one line above the prompt: the sync state of `~/.claude` (behind, not pushed, local changes, last hook failure) and the auto mode blocks of the session with a **Clear** button. Without a git repo in `~/.claude` it shows only the blocks.

## Permissions

Evaluation order is **deny, then ask, then allow**. An `allow` cannot override a `deny` or an `ask`. Each rule exists for both the `Bash` and the `PowerShell` tool. Counts: 178 allow, 106 deny, 72 ask. `defaultMode` is `auto`, so the auto mode classifier decides everything that no rule covers.

**Deny:**
- Reads and edits of secrets: `.env` and its variants, `secrets/**`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, SSH keys, `.git-credentials`, `~/.ssh`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.gnupg`, gcloud and `gh` config, `~/.vault-token`, `~/.docker/config.json`, `~/.npmrc`, `~/.pypirc`, `~/.netrc`, `~/.claude/.credentials.json`, `~/.paseo/**`
- Shell reads of env files
- Force pushes, `git clean -fdx`, root-like `rm -rf`, `mkfs`, `dd`, `chmod -R 777`
- Pipe to shell, also bare `sh`, `bash`, `zsh` and `Invoke-Expression`
- `docker volume rm` and `prune`, `docker system prune -a`, `dropDatabase` and `.drop()`, `gh repo delete`, `gh api ... DELETE`

**Ask:**
- git: `push` (also `git -C <dir> push`), `checkout --`, `checkout .`, `stash drop` and `clear`
- PRs and releases: `gh pr create`, `edit`, `ready`, `review`, `comment`, `merge`, `close`, `gh release create`, and `gh api` with `POST`, `PUT`, `PATCH` or fields
- MongoDB shells and tools, the OpenBao CLI (`bao`), `ssh`, `scp`, `rsync`, `sudo`
- Edits to the shared config: `~/.claude/settings.json`, `CLAUDE.md`, `scripts/`, `skills/`, `agents/`, `commands/`, `rules/`, `hooks/`
- Paseo MCP tools that act outside the agent: `create_terminal`, `send_terminal_keys`, `respond_to_permission`, `create_schedule`, `create_heartbeat`

**Allow:**
- Read-only and routine git, `gh` reads and `gh api` GET
- Issue writes: `gh issue create`, `edit`, `comment`, `close` and `gh label create`, because the workflow keeps its state in tickets
- Tests, linters and type checkers of the stack (`pytest`, `ruff`, `mypy`, Gradle tasks, `npm` and `pnpm` scripts, `tsc`, `vitest`, `eslint`), read-only `docker` commands, RTK read commands
- `WebSearch`, `.env.example`, and `WebFetch` for documentation domains

Broad rules such as `python *`, `node *`, `npx *` and `gh:*` are deliberately absent, because each allows arbitrary code. Installs, Docker writes, `curl` and deletes are in no list: the auto mode classifier judges them with the `autoMode.environment` text.

> [!IMPORTANT]
> Shell rules match command text. They are not a security boundary: another spelling or `sh -c` can get around them. That is why `bash-guard.js` exists as a second layer. For hard isolation, use the OS sandbox or a container such as the Paseo VPS host.

## Plugins and MCP

| Plugin | Why |
|---|---|
| `kotlin-lsp`, `pyright-lsp`, `typescript-lsp`, `rust-analyzer-lsp` | Language servers for the stacks. They cost no context. |
| `context7` | Current library docs instead of answers from memory |
| `chrome-devtools-mcp` | Screenshots and debugging of local dev servers, used by `ui-design.md` |
| `signalbox` | This plugin |

All except this plugin come from `anthropics/claude-plugins-official`. Other MCP servers: a self-hosted Scrapling server for blocked pages, and the Paseo MCP inside Paseo sessions. GitHub goes through `gh`, not an MCP server. `disableClaudeAiConnectors` is `true`.

## Models and settings

| Setting | Value | Reason |
|---|---|---|
| `model` | `sonnet` | Cheap default for daily work |
| `modelSettings` | Opus `medium`, Haiku `low` effort | Opus plans and reviews, Haiku searches |
| `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | `80` | Compact before the window gets crowded |
| `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW` | `350k` | Compaction measured against 350k tokens, also on larger windows |
| `env.IMPECCABLE_*` | `1` | No telemetry and update checks in impeccable |
| `permissions.defaultMode` | `auto` | A classifier handles routine actions. Deny and ask rules still apply. |
| `autoMode.environment` | `$defaults` + my context | Tells the classifier which GitHub account, secret manager, deploy targets and MCP servers are trusted, and which hosts are sensitive |
| `attribution` | empty | No `Co-Authored-By` or "Generated with" lines |
| `autoUpdatesChannel` | `stable` | No preview builds on the daily setup |
| `disableAllHooks` | `false` | The master switch for all hooks |

`settings.json` uses model aliases, so it does not go stale. The Paseo profiles need exact model ids. Check them after CLI updates.

## Agent sync and apply scripts

| Script | What it does |
|---|---|
| [`sync-agents.js`](../setup/scripts/agents/sync-agents.js) | Syncs from `AGENT_SOURCE_DIR` (default `~/.claude`) to agy, Codex, and OpenCode. Use `--only agy`, `--only codex`, or `--only opencode` to target one. OpenCode gets instructions and the explorer and implementer modes under `~/.config/opencode/`. |
| [`agy-extra.md`](../setup/scripts/agents/agy-extra.md), [`codex-extra.md`](../setup/scripts/agents/codex-extra.md) | Extra text per tool. For agy: the worker contract, the `STATUS:` format and a table that maps Claude tools to agy (Skill tool → read the skill file). |
| [`apply.js`](../setup/scripts/setup/apply.js) | One run per machine: pull `~/.claude`, run the agent sync, rebuild the Paseo config when it is stale (`--host windows-pc` or `macbook`, `--preset` or `PASEO_CONFIG_PRESET`). `--dry-run` shows a preview. Waits until you quit Paseo before it writes. |
| [`build-config.js`](../setup/scripts/paseo/build-config.js) | Merges the JSONC sources, validates them against the pinned schema, keeps local secrets of the old file, writes `~/.paseo/config.json` |
| [`apply.sh`](../setup/docker/paseo-vps/apply.sh) | The same for the VPS container. Runs on the VPS host and asks before it restarts the container. |

## Environment variables

The plugin needs no configuration. The optional scripts in `setup/` read these environment variables:

| Name | Required | Default | Description |
| --- | --- | --- | --- |
| `AGENT_SOURCE_DIR` | No | `~/.claude` | Folder with the rules, skills and guards. agy-only setups use `~/signalbox`. |
| `AGENT_GUARD_CONFIG` | No | `agent-guard.json` next to the hook | Policy file path for `agent-guard.js`. Set to `agent-guard.no-paseo.json` when you do not use Paseo. |
| `CLAUDE_CONFIG_REPO` | For sync | — | `owner/name` of your private config repo. `sync.sh` needs it for the first clone on a new machine. |
| `CLAUDE_CONFIG_BRANCH` | No | `master` | The only branch on which the sync hooks pull and push |
| `CLAUDE_CONFIG_PULL_ONLY` | No | — | `true` makes the machine pull only and never push (the VPS host uses this) |
| `CLAUDE_CONFIG_TOKEN` | No | — | Read-only token for the config repo in Claude Code cloud sessions |
| `AGENT_FORMAT_TRUSTED_ROOTS` | No | — | Folders where `format-on-edit.js` may run a local `prettier` for agents other than Claude |
| `PASEO_CONFIG_HOST` | No | — | Default `--host` for `build-config.js` (`windows-pc`, `macbook`, `vps`) |
| `PASEO_CONFIG_PRESET` | No | `both` | Default `--preset` for `build-config.js`, `apply.js` and VPS `apply.sh` (`both`, `claude-only`, `agy-only`) |
| `PASEO_HEALTH_URL` | No | `http://127.0.0.1:6767/api/health` | Health endpoint that `apply.js` checks before it writes the Paseo config |

The Paseo preset selects the profiles, the fallback and the CLIs in the VPS image. See [paseo.md](paseo.md#presets). The VPS host has its own variables (GitHub tokens, ntfy, limits). See [`.env.example`](../setup/docker/paseo-vps/.env.example).

## Sync across machines

On my machines `~/.claude` is a private git repo (branch `master`). This public repo is built from it by a weekly export. Its `.gitignore` is a **whitelist**: everything is ignored (`*`), and only config is added back. The same file is [`setup/claude-dir.gitignore`](../setup/claude-dir.gitignore).

Never synced: `.credentials.json`, `history.jsonl`, `projects/`, `sessions/`, `plugins/`, `cache/`, `backups/`, `file-history/`, `paste-cache/`, `shell-snapshots/`, `security/`, logs.

A new top-level folder is **ignored by default**. If a new file does not show up in `git status`, add it to the whitelist (`!dir/` and `!dir/**`, parent first). Check with `git check-ignore -v <path>`.

The VPS host pulls the same repo with a read-only token and never pushes. Do not put secrets into the `env` block of `settings.json`, because that file is synced.

### The public export

`export-public.js` in the private repo builds this repo. It copies only tracked files from a fixed list, removes private values, and fails closed on:

- a secret, a private domain, a hoster name or a local user path
- a symlink or a binary file
- a skill folder without a license file
- a plugin hook that calls a script that is not in the export
- a text replacement that no longer matches

The weekly GitHub Action pushes the result to a branch and opens a PR. Nothing reaches `main` without a review.

## Setting up a new machine

The easy way: give [INSTALL.md](../INSTALL.md) to Claude Code or agy. By hand:

1. Install Git, Node.js and Claude Code. On Windows, install Git for Windows so `bash` is Git Bash and not the WSL stub.
2. Install the plugin: `claude plugin marketplace add veqzo/signalbox`, then `claude plugin install signalbox@veqzo`.
3. Copy `setup/CLAUDE.md`, the rules you want and `setup/settings.json` into `~/.claude`. Replace my stack, accounts and hosts with yours, `autoMode.environment` first.
4. For formatting, install the tools the hook uses: `ruff`, `ktlint`, `rustfmt`, and `prettier` in each frontend project.
5. For the issue workflow, run `/setup-matt-pocock-skills` in each repo.
6. Optional sync: [INSTALL.md](../INSTALL.md) step 8.9. Optional Paseo: [paseo.md](paseo.md).
7. Optional Scrapling MCP. User-scope servers live in `~/.claude.json`, which is not synced. Pass a token through an environment variable, never inline:
   ```sh
   claude mcp add --scope user --transport http scrapling https://<your-scrapling-host>/mcp
   ```

## Maintaining the setup

- **New rule:** `rules/<name>.md` with a `paths:` list in the frontmatter. Quote the globs and use a YAML list. A rule without `paths:` is always loaded, so keep those few and short.
- **New skill:** `skills/<name>/SKILL.md` with `name` and `description`, plus a `LICENSE`. Run `sync-agents.js` so agy and Codex get it.
- **New agent:** `agents/<name>.md` with `name` equal to the file name, a one-sentence `description` (always loaded), `tools`, and `model` as an alias. Add it to `agent-guard.json` (and `agent-guard.no-paseo.json`).
- **New permission:** add it to the right list. `deny` and `ask` beat `allow`. Prefer specific patterns over `tool *`.
- **New hook:** a Node script that reads its input through `hook-io.js`, exits `2` to block and never throws. Register it with `${CLAUDE_PLUGIN_ROOT}` in the plugin. Test it with a sample payload first.
- **Paseo change:** edit the JSONC sources, never `~/.paseo/config.json`, then run the apply script on each host.
- **Next sync preview:** `git -C ~/.claude add -n -A`.

## Known limits

- **SessionEnd budget:** SessionEnd hooks get a short time budget. If pushes do not happen, `push.sh` may be cut off. It also runs on every `/clear`.
- Shell rules are best effort, see Permissions above.
- `ktlint` on Windows is often a `.bat` file. `format-on-edit.js` calls executables without a shell and skips it in that case.
- `web-research.md` expects the MCP server name `scrapling`.
- Paseo has no plugin hook for `respond_to_permission`. A worker that answers a permission prompt is stopped by its profile prompt only.
- The Paseo setup was tested with Paseo 0.18.2 and agy 1.5.22 and 1.5.23. Newer versions can change the config schema or CLI flags.
- Running agy inside Paseo can violate Google's Antigravity terms for consumer plans. See [paseo.md](paseo.md#accounts-and-cost).

## Rollback

- One file: `git -C ~/.claude checkout HEAD -- <path>`.
- Stop all automation: `"disableAllHooks": true` in `settings.json`.
- Turn off one plugin: set its `enabledPlugins` entry to `false`.
- Remove the plugin: `claude plugin uninstall signalbox@veqzo`.
- Undo an install from [INSTALL.md](../INSTALL.md): restore the `~/.claude.backup-<date>` folder.
- Paseo config: `build-config.js` keeps the previous file as `~/.paseo/config.json.bak`.
