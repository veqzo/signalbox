---
title: Install
description: Install signalbox with the agent wizard or as a Claude Code plugin.
---

## Guided install (recommended)

Paste this prompt into **Claude Code** or the **Antigravity CLI (agy)**:

```text
Read https://raw.githubusercontent.com/veqzo/signalbox/main/INSTALL.md and follow it to set up my machine.
```

The wizard looks around first. Then it asks a few rounds of questions with detected defaults: your agents and hosts, your issue tracker (GitHub, GitLab or local Markdown), your stack, and whether you want machine sync. It shows a plan, backs up your existing config, and writes only after you approve. It also writes `.signalbox.json`, so a later run of the same prompt offers an update instead of a new install.

## Supported setups

| Feature | Claude only | Claude + Paseo | agy + Paseo | Claude, agy, OpenCode + Paseo |
| --- | :---: | :---: | :---: | :---: |
| Workflow skills (`/to-spec` … `/ship`) | Yes | Yes | Yes | Yes |
| Guard hooks | Yes | Yes | Yes | Yes |
| Claude Code plugin and `/verify` | Yes | Yes | — | Yes |
| Parallel workers | Claude subagents | Paseo profiles | Paseo profiles | Paseo profiles |
| Usage caps (agent-policy) | — | Yes | Yes | Yes |
| Provider fallback at a cap | — | — | — | Yes |
| OpenCode Go exploration and bounded implementation | — | — | — | Yes |
| Docker host for a VPS | — | Yes | Yes | Yes |

agy without Paseo is best effort: the skills, rules and guards work, but there are no parallel workers. Codex gets the rules, skills and guards through `sync-agents.js`.

## Claude Code plugin only

To install the Claude Code plugin with 28 skills, `security-reviewer`, `/verify`, guard hooks, and status band, run these commands.

```sh
claude plugin marketplace add veqzo/signalbox
claude plugin install signalbox@veqzo
```

The hooks require `node` on `PATH`. Restart Claude Code after installing.

:::note[Old plugin name]
Before this name, the plugin was `veqzo-setup@veqzo` in `veqzo/claude-code-setup`. GitHub redirects the old URL. Install `signalbox@veqzo` and remove `veqzo-setup@veqzo`, or run the wizard again.
:::

:::note[My stack]
The rules, permissions and auto mode text in `setup/` are written for my stack: Kotlin, Python, React, Docker on a VPS, OpenBao for secrets. The wizard adapts them to your stack. This is a personal project. It is not affiliated with or endorsed by Anthropic, Google or Paseo.
:::

## Full instructions

The complete agent install prompt lives in [`INSTALL.md`](https://github.com/veqzo/signalbox/blob/main/INSTALL.md).
