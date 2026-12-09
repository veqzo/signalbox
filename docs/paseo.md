# Paseo with Claude Code, OpenCode, and the Antigravity CLI

> [!NOTE]
> Part of [signalbox](../README.md). This page sets up the hosts and agents. The workflow that runs on them is in [workflow.md](workflow.md).

[Paseo](https://paseo.sh) runs coding agents on a host and lets me control them from any device. I run two hosts: the Windows PC and a Docker container on a VPS. A MacBook config exists too. Paseo Desktop on the Mac, the iPhone and the iPad connects to the hosts through Paseo's end-to-end encrypted relay.

```mermaid
flowchart TD
    accTitle: Paseo clients, hosts and workers
    accDescr: The clients connect to the Windows PC and VPS through the encrypted relay. Each host runs workers in separate worktrees. Workers use the GitHub CLI to access issues and branches.
    C["Paseo clients<br/>Mac · iPhone · iPad"] -->|"encrypted relay"| PC["Windows PC host"]
    C -->|"encrypted relay"| VPS["VPS host<br/>Docker, Dokploy"]
    PC --> A1["Claude Code · OpenCode · agy<br/>one worktree per worker"]
    VPS --> A2["Claude Code · OpenCode · agy<br/>one worktree per worker"]
    A1 -->|"gh, each push approved"| GH[("GitHub Issues<br/>and branches")]
    A2 -->|"gh, each push approved"| GH
```

All files live under [`setup/`](../setup/) with the same paths they have in `~/.claude`. The scripts expect `~/.claude` to be a git checkout of **your own private** config repo (see the optional sync in [INSTALL.md](../INSTALL.md)). Placeholders: `<owner>/<config-repo>` is that repo, `<app>` is the Dokploy app folder.

| Path | What it is |
| --- | --- |
| [`setup/paseo/`](../setup/paseo/) | Commented JSONC sources for `~/.paseo/config.json`: base config, one preset per provider setup, one overlay per host, the pinned schema |
| [`setup/paseo/plugins/agent-policy/`](../setup/paseo/plugins/agent-policy/README.md) | Paseo plugin: caps, role-based fallback, worker guard, read-only approvals, ticket handoff, ntfy alerts |
| [`setup/paseo/plugins/github-repo-access/`](../setup/paseo/plugins/github-repo-access/) | Paseo plugin: checks if the VPS token can read a repo |
| [`setup/scripts/paseo/build-config.js`](../setup/scripts/paseo/build-config.js) | Builds and validates `~/.paseo/config.json` from the JSONC sources |
| [`setup/scripts/setup/apply.js`](../setup/scripts/setup/apply.js) | One command per machine: pull `~/.claude`, sync the agents, rebuild the Paseo config |
| [`setup/scripts/agents/`](../setup/scripts/agents/) | `sync-agents.js` and the agy worker contract |
| [`setup/docker/paseo-vps/`](../setup/docker/paseo-vps/README.md) | Dockerfile, compose file, bootstrap and apply scripts for the VPS host |

## Presets

A preset fits the config to the providers you have. It sits between the base config and the host overlay.

| Preset | Profiles | Fallback at a cap | VPS image |
| --- | --- | --- | --- |
| `both` (default) | Claude, agy, and OpenCode Go | Claude and agy switch at their caps. OpenCode has its own cap. | Claude Code, agy, and OpenCode |
| `claude-only` | Every profile on Claude | Off | `INSTALL_AGY=false`, `INSTALL_OPENCODE=false` |
| `agy-only` | Every profile on agy | Off | `INSTALL_CLAUDE=false`, `INSTALL_OPENCODE=false` |

Pick it with `--preset` or `PASEO_CONFIG_PRESET`:

```sh
node ~/.claude/scripts/paseo/build-config.js --host windows-pc --preset claude-only --dry-run
```

A one-provider preset keeps the agent-policy caps and also writes the agent-policy settings with `providerMode` set to that provider and the fallback off. Going back to `both` sets `providerMode` to `auto` and turns the fallback on again. The profile ids stay the same in every preset, so skills and briefs work unchanged. Without Paseo, Claude Code uses its own subagents instead (see [INSTALL.md](../INSTALL.md), step 4).

## Accounts and cost

- **Claude:** sign in on every host with the same Claude subscription. All hosts share its usage limit. Leave extra usage off if you do not want extra cost. Do not use an API key.
- **OpenCode Go:** subscribe and connect OpenCode on each host that runs Go profiles. Use a separate `OPENCODE_GO_API_KEY` in the daemon environment for Agent Policy usage checks. [OpenCode Go setup](https://opencode.ai/docs/console/go/)
- **Antigravity:** each host uses **one** Google account, signed in through the official Antigravity CLI (`agy`). Leave paid credits and pay-as-you-go off. Agents use Gemini models only, because the Claude and GPT models inside agy have a separate, small quota. agent-policy alerts when that quota goes up.
- **Account switch:** always manual, with `/logout` and `/login` inside agy. agent-policy sends a hint at 85 % use, but it never switches accounts.
- **Not Gemini CLI.** This setup uses `agy` (`~/.gemini/config/`, `~/.gemini/antigravity-cli/`), never `gemini` (`~/.gemini/settings.json`, `GEMINI.md`).

> [!WARNING]
> **Google can suspend Antigravity accounts.** The [Antigravity FAQ](https://antigravity.google/docs/faq#can-i-use-antigravity-cli-headless-mode-in-third-party-coding-agents-or-automate-account-switching) excludes headless CLI use inside third-party coding agents and automated account switching for consumer plans. Section 6 of the [additional terms](https://antigravity.google/terms) names suspension or termination as a possible result of access through third-party software. Paseo describes its provider as an ACP integration with the official CLI, but I found no explicit permission for Paseo with a consumer Google plan. The safe path is Claude only in Paseo, and Gemini only in the official Antigravity app or CLI. Decide this for your own accounts.

## Profiles

Paseo profiles are saved agent settings. `create_agent` has no profile parameter, so the orchestrator copies the fields of a profile from `list_profiles`.

| Profile | Model (thinking) | Mode | Role |
| --- | --- | --- | --- |
| `planner` | Claude Opus 5.5 (medium) | `plan` | Plan changes and write briefs |
| `orchestrator` | Claude Sonnet 5.5 (medium) | `default` | Run the workflow and launch workers |
| `router` | Claude Opus 5.5 (medium) | `default` | Assess tickets and set route labels |
| `explorer`, `explorer-opencode` | OpenCode Go, DeepSeek V4.1 Flash (low) | `explorer-opencode` | Read-only exploration and large research |
| `implementer-fast` | OpenCode Go, DeepSeek V4.1 Flash (low) | `implementer-fast` | Build small, trusted tickets |
| `implementer-standard` | OpenCode Go, DeepSeek V4.1 Flash (high) | `implementer-fast` | Build bounded, trusted tickets |
| `implementer` | agy, Gemini Hydrogen (medium) | `full-access` | Build complex or unlabeled tickets |
| `implementer-hard` | agy, Gemini Neon (medium) | `full-access` | Escalate after a documented Hydrogen blocker |
| `implementer-claude` | Claude Sonnet 5.5 (medium) | `acceptEdits` | Manual fallback when agy reaches its cap |
| `reviewer` | agy, Gemini Hydrogen (medium) | `full-access` | Standard diff review with read-only role |
| `reviewer-claude` | Claude Opus 5.5 (medium) | `auto` | Review security, data, and release changes |

Every `implementer*` profile starts with the same system prompt: *"You are a worker. Implement the ticket in the brief. Start no other agents."* Read-only profiles start with `Read-only review.`, which agent-policy uses to detect them. Each read-only agent runs in its own Paseo worktree from the branch it reads, and the orchestrator archives that workspace after it reads the result. Exact model ids are in [`config.base.jsonc`](../setup/paseo/config.base.jsonc). Check them after CLI updates in **Settings → Providers**.

The agy reviewer has a read-only instruction and runs with full shell access. Permission enforcement applies when the provider issues a permission request. The Claude reviewer has permission checks in `auto` mode, and the OpenCode explorer has its own restricted mode.

## OpenCode Go

OpenCode Go runs the explorer and both bounded implementation profiles. Agent Policy selects GLM-5.3-Flash if Paseo reports DeepSeek V4.1 Flash unavailable. The two models share the Go allowance. New Go launches wait when the allowance reaches its cap.

Run the sync from your config source to generate the OpenCode instructions and modes. Use `--dry-run` to preview the paths before you apply it.

```sh
node ~/.claude/scripts/agents/sync-agents.js --only opencode
```

The sync writes `AGENTS.md` and the mode files under `~/.config/opencode/`. Sign in with `opencode auth login`, choose OpenCode Go, then check the provider and model in **Settings → Providers** in Paseo. Enable Agent Policy on the host. A missing usage key or a failed usage check gives an unknown reading. A provider limit message can still mark Go as capped.

The explorer permits ordinary file reads, listings, and selected read-only Git commands. The generated mode denies edits, delegation, and access through protected file tools. Both implementation profiles share an open shell with the OS user's access. Direct push and PR commands ask for approval. Use them only for trusted tickets in an isolated worktree on a host with limited credentials.

Paseo uses OpenCode Go first for workspace titles, branch names, commit messages, and PR drafts in `both`, followed by Hydrogen and Claude Haiku. Commit messages and PR drafts can send diff content to the selected provider.

See [Ticket routing](agents.md#ticket-routing) for the labels, eligibility rules, and handoffs.

## agent-policy

[agent-policy](../setup/paseo/plugins/agent-policy/README.md) runs inside the Paseo daemon.

| Feature | What it does |
| --- | --- |
| Caps | Antigravity 90 % for 5 hours and week. Claude 70 % for 5 hours and 80 % for week. OpenCode Go 90 % for 5 hours and week, 95 % for month. These measure usage. |
| Role fallback | Claude and Antigravity can switch at their caps in `both`. The plugin chooses the fallback model from the role. Single-provider presets wait for the reset. |
| Model allowlist | agy agents may use only the Gemini models in `geminiModels`. Others are rewritten to the fallback model. |
| Worker guard | Blocks `implementer*`, `explorer` and `reviewer*` agents from starting agents or creating workspaces. |
| Read-only approvals | For read-only profiles, approves read, list and search calls, read-only shell commands (checked by a strict grammar) and the `check` script at once. It denies every other request at once with a hint, so no request waits for me. |
| Ticket handoff | Optional. A supported worker that hits a usage limit can get one replacement in the same worktree for its ticket. |
| Routing guard | Enforces the ticket route and logs routing decisions. Limits the router to exploration, inspection, and routing writes on the current repo. |
| Alerts | Cap, fallback, guard and quota messages go to ntfy (`NTFY_URL`, optional `NTFY_TOKEN`). |

Known gap: Paseo has no plugin hook for `respond_to_permission`. So a worker answering a permission prompt is blocked by its profile prompt only.

## Windows PC as a host

Tested with Paseo 0.18.2, Claude Code 2.1.331 and agy 1.5.22.

1. Install Paseo Desktop, Git for Windows, `gh`, Node.js, and the CLIs for your preset. The default uses Claude Code, agy, and OpenCode. Check them with `Get-Command claude, agy, opencode, gh, node`. Restart Paseo after a change to `PATH`.
2. Run `gh auth login` and `gh auth setup-git`. Keep `~/.claude` on `master` (`git -C "$HOME/.claude" branch --show-current`). The apply script pulls only on that branch. `CLAUDE_CONFIG_BRANCH` selects another one.
3. Sign in to Claude Code with `claude` and `/login`. Sign in to agy in a new PowerShell window, then close it:

   ```powershell
   $env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
   agy
   ```

   Check: `agy usage --json` shows usage values, not an auth error.

4. Apply the config from a separate PowerShell window, not from a Paseo session. Look at the preview first:

   ```powershell
   node "$HOME/.claude/scripts/setup/apply.js" --host windows-pc --dry-run
   node "$HOME/.claude/scripts/setup/apply.js" --host windows-pc
   ```

   The script pulls `~/.claude`, runs `sync-agents.js` and checks `~/.paseo/config.json`. If the file is stale, it asks you to quit Paseo (**tray icon → Quit**). It never stops Paseo itself. Each step reports `ok`, `changed`, `preview`, `skipped` or `failed`. The last line must be `Done.`. Use the same script for every later update.

5. Set the absolute agy path for agent-policy, then restart Paseo:

   ```powershell
   [Environment]::SetEnvironmentVariable('AGY_COMMAND', (Get-Command agy).Source, 'User')
   ```

6. In **Settings → Plugins**, allow plugin execution and enable **agent-policy**. For the default preset, connect OpenCode Go and supply the daemon usage key. Check that **Usage** shows values for the active providers. [OpenCode Go](#opencode-go)
7. Create a pairing link in **Settings → Host → Devices → Relay**. See [Paseo: connectivity](https://paseo.sh/docs/connectivity) and [security](https://paseo.sh/docs/security).

On a Mac, `bash ~/.claude/scripts/setup/macbook.sh preview` and `... apply` do the same with `--host macbook`.

## VPS as a host

The VPS host is a Docker container that I deploy with Dokploy. It has no domain, published port, or Docker socket. The image pins Paseo, Claude Code, agy, OpenCode, `uv`, a JDK, and RTK. [Dockerfile](../setup/docker/paseo-vps/Dockerfile)

1. Create two fine-grained GitHub tokens with **Only select repositories** and keep them in your secret manager:
   - `GH_TOKEN`: **Contents** and **Pull requests** read and write for your project repos. Add **Issues** read and write, because workers comment on tickets. Do not include the config repo.
   - `CLAUDE_CONFIG_READ_TOKEN`: **Contents** read only for `<owner>/<config-repo>`. The container pulls settings, hooks and skills with it and can never push them.
2. Create a Compose service in Dokploy from your config repo, branch `master`, path `docker/paseo-vps/compose.yaml`. Use the variables in [`.env.example`](../setup/docker/paseo-vps/.env.example). Set `INSTALL_OPENCODE=false` for either single-provider preset. Also set `INSTALL_AGY=false` for `claude-only` or `INSTALL_CLAUDE=false` for `agy-only`. Leave the domain and port empty. Make sure agent branches cannot trigger production deploys.
3. Deploy and wait for **healthy** (`docker inspect -f '{{.State.Health.Status}}' paseo`). Run the bootstrap once. It sets up `gh` for git, clones `~/.claude` with the read token and installs the agy rules, hooks and skills:

   ```sh
   docker exec -it --user paseo paseo paseo-vps-bootstrap <owner>/<config-repo>
   ```

4. Write the Paseo config with the apply script from the Dokploy checkout:

   ```sh
   bash /etc/dokploy/compose/<app>/code/docker/paseo-vps/apply.sh
   ```

   It pulls `~/.claude` in the container, syncs the enabled agent files, and uses `PASEO_CONFIG_PRESET` for the config check and write. If the config is stale, it shows the changed keys and asks. Then it stops the container, writes the file from a one-off container without network, and starts it again. Run the copy from the Dokploy checkout because agents can change the container volume.

5. Sign in to the CLIs that the image has. Claude Code: `docker exec -it --user paseo paseo claude` and `/login`. Sign in to agy with the Google account of this host:

   ```sh
   docker exec -it --user paseo -e AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 paseo agy
   ```

   If agy shows no sign-in URL, add `-e SSH_CONNECTION=paseo` to this one command. Check: `docker exec --user paseo paseo agy usage --json` shows usage values.

   For OpenCode Go, run `docker exec -it --user paseo paseo opencode auth login`. Supply the separate usage key through the service environment.

6. Create the pairing link with `docker exec -it --user paseo paseo paseo daemon pair`. Allow plugins as on Windows.
7. Clone projects as user `paseo`, for example `docker exec -it --user paseo paseo gh repo clone <owner>/<project> /workspace/<project>`, and add `/workspace/<project>` in Paseo.
8. Keep both volumes on updates. `paseo-home` holds sign-ins, Paseo data, config and worktrees. `paseo-workspace` holds the project checkouts. Treat a backup of them like credentials. Details are in the [VPS reference](../setup/docker/paseo-vps/README.md).

> [!IMPORTANT]
> Agents and the daemon share the user `paseo` in the container. An agent with shell access can read the local sign-ins, files and the daemon API. The limit for GitHub writes is the token scope plus branch protection. Keep deploy keys and production credentials out of the container. Worktrees separate work. They are not a security boundary.

## Project setup for worktrees

Each Paseo worker gets a fresh git worktree, without `node_modules` or a virtual env. Run `/worktree-setup` once per project. It writes `paseo.json`:

```json
{
  "worktree": {
    "setup": ["npm ci", "uv sync --locked --directory api"]
  },
  "scripts": {
    "check": { "command": "npm run lint && npm test && uv run --directory api pytest" }
  }
}
```

The `setup` command runs when Paseo creates the worktree. The `check` script is the default check in every brief. See the [skill](../plugin/skills/worktree-setup/SKILL.md) for the exact format per stack.

## Paseo config

Edit only the JSONC sources, never `~/.paseo/config.json`. `build-config.js` merges [`config.base.jsonc`](../setup/paseo/config.base.jsonc) with the preset and then the host overlay (`windows-pc`, `macbook` or `vps`), validates the result against the [pinned schema](../setup/paseo/schema/paseo.config.v1.json), keeps the password hash, relay data and plugin approval of the old file, and saves it as `config.json.bak`. Commit and push the change, then run the apply script on each host.

| Area | Setting |
| --- | --- |
| Daemon | `127.0.0.1:6767`, relay on, no proxy in front |
| Profiles | The nine profiles above, with providers from the preset |
| Worktrees | Paseo default path. Project setup comes from each project's `paseo.json` |
| Runtime | The VPS turns off the web UI, dictation and voice mode |
| MCP | Paseo MCP for orchestration is on. GitHub goes through `gh`, not an MCP server |

Version updates and the schema refresh are in the [Paseo reference](../setup/paseo/README.md). How to write a Paseo plugin is in the [plugin guide](../setup/paseo/plugin-guide.md).

## GitHub writes from a session

1. An agent writes, checks and commits in its own worktree. Workers never commit on `main` or `master`. That needs no approval.
2. Issue comments, labels and new issues need no approval. Workers post their progress there.
3. A push needs one approval in the Claude Code dialog in Paseo. This works from the phone too. `/ship` approves exactly one push of the current feature branch.
4. Creating, updating or merging a PR is a separate approval each. A merge that triggers a production deploy I do myself.

The `ask` rules in [`settings.json`](../setup/settings.json) make these dialogs appear.

## One source for every agent

`~/.claude` is the source. [`sync-agents.js`](../setup/scripts/agents/sync-agents.js) writes the agy and Codex files and generates the OpenCode instructions and modes. The apply scripts run it on the hosts.

- Rules become native agy rules: `always_on` without `paths:`, `model_decision` with `paths:`.
- `<!-- claude-only -->` blocks stay out of agy. `<!-- orchestrator -->` blocks go to agy, so the `orchestrator` profile can run the workflow.
- `agy-extra.md` adds the worker contract and a tool translation table (Skill tool → read the skill file, sub-agent → Paseo `explorer`).
- Hook input and output are normalized, so `bash-guard.js` and the secret scan protect agy too. A test checks that agy gets the same guards as Claude.
- Size checks stop the sync when an agy file gets too large.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Provider not available | Diagnostics in **Settings → Providers**, absolute CLI path, version, sign-in, restart Paseo Desktop |
| Relay does not connect | Daemon runs, relay is on, outbound traffic works. Create a new pairing link. |
| agent-policy missing | Plugin execution allowed, plugin path exists on this host, plugin log |
| No Gemini numbers | `agy usage --json` as the daemon user. After an auth error, agent-policy re-checks on the next agent start and on its poll timer. **Settings → Agent policy → Refresh** checks at once. |
| A worker cannot start an agent | Intended. The worker guard blocks it. The orchestrator starts agents. |
| `[pull] skipped` | `~/.claude` is not on `master`. Switch the branch or set `CLAUDE_CONFIG_BRANCH`. |
| `[pull] failed` | `~/.claude` has local commits, so a fast-forward is not possible. Push or drop them. |
| `[paseo] failed: the daemon is still running` | Quit Paseo from the tray icon and run the script in its own terminal. |
| `build-config.js --check failed` | Schema error in the JSONC sources. Read the `Schema check failed` lines. |
| VPS container not healthy after `apply.sh` | `docker logs paseo --tail 50` |

## Sources

- [Paseo docs](https://paseo.sh/docs): [Docker](https://paseo.sh/docs/docker), [configuration](https://paseo.sh/docs/configuration), [Antigravity provider](https://paseo.sh/docs/supported-providers/antigravity), [plugins](https://paseo.sh/docs/plugins), [skills](https://paseo.sh/docs/skills)
- Google: [Antigravity FAQ](https://antigravity.google/docs/faq), [terms](https://antigravity.google/terms), [plans](https://antigravity.google/docs/plans)
- Anthropic: [Claude Code setup](https://code.claude.com/docs/en/setup), [permissions](https://code.claude.com/docs/en/permissions)
