# The GitHub Issues workflow

> [!NOTE]
> Part of [signalbox](../README.md). This page shows how a feature goes from an idea to a merged PR. The agents and hosts behind it are in [paseo.md](paseo.md). The skills are in [`plugin/skills/`](../plugin/skills).

Every piece of work lives in GitHub Issues. That is the main idea of this setup.

- The **spec issue** says what to build and why.
- Each **ticket** (a sub-issue of the spec) is one slice that an agent can build and test alone.
- **Progress comments** on the ticket say what is done and what comes next.
- The **branch** holds the code.

A session can end, a provider can reach its cap, or I can switch from the PC to the phone. The next agent reads the ticket and the branch, and continues.

The main session is the signal box. I talk to it, and it writes the spec and the tickets. It also sets the signals:

- A ticket with an open blocker stays red.
- A ticket without an open blocker turns green.

Each Paseo worker builds one green ticket in its own git worktree. It comments its progress on the ticket and starts no other agents. The [agent-policy](../setup/paseo/plugins/agent-policy/README.md) Paseo plugin enforces these rules and applies the usage caps. With both providers, it moves new agents to the other provider when one reaches its cap.

The tracks join at review. A push, a PR change and a merge each need my approval. The same guard hooks run in Claude Code, agy and Codex.

## Overview

```mermaid
flowchart TD
    accTitle: GitHub Issues workflow
    accDescr: Shape the idea, write a spec and create tickets. Paseo workers take tickets ready for agents. The main session takes tickets ready for people. Both paths lead to review, shipping and a retrospective.
    subgraph Shape["1 · Shape (with me)"]
        G["/grill-with-docs"] --> D[("GLOSSARY.md<br/>docs/adr/")]
    end
    subgraph Plan["2 · Plan"]
        S["/to-spec"] --> T["/to-tickets"]
    end
    subgraph Build["3 · Build (Paseo workers)"]
        W1["implementer<br/>ticket #12"]
        W2["implementer-fast<br/>ticket #13"]
        W3["implementer-hard<br/>ticket #14"]
    end
    subgraph Ship["4 · Review and ship"]
        R["/review"] --> P["/pr · /ship"]
    end
    Shape --> Plan
    T -->|ready-for-agent| Build
    T -->|ready-for-human| H["Main session"]
    Build -->|merge into integration branch| R
    H --> R
    P --> L["/retro"]
```

## One-time setup per repo

1. Run `/setup-matt-pocock-skills` in the repo. It records the issue tracker, the triage labels and the place for domain docs.
2. Create the labels the skills use. `ready-for-agent` and `ready-for-human` are the two that route work. `needs-triage`, `needs-info`, `bug`, `enhancement` and `wontfix` are for `/triage`.
3. Run `/worktree-setup` if you use Paseo. It writes `paseo.json` with a `setup` script (dependency install with the lockfile) and a `check` script. Every worker runs that `check` before each commit.

## Stage by stage

### 1. Shape the idea

`/grill-with-docs` interviews me about the plan, one hard question at a time. It writes the terms we agree on into `GLOSSARY.md` and each decision into an ADR under `docs/adr/`. Later agents read these files, so they use the same words I do.

Use `/grilling` alone when you only want to stress-test a decision and need no docs.

### 2. Write the spec

`/to-spec` turns the conversation into one issue. It does not interview again. It writes down what is already agreed and labels the issue `ready-for-agent`.

### 3. Slice it into tickets

`/to-tickets` splits the spec into thin vertical slices ("tracer bullets"). Each ticket is a sub-issue of the spec, names the tickets that block it, and gets the label `ready-for-agent`. I change a ticket to `ready-for-human` when it needs me. The open tickets without open blockers are the **frontier**: they can be built in parallel.

| Label | Meaning | Who builds it |
|---|---|---|
| `ready-for-agent` | Fully specified, has a clear test | A Paseo worker |
| `ready-for-human` | Needs a decision, a login, or judgment during the work | The main session with me |

### 4. Build

`/implement-spec` works through the whole spec:

1. It reads the spec and the tickets and finds the frontier.
2. It creates an **integration branch**.
3. For each frontier ticket it creates a Paseo worktree from the integration branch and starts a worker in it. At most three run at a time. The profile depends on the size: `implementer-fast`, `implementer` or `implementer-hard`.
4. The brief is short. It names the ticket, points to the spec, and names the check:

   ```text
   Implement #14 in owner/repo with the implement skill. Spec: #10. Check: npm run check (paseo.json).
   ```

5. The worker builds test-first, runs the check before each commit, posts one progress comment per step on the ticket, and ends with a fixed block:

   ```text
   STATUS: done | partial | blocked
   CHANGED: <file paths>
   CHECK: <command> -> <pass | fail: short reason>
   COMMITS: <short hashes, or none>
   NOTES: <open points, risks, questions>
   ```

6. The orchestrator runs the check again in the worker's worktree and reads the diff. Then it merges the branch into the integration branch, archives the worktree and starts the tickets that are now unblocked.

`/implement` does the same for one ticket in the current session.

Workers never push, never change tests to make them pass, and never start other agents. The last rule is enforced by the agent-policy plugin, not only by the prompt.

### 5. Review

`/review` compares the integration branch with a fixed point (the merge-base, a commit or a tag). Three reviewer passes run in parallel:

- **Bugs**: logic errors, races, edge cases, regressions.
- **Standards**: does the code follow the repo's own rules?
- **Spec**: does it do what the spec says, no more and no less?

With Paseo, the passes run as read-only `reviewer` agents, each in its own worktree. `reviewer-claude` takes security, data and release diffs.

A review has at most three rounds. Round 1 reads the whole branch. Rounds 2 and 3 read only the fix commits of the round before and look for bugs that a fix caused. Only an important finding (a bug, a hard break of a rule, a wrong spec implementation) starts a new round. A nit is listed once, and I choose which ones to fix. After three rounds with open important findings, the review stops and asks me.

### 6. Ship

- `/pr` writes the PR body from the full branch diff, with a test plan.
- `/ship` commits, runs the checks and pushes the current feature branch. Calling `/ship` **is** the approval for that one push. It never pushes `main` or `master` and never forces.
- Merging is a separate approval. A production deploy stays manual.

### 7. Learn

`/retro` reads the session and suggests changes to the agent environment: a missing automated check, a reviewer rule, a navigation pointer, an expensive tool call. A mechanical mistake gets a lint rule or a CI check, not a new line in a prompt.

## Ending a session

One task per session. When the task is done, I run `/clear`. When the context is full or the session limit is near in the middle of a task, `/handoff` writes a short handoff note. The ticket comments and the branch already carry most of the state, so the note stays small.

## Other entry points

| Skill | Use it when |
|---|---|
| `/triage` | New issues or external PRs come in. It sorts, labels, asks for missing info and writes agent-ready briefs. |
| `/diagnosing-bugs` | Something is broken or slow and the cause is not clear. |
| `/prototype` | A design question is easier to answer with throwaway code. |
| `/improve-codebase-architecture` | You want a list of places where a module could be deeper and simpler. |
| `/research` | You need facts from primary sources, saved as a Markdown file in the repo. |
