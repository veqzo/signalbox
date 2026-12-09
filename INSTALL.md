# Install signalbox with an agent

This file is a prompt. Give it to a coding agent on your own computer. The agent installs signalbox for you, adapted to your agents, your tracker and your stack.

Paste this into **Claude Code** or the **Antigravity CLI (agy)**:

```
Read https://raw.githubusercontent.com/veqzo/signalbox/main/INSTALL.md and follow it to set up my machine.
```

The agent looks around first, then asks you a few rounds of questions with the detected answers filled in. It shows a plan, changes nothing before you agree, and backs up your current config before it writes. Run the same prompt again later to update.

---

## Instructions for the agent

You are installing signalbox from `https://github.com/veqzo/signalbox` on the user's own computer. The main session plans and writes GitHub issues. Paseo starts workers on Claude Code, OpenCode, or agy. Adapt the templates to the user's stack.

### Ground rules

- Talk to the user in the language they write in. Keep the steps in order.
- Change nothing before the user approves the plan in step 6. Steps 0 to 5 only read.
- Never read, print or copy credentials or secrets: `.env` files (except `.env.example`), `~/.claude/.credentials.json`, tokens in `~/.claude.json`, SSH keys, `~/.codex/auth.json`, `~/.gemini/` sign-in files, `~/.vault-token`, `~/.paseo/`. Note that they exist, nothing more.
- Do not read conversation history (`~/.claude/projects/*/*.jsonl`, `~/.claude/history.jsonl`). Memory files (`~/.claude/projects/*/memory/*.md`) are fine.
- The user runs Windows, macOS or Linux. Prefer `node` and `git` commands that work on all three. On Windows, the sync hooks need Git for Windows (Git Bash).
- Always write absolute paths into config. The scripts do not expand `~`.
- When you are not sure, ask. Give a recommended answer with each question.

### Step 0: Know which agent you are

Decide which agent runs this file. Use what you know about yourself, then confirm with the commands that exist:

