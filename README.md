<div align="center">
  <h1>signalbox</h1>
  <!-- Keep the tagline the same as site/src/lib/tagline.mjs. site/tests/tagline.test.mjs checks it. -->
  <p><strong>Run Claude Code, OpenCode, and agy as one team.</strong><br>Specs and tickets in GitHub Issues, parallel workers in Paseo, guards in every agent.</p>
  <p>
    <a href="https://docs.veqzo.dev"><strong>Docs site: docs.veqzo.dev</strong></a>
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/veqzo/signalbox?style=flat" alt="License" /></a>
  </p>
</div>

<p align="center">
  <img src="docs/assets/track-panel.svg" alt="Track panel: a spec splits into ticket tracks with signals and workers on Claude or agy, the tracks join at review, and the line ends at ship" width="100%">
</p>

The flow is Shape → Plan → Build → Review and ship. The main session writes the spec and tickets. Paseo starts each worker in its own git worktree. OpenCode Go handles broad exploration and small, trusted edits. The main session reviews and merges the work. [Agent profiles and routing](docs/paseo.md#profiles)

## Install

Paste this into a Claude Code or agy session:

```text
Read https://raw.githubusercontent.com/veqzo/signalbox/main/INSTALL.md and follow it to set up my machine.
```

The wizard asks about your agents, hosts, issue tracker and stack. It shows a plan, backs up your config, and changes nothing before you approve. See [INSTALL.md](INSTALL.md) and the [Install page](https://docs.veqzo.dev/install/).

To install only the Claude Code plugin:

```sh
claude plugin marketplace add veqzo/signalbox
claude plugin install signalbox@veqzo
```

The hooks need `node` on `PATH`. Restart Claude Code after the install.

> [!WARNING]
> Google's Antigravity terms exclude headless CLI use inside third-party coding agents for consumer plans, and name account suspension as a possible result. Running agy inside Paseo carries that risk. See [docs/paseo.md](docs/paseo.md#accounts-and-cost). The Claude-only setups do not use agy.

## License

My own work is released under the [MIT License](LICENSE). It comes with no warranty. Read any hook that runs commands or pushes to git before you turn it on.

The skills keep their own licenses. [`plugin/skills/THIRD_PARTY_NOTICES.md`](plugin/skills/THIRD_PARTY_NOTICES.md) lists upstream, commit and license for each skill, and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) covers the other files. The Docs site credits each source on its home page and on each Skill page.
