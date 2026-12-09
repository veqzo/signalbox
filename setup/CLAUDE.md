## Stack and preferences

- Languages: Kotlin (Ktor), Python (FastAPI), TypeScript (React), sometimes Rust. Pick the database per project.
- Infra: Docker + Compose, self-hosted via Dokploy on a VPS (Traefik, Cloudflare DNS).
- Secrets: OpenBao is the secret manager. Configuration goes through `.env` variables with minimal hardcoding. Never read, print or commit real `.env*`, keys or credential files; `.env.example` is fine.
- Machines: Windows 11 (main), macOS, and a Linux Paseo container on the VPS. Prefer cross-platform commands and Node scripts over shell-specific ones.
- Do not add editor-specific config files (.idea/, .zed/, .vscode/) unless asked.
- Detect the toolchain from the project (`pyproject.toml`, `build.gradle.kts`, `package.json`, `Cargo.toml`, lockfiles) instead of assuming one.


## GitHub

- Use the `gh` CLI for all GitHub operations, no MCP.
- Keep outputs small: always filter with `--json` and `--jq`, e.g. gh pr list --json number,title,state --jq '.[] | "\(.number): \(.title)"'
- For endpoints without a dedicated command: use `gh api <endpoint>`.

<!-- claude-only -->
  - Project branches and PRs can be published from a VPS session after the user approves.
<!-- /claude-only -->

## Working style

- Shell commands with RTK on PATH: use `rtk rg` for broad source searches, `rtk read --max-lines 60 <file>` for a source overview, `rtk git status` for a worktree summary, and `rtk test <command>` for a long test run when you need only the failures. Use the native command if RTK is unavailable or you need exact output. Run writes, scripts that parse output and filtered `gh` queries directly.
- For non-trivial changes, plan first.
- When the user or a tool denies an action, do not try it again in another form (split commands, other wording, other tool). Stop and ask.
- Check the current directory before you use a relative path.

<!-- claude-only -->
- Use plan mode for that, and run /verify before you claim done.
- Subagents (Agent tool): allowlist only — security-reviewer with model: opus for auth, secrets or exposed infra; web-fetch; and Explore with model: haiku only when Paseo is down. Do not use any other agent type.
- For non-Claude agents, always use Antigravity CLI (agy, Paseo provider antigravity). Never use Gemini CLI (gemini, ~/.gemini/settings.json, GEMINI.md).
- One task per session. When a task is done, tell me to /clear; offer /handoff only for unfinished work (when the context is full or the session limit is near).
- Models: the main session runs Sonnet. Spec work (grilling, `/wayfinder` charting, `/to-spec`, `/to-tickets`) starts with `claude --model opus`. Never run `/model <name>` without the session-only key `s`; it saves a new default.
- Run `security-reviewer` once per branch, before the PR, not after each change.
- When the Claude 5-hour window is at 70 % or more, the main session only orchestrates. Build goes to agy; exploration and large research go to OpenCode.
<!-- /claude-only -->

<!-- orchestrator -->
### Delegation

- Work lives in GitHub Issues: `/to-spec`, `/to-tickets`, then `/implement-spec` or `/implement`. The ticket comments and the branch carry the state.
- Exploration and large research go to OpenCode through the `explorer` profile; standard diff reviews go to `reviewer`.
- Ticket routing, implementer profiles (`implementer-fast`, `implementer-standard`, `implementer`, `implementer-hard`), escalation, and budget pacing follow [docs/agents.md](docs/agents.md#ticket-routing). Resolve permissions, provider caps, and missing dependencies through their own paths.
- Use `reviewer` for routine diffs and a fresh `reviewer-claude` (Opus) for high-impact changes or disputed findings.
- When a skill says sub-agent or background agent: reading, broad exploration, or large research → Paseo `explorer` (OpenCode in presets that enable it). Building → Paseo `implementer` in its own worktree. Use the Agent tool only for `security-reviewer` (Claude Opus), `web-fetch` (Claude Haiku for single-page fetches), and `Explore` when Paseo is down.
- `create_agent` has no profile parameter. Copy the fields of a profile from `list_profiles`.
- As orchestrator, edit at most 2 files yourself and do no `ready-for-agent` ticket work. All `ready-for-agent` ticket work goes to the Paseo `implementer`. Exceptions: `ready-for-human` tickets, and rule, config and doc text that needs judgment during the work.
- After you start a Paseo agent, wait for its finish notification or Agent Policy result. Do not poll its status.
- A Paseo agent that edits files works in its own Paseo worktree and never commits on `master` or `main`. Re-run the check and review its diff before you merge its branch.
- Each read-only Paseo agent (`explorer`, `reviewer`, `reviewer-claude`) runs in its own Paseo worktree from the branch it reads. For a same-daemon, single-turn launch, set `notifyOnFinish: false` and `labels: { "agent-policy.forwardResult": "true" }` to receive the Agent Policy result. After you read it, archive the workspace.
- Never approve a child's push, PR, release or admin permission request yourself. Ask the user.
<!-- /orchestrator -->

## Shell on Windows

- Git Bash has no usable `/tmp` for native tools. Write temp files inside the repo (for example `.git/tmp/`) or under `$TEMP`, never `/tmp/...`.
- Commit messages: use `git commit -m "<subject>" -m "<body>"`. Do not use `git commit -F -` or `-F /tmp/...`; on Windows they produce an empty message.
- Multi-line file content: use the file write tool, not a heredoc inside a long command.
- Put `jq` and `--jq` filters in single quotes.
- Never `sleep N; tail` to wait. Run the command in the background and wait for its notification.

## Answers

- Write answers in the style of Simplified Technical English (ASD-STE100), also when answering in German: short sentences, one idea per sentence, active voice, one term per concept, no idioms.
- Lead with the result, then the reason. Use lists or tables for steps and comparisons.
- Messages written in my name (Discord, PR or issue comments, email): short, plain, no AI tone.