| You are | Install path | Source folder |
| --- | --- | --- |
| Claude Code | Plugin plus `~/.claude` | `~/.claude` |
| Antigravity CLI (agy) | `sync-agents.js` writes `~/.gemini/config/` | `~/signalbox` (or the user's choice) |
| Another agent (Codex, ...) | Ask the user to run this file in Claude Code or agy. Codex can get the skills and rules later (step 8.6). | — |

The **source folder** holds the rules, skills and guard scripts for every agent. The setting `AGENT_SOURCE_DIR` names it. Its default is `~/.claude`.

### Step 1: Install or update?

Look for `.signalbox.json` in `~/.claude/` and in `~/signalbox/` (and in `AGENT_SOURCE_DIR` if it is set). If one exists, this is an **update**:

1. Read it. It holds the installed commit, the preset and the answers from the last run.
2. Clone the repo (step 2), then show the user what changed since that commit: `git -C <clone> log --oneline <commit>..HEAD` and `git -C <clone> diff --stat <commit>..HEAD -- setup plugin`.
3. Ask: update with the saved answers (recommended), change some answers, or reinstall.
4. With saved answers, skip step 5 and reuse the answers. Plan only the files that changed (step 6), then continue at step 7.

Also look for the old plugin `veqzo-setup@veqzo` (`claude plugin list`). If it is installed, this is a **migration**: the plan in step 6 removes `veqzo-setup@veqzo` and installs `signalbox@veqzo`, and changes `enabledPlugins` in `settings.json` the same way.

### Step 2: Get the repo

Clone it into a temporary folder, not into the source folder:

```
git clone --depth 50 https://github.com/veqzo/signalbox.git <temp>/signalbox
```

| Path | What it is |
| --- | --- |
| `plugin/` | Claude Code plugin `signalbox` with 28 skills, the `security-reviewer` subagent, `/verify`, guard hooks, and a status band |
| `setup/CLAUDE.md`, `setup/rules/`, `setup/settings.json` | The author's global preferences, 11 rules and permissions. Templates, not copies. |
| `setup/scripts/hooks/`, `setup/scripts/lib/` | Guard hooks (`bash-guard.js`, `agent-guard.js` with `agent-guard.json` and `agent-guard.no-paseo.json`), sync hooks, secret gate |
| `setup/scripts/agents/sync-agents.js` | Writes agy and Codex configuration and generates the OpenCode instructions and modes |
| `setup/paseo/` | Paseo config sources: `config.base.jsonc`, `presets/` (`both`, `claude-only`, `agy-only`), `hosts/`, the `agent-policy` plugin |
| `setup/scripts/paseo/build-config.js`, `setup/scripts/setup/apply.js` | Build and apply the Paseo config |
| `setup/docker/paseo-vps/` | Paseo host in Docker for a VPS |

Read `README.md`, `docs/workflow.md` and, if Paseo comes into play, `docs/paseo.md` in the clone.

### Step 3: Look around (read only)

Collect facts. Do not ask for anything you can find yourself.

1. **Agents:** `claude --version`, `agy --version`, `opencode --version`, `codex --version`, `paseo --version`. Use status commands to check sign-in. Treat auth files as credentials.
2. **Tools:** `git`, `node`, `gh`, `glab`, `docker`, and the stack tools: `python`, `uv`, `java`, `gradle`, `npm`, `pnpm`, `yarn`, `bun`, `go`, `cargo`, `ruff`, `ktlint`, `prettier`, and secret managers (`bao`, `vault`, `op`, `doppler`).
3. **Existing config:** `~/.claude/` (`CLAUDE.md`, `settings.json`, `rules/`, `skills/`, `claude plugin list`), `~/.gemini/config/` (`AGENTS.md`, `rules/`, `skills/`), `~/.codex/AGENTS.md`. Is the source folder a git repo (`git -C <dir> remote -v`)?
4. **Projects:** ask for one to five project folders (or none). In each, read manifests and config only: `package.json`, lockfiles, `pyproject.toml`, `build.gradle.kts`, `go.mod`, `Cargo.toml`, `Dockerfile`, `compose*.yml`, `.github/workflows/`, and `git remote -v` (GitHub, GitLab or none). Do not open `.env` files.

Show a short table of what you found: OS, agents and versions, Paseo, languages and frameworks, package managers, deploy, secret manager, git hosts, existing config. Say what you could not find out.

### Step 4: Map the answers to a preset

The agents decide the **preset**. It controls the Paseo profiles, the provider fallback, the CLIs in the VPS image and the subagent guard.

| Agents | Paseo | Preset | Subagent guard | Workers |
| --- | --- | --- | --- | --- |
| Claude only | no | — | `agent-guard.no-paseo.json` | Claude subagents (`general-purpose` on Sonnet, `Explore` on Haiku) |
| Claude only | yes | `claude-only` | `agent-guard.json` | Paseo profiles on Claude |
| agy only | yes | `agy-only` | — (no Claude Code) | Paseo profiles on agy |
| Claude Code, agy, OpenCode Go | yes | `both` | `agent-guard.json` | Claude and agy with cap fallback, plus Go exploration and bounded implementation |
| agy only | no | — | — | None. Best effort: skills, rules and guards only. |
| Both | no | — | `agent-guard.no-paseo.json` | Claude subagents; agy gets skills, rules and guards |

### Step 5: Interview

Ask in this order. One round per topic, up to five numbered questions per round. Fill in the detected answer as the recommendation, so the user can accept with one word. Skip a question that the facts already answer.

1. **Agents and providers:** Which agents do they use (Claude Code, agy, OpenCode, Codex)? Which subscriptions do they have? Confirm the row in step 4. Warn now if agy is in play with Paseo: Google's Antigravity terms exclude headless CLI use inside third-party coding agents for consumer plans and name account suspension as a possible result. The user decides.
2. **Paseo and hosts:** Do they use Paseo, or want it? Which hosts: this computer (`windows-pc`, `macbook`, or a new host file), a VPS in Docker? Usage caps per provider (keep the defaults if unsure).
3. **Tracker:** Where do they keep work: GitHub Issues (`gh`), GitLab Issues (`glab`), or local Markdown files in `.scratch/` (no remote needed)? Recommend the host of their project remotes. Which projects get the workflow?
4. **Stack:** languages, frameworks, database, frontend, deploy target, secret manager. Which scoped rules apply (`python.md`, `kotlin.md`, `mongodb.md`, `docker.md`, `frontend.md`, `ui-design.md`, `security.md`, `testing.md`; recommend `security.md` and `testing.md` for everyone)? A stack without a rule (Go, PostgreSQL) gets a new rule in step 8.3. Answer style, and how much the agent may do without asking.
5. **Machine sync:** keep the source folder in their own **private** git repo, so every machine gets the same config? Which repo? Is this machine pull-only (for example a VPS)?

If the source folder already has content, also ask: **merge** (keep the user's files, add signalbox, ask on each conflict; recommended) or **replace** (after the backup).

### Step 6: Plan and approval

Show the plan: the preset, every file you will create or change, the plugins and tools you will install, and what you will skip. For a merge or an update, show the conflicts and your proposed resolution. Wait for an explicit yes. If the user changes the plan, show it again.

### Step 7: Back up

Copy what exists to `<folder>.backup-<YYYYMMDD-HHMM>/` next to it: from the source folder `CLAUDE.md`, `settings.json`, `rules/`, `agents/`, `commands/`, `skills/`, `scripts/`, `.gitignore`, `.signalbox.json`; from `~/.gemini/config/` `AGENTS.md`, `rules/`, `skills/`, `hooks.json`; from `~/.codex/` `AGENTS.md`. Get the time stamp with `node -e "console.log(new Date().toISOString().slice(0,16).replace(/[-:]/g,'').replace('T','-'))"`. Make a backup only when there is something to copy. Tell the user the path.

### Step 8: Install

Do only the parts that the plan names.

1. **Claude Code plugin** (Claude Code only):
   ```
   claude plugin marketplace add veqzo/signalbox
   claude plugin install signalbox@veqzo
   ```
   For a migration, first `claude plugin uninstall veqzo-setup@veqzo`, then `claude plugin marketplace update veqzo`. Do this before step 8.4: the CLI writes `enabledPlugins` and `extraKnownMarketplaces` into `settings.json` itself, so read the file again afterwards. Skills appear as `signalbox:<name>`. If a user skill has the same name, ask which one to keep. Plugin hooks load at the next start of Claude Code.

2. **`CLAUDE.md`** in the source folder: write it from the interview. Use `setup/CLAUDE.md` for structure and tone: short, one line per preference, stack detail in rules. Replace the author's stack, infra and secret manager.
   - Without Paseo: remove the `Delegation` section (inside `<!-- orchestrator -->` markers) and the VPS line in the GitHub section. Change the subagent line in "Working style" to: `general-purpose` (Sonnet) for building and `Explore` (Haiku) for broad searches; `security-reviewer` and `web-fetch` as before.
   - With agy, OpenCode, or Codex, keep the `<!-- claude-only -->` and `<!-- orchestrator -->` markers for `sync-agents.js`.
   - Remove "Shell on Windows" without a Windows machine, and the RTK line without RTK. Keep it under about 50 lines. On merge, keep the user's line where two lines cover the same topic.

3. **Rules** into `<source>/rules/`: `coding-style.md`, `git-workflow.md` and the scoped rules for the stack. In each copied rule, replace or remove the author's specifics (`OpenBao`, `Dokploy`, `Traefik`, `Cloudflare`, `Ktor`, `Motor`, `PyMongo`, `Gradle`, `Testcontainers`, `Scrapling`, `chrome-devtools`). Rewrite the "Dokploy and Traefik" section of `docker.md` for their deploy target. Copy `web-research.md` only if they have a similar fetch MCP server. Keep the `paths:` frontmatter. A new stack rule follows the shape of `python.md`, under about 80 lines; show it to the user.

4. **`settings.json`** (Claude Code only): start from `setup/settings.json` and write the merge as one small `node` script that reads both files and writes the result.
   - `permissions`: keep `deny` and `ask`. Remove `PowerShell(...)` entries without Windows. Swap tools the user does not have for theirs (`bao` → `vault`/`op`/`doppler`, `mongosh` → `psql`). In `allow`, drop tools they do not have and add the routine commands of their stack.
   - Tracker: the setup allows issue writes (`gh issue create|edit|comment|close`, `gh label create`) without a prompt. For GitLab, add the `glab issue` equivalents. Ask if they want that, or move them to `ask`.
   - `autoMode.environment`: rewrite every line except `$defaults` with the user's facts.
   - `enabledPlugins`: `signalbox@veqzo`, `context7@claude-plugins-official`, and the LSP plugins for their languages.
   - **Subagent guard without Paseo:** copy `setup/scripts/hooks/agent-guard.no-paseo.json` to `<source>/agent-guard.json` and set `env.AGENT_GUARD_CONFIG` to its absolute path. With Paseo, set nothing; the plugin uses its own `agent-guard.json`.
   - `attribution`, `model`, `theme`: ask, or keep. Never put a secret into `env`.
   - Validate: `node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" <path>`.

5. **agy** (when agy is in play):
   - Copy into the source folder: `setup/scripts/` (hooks, lib, agents) and every folder of `plugin/skills/` into `<source>/skills/`, with its `LICENSE` and `THIRD_PARTY_NOTICES.md`. In Claude-plus-agy setups the source folder is `~/.claude`, and the plugin already has the skills; copy them anyway, because agy reads skills from the source folder.
   - If the source folder is not `~/.claude`, set `AGENT_SOURCE_DIR` to its absolute path for the user: on Windows `setx AGENT_SOURCE_DIR "<path>"`; on macOS and Linux an `export` line in the shell profile. Show the line before you write it.
   - Run `node <source>/scripts/agents/sync-agents.js --only agy --dry-run`, show the output, then run it without `--dry-run`. It writes `~/.gemini/config/AGENTS.md`, `rules/`, skill links and `hooks.json`.

6. **Codex** (optional): `node <source>/scripts/agents/sync-agents.js --only codex --dry-run`, then without `--dry-run`. Skills with `disable-model-invocation: true` are left out. Hooks and permissions do not exist in Codex in the same form; say so in the report.

7. **Paseo** (only with Paseo; ask again before you start, because it installs tools and signs in accounts):
   - Copy `setup/paseo/`, `setup/scripts/paseo/` and `setup/scripts/setup/` into the source folder with the same paths. Replace the author's values in `paseo/hosts/` and the caps with the user's. Never write a token into these files.
   - Build with the preset from step 4: `node <source>/scripts/paseo/build-config.js --host <host> --preset <preset> --dry-run`. Show the output. Set `PASEO_CONFIG_PRESET` (and `PASEO_CONFIG_HOST`) for the user, the same way as `AGENT_SOURCE_DIR`.
   - Apply only after the user quits Paseo and agrees: `node <source>/scripts/setup/apply.js --host <host>`. A one-provider preset also writes the agent-policy settings with the fallback off.
   - In Paseo, the user enables **agent-policy** in **Settings → Plugins** and signs in to the CLIs for the selected preset.
   - With OpenCode Go, preview the generated files with `node <source>/scripts/agents/sync-agents.js --only opencode --dry-run` before applying. The user connects Go with `opencode auth login` and supplies `OPENCODE_GO_API_KEY` through the daemon environment for usage checks. Show the explorer and implementer modes and explain shell access before enabling Go workers. [OpenCode Go setup](docs/paseo.md#opencode-go)
   - **VPS:** follow `setup/docker/paseo-vps/README.md`. Set `PASEO_CONFIG_PRESET` and match `INSTALL_CLAUDE`, `INSTALL_AGY`, and `INSTALL_OPENCODE` to it. Set `INSTALL_OPENCODE=false` for `claude-only` and `agy-only`.

8. **Tracker and workflow:** `/setup-matt-pocock-skills` is a manual skill, so you cannot start it as a command. Read `plugin/skills/setup-matt-pocock-skills/SKILL.md` (with the templates next to it) and follow it in each project from step 5, with the tracker answer filled in. It writes `docs/agents/issue-tracker.md`, `docs/agents/triage-labels.md` and `docs/agents/domain.md`, and creates the labels `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human` and `wontfix`. With Paseo, also follow `plugin/skills/worktree-setup/SKILL.md` per project, so each worker worktree installs dependencies and has a `check` script.
   - For GitHub ticket routing, copy the [Ticket routing section](docs/agents.md#ticket-routing) into each project's `docs/agents.md`. Keep the heading so `/route-tickets` and `/implement-spec` can find the rules.

9. **Machine sync** (optional): copy `setup/scripts/hooks/sync.sh`, `push.sh`, `secret-gate.js` and `setup/scripts/lib/secret-scan.js` into the source folder. Copy `setup/claude-dir.gitignore` to `<source>/.gitignore`. It is a whitelist; without it `push.sh` would push credentials and history. Add `paseo/` and `docker/` only with Paseo. Merge the `hooks` block of `setup/settings.sync-hooks.json` into `settings.json` and set `env.CLAUDE_CONFIG_REPO`. For agy only, the sync hooks do not run by themselves; tell the user to run `bash <source>/scripts/hooks/sync.sh` before a session. First push: `git init -b master`, add the remote, `git add -A`, run `node scripts/hooks/secret-gate.js` inside the source folder (it must exit 0), show `git status`, commit, push.

10. **Write `.signalbox.json`** into the source folder:
    ```json
    {
      "version": 1,
      "commit": "<git -C <clone> rev-parse HEAD>",
      "installedAt": "<ISO time>",
      "sourceDir": "<absolute path>",
      "preset": "both | claude-only | agy-only | none",
      "agents": { "claude": true, "agy": true, "opencode": true, "codex": false },
      "paseo": { "hosts": ["windows-pc"], "vps": false },
      "tracker": "github | gitlab | local",
      "projects": ["<absolute path>"],
      "stack": { "rules": ["python.md", "security.md", "testing.md"] },
      "sync": { "repo": "<owner>/<name>", "pullOnly": false }
    }
    ```
    No secrets, no tokens. It is not synced (the whitelist `.gitignore` leaves it out), because hosts differ per machine.

### Step 9: Verify

- Every JSON file you wrote parses.
- Claude Code: `claude plugin list` shows `signalbox@veqzo` enabled and no `veqzo-setup@veqzo`. The guard blocks a force push (prints `2`); if a guard stops you, ask the user to run it in a normal terminal:
  ```
  node -e "const { spawnSync } = require('child_process'); const command = 'git push --' + 'force'; const r = spawnSync('node', [process.argv[1]], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' }); console.log(r.status)" <plugin-folder>/scripts/hooks/bash-guard.js
  ```
  `<plugin-folder>` is the `installPath` of `signalbox@veqzo` in `~/.claude/plugins/installed_plugins.json`.
- Without Paseo: the subagent guard allows `general-purpose` and pins it to Sonnet:
  ```
  node -e "const { spawnSync } = require('child_process'); const r = spawnSync('node', [process.argv[1]], { input: JSON.stringify({ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } }), encoding: 'utf8', env: { ...process.env, AGENT_GUARD_CONFIG: process.argv[2] } }); console.log(r.stdout)" <plugin-folder>/scripts/hooks/agent-guard.js <source>/agent-guard.json
  ```
- agy: `~/.gemini/config/AGENTS.md` starts with the sync marker, and `~/.gemini/config/hooks.json` points into the source folder.
- OpenCode Go: confirm the generated explorer and implementer modes and check that Paseo lists the Go models. Check the usage reading in Agent Policy without displaying the key.
- Paseo: `build-config.js --check` exits 0 after the apply, and the profiles show up in Paseo with the preset's provider.
- Tracker: `docs/agents/issue-tracker.md` exists in each chosen project; for GitHub, `gh label list` shows the five labels.
- Sync: `git -C <source> status` shows no credentials, history or `projects/` as tracked or staged.
- Tell the user to restart their agents. Rules with `paths:` load only when the agent reads a matching file.

### Step 10: Report

Tell the user:

- The preset, and what you installed and changed, file by file.
- What you skipped, and why.
- The backup path, and how to roll back: restore the backup, then `claude plugin uninstall signalbox@veqzo` and, for agy, run `sync-agents.js --only agy` again from the restored source folder.
- How to update: run this file again. It finds `.signalbox.json` and offers an update. The plugin also updates with `claude plugin marketplace update veqzo` and `claude plugin update signalbox@veqzo`.
- How to start: `/grill-with-docs` or `/to-spec` in a project, then `/to-tickets` and `/implement-spec`. See `docs/workflow.md`.
- That the skills belong to their authors (`plugin/skills/THIRD_PARTY_NOTICES.md`), and that this setup is not affiliated with Anthropic, Google or Paseo.

Delete the temporary clone from step 2 at the end, but only if you made it.
