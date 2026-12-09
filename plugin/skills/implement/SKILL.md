---
name: implement
description: "Implement a piece of work based on a spec or set of tickets."
disable-model-invocation: true
---

Implement the work described by the user in the spec or tickets.

If the user passes a ticket reference, fetch it from the issue tracker and state its title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run typechecking regularly, single test files regularly, and the full test suite once at the end.

The check command is the `check` script in `paseo.json`. If there is no such script, use the stack check in `AGENTS.md`. The check must pass before each commit.

Commit with the format in `rules/git-workflow.md`. After each step, post one short progress comment on the ticket: `gh issue comment <n> --body "..."`. Name the step, the commit and the next step. Another agent can continue from these comments and the branch.

Once done, commit your work to the current branch.

If you run as a Paseo worker (your brief came from another agent), do not review and do not start other agents. The orchestrator reviews the merged work. End with the `STATUS:` block from your instructions, if you have one.

Otherwise, when launching an implementer via Paseo (`create_agent`), read the ticket's `route:*` label with `gh issue view <n> --json labels --jq '.labels[].name'` when work starts, map it using `docs/agents.md#ticket-routing` (do not copy the table; a missing label maps to `implementer` with reason `no-label`), and pass `routing.label` (or `none` if missing) and `routing.ticket` in `labels`. Follow the escalation, `routing-outcome:` comment, label-change, and `regression` follow-up bug rules in `skills/implement-spec/SKILL.md`.

Otherwise, call the Skill tool with "review" to review the work. Commit any fixes on top.
