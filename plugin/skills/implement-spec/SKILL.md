---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code."
disable-model-invocation: true
---

You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

The goal is the entire spec implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes work.

The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed.

Start every subagent with a fresh context window.

Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

**Implementer subagents** should be run in the background where possible for maximum concurrency.

<!-- orchestrator -->
## With Paseo

When the Paseo tools are available, use them instead of subagents. The steps below stay the same, with these replacements:

| Upstream role | With Paseo |
|---|---|
| exploration subagent | `create_agent` with the `explorer` profile settings (read-only) |
| implementer subagent | `create_workspace` (`isolation: worktree`, `mode: branch-off`, base: the integration branch), then `create_agent` in it with the profile mapped from the ticket's `route:*` label via `docs/agents.md#ticket-routing` |
| merger subagent | none: you merge yourself |
| `code-review` | call the Skill tool with `review` |

- Run at most 3 implementer agents at the same time.
- **Routing by label:** Read the ticket's `route:*` label with `gh issue view <n> --json labels --jq '.labels[].name'` when work starts, and map it using `docs/agents.md#ticket-routing` (do not copy the table or make routing judgments). Pass `routing.label` (the `route:*` label, or `none` if missing) and `routing.ticket` (the ticket number) in `labels` on every `create_agent` call. A ticket without a `route:*` label goes to `implementer` with reason `no-label`. Never change a `route:*` label except through the escalation chain; ask the user when the spec or ticket is unclear.
- **Escalation:** On a failure without a usage limit (check fails, reviewer rejects, or worker gives up), go one tier up at once, one attempt per tier (`fast` -> `standard` -> `implementer`). The new worker continues in the same worktree with the failure evidence. `implementer-hard` stays behind the existing blocker rule.
- **Outcome comment:** When the ticket ends, post one `routing-outcome:` comment on the ticket (`gh issue comment <n> --body "..."`) with `label`, `profile`, `model`, `result`, `first-try-check`, `review-rounds`, `findings`, `attempts`, `path`, and `reasons`, for example: `routing-outcome: label=route:standard profile=implementer-standard model=opencode-go/deepseek-v4.1-flash result=merged first-try-check=yes review-rounds=1 findings=0/1/2 attempts=2 path=fast>standard reasons=escalated`.
- **Follow-up bugs:** Add the `regression` label and include `Regression of #n` in the issue body.
- The brief gives the ticket number and context pointers. It tells the agent to build that ticket with the Skill tool `tdd`, as the upstream steps say. Do not tell it to call `implement`: that skill is user-only. It names the check: the `check` script in `paseo.json`. If dependencies are missing, the agent runs the `paseo.json` setup first.
- After you start an agent, wait for its finish notification. Do not poll its status.
- When an agent finishes, read its `STATUS:` block. Re-run the check in its worktree and read its diff. Then merge its branch into the integration branch locally. Fix small conflicts yourself. Start a new agent for large ones.
- After the merge, archive the workspace and delete its branch.
- Pushes, PRs and issue changes follow `rules/git-workflow.md`: ask first.

Without Paseo, follow the upstream steps as written.
<!-- /orchestrator -->

## Steps

1. Read the spec and tickets to understand the task graph.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Create the integration branch. If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge in step 5 (a branch with no commits ahead of main can't open one), marked as closing the spec and tickets.

4. Use a fresh **implementer subagent** for each ticket, each in its own worktree on its own branch. Each implementer subagent:
   - confirms its worktree is based on the integration branch before starting, and resets onto it if not;
   - calls the Skill tool with `tdd` to build the ticket;
   - merges the integration branch tip into its own branch before reporting done

5. Once an **implementer subagent** completes, merge its work to the integration branch with a **merger subagent**.

6. If this changes the **frontier** of available tickets, kick off more **implementer subagents** to work on the new tickets. This allows for maximum concurrency.

7. Once all tickets are complete, call the Skill tool with `review` on the integration branch. Fix all issues raised by the code review in a single fresh **implementer subagent**.

8. If a draft PR exists, comment the code review's reports on it and mark it ready for review. Otherwise, resolve each ticket the way the issue tracker closes work, and report the integration branch.

9. Clean up all **implementer subagent** worktrees.
