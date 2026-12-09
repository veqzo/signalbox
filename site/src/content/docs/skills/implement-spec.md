---
title: implement-spec
group: Build
runner: main session
provider: both
trigger: user only
upstream: true
sidebar:
  order: 1
---

## What it does

`implement-spec` builds a complete spec issue and its sub-issue tickets onto one integration branch. It reads the ticket dependency graph and finds the frontier of open tickets with no open blockers.

With Paseo, it creates a worktree from the integration branch for each frontier ticket and starts up to three workers in parallel. The route label selects `implementer-fast`, `implementer-standard`, or `implementer`. Each worker builds its ticket with [tdd](/skills/tdd/), runs the `check` script from `paseo.json`, posts progress comments on the ticket, and reports its status. The orchestrator checks each worktree, reviews the diff, merges the branch into the integration branch, archives the workspace, and starts newly unblocked tickets. [Ticket routing](/guides/agents/#ticket-routing)

Without Paseo, it follows the default steps using subagents for exploration, implementation, and merging.

## When to use it

Run `/implement-spec` when a spec has `ready-for-agent` tickets and you want an orchestrator to build all of them in parallel.

Do not run it inside a worker session. Workers build one ticket and never start other agents. Use [implement](/skills/implement/) instead when you want to build one ticket in the main session.

## Where it fits

`implement-spec` is the main Build step after planning:

- Before: [to-spec](/skills/to-spec/) writes the spec issue, and [to-tickets](/skills/to-tickets/) splits it into sub-issues with blocking links. Ensure `paseo.json` exists via [worktree-setup](/skills/worktree-setup/).
- During: workers follow [tdd](/skills/tdd/) for each ticket.
- After: once all tickets are merged into the integration branch, run [review](/skills/review/) before [pr](/skills/pr/) and [ship](/skills/ship/).

## Why it is in my setup

I use `implement-spec` when a feature has several tickets. The workers build them in parallel, each in its own Paseo worktree, and I do not have to manage the branches myself. The state lives in GitHub Issues and on the integration branch, so I can move the work between the main session and the Paseo workers when a provider hits its usage cap.
