---
name: route-tickets
description: "Set route:* labels and a ## Routing fact section on ready-for-agent GitHub tickets using docs/agents.md#ticket-routing."
argument-hint: "[#<spec> | #<n>... ] [--relabel]"
---

# Route Tickets

Read `docs/agents.md#ticket-routing` for the criteria, exclusion list, and `route:*` labels. Do not hardcode or duplicate those rules.

Start no implementer. This skill only inspects tickets, gathers facts, applies one `route:*` label, and updates the `## Routing` section.

## 1. Select tickets

Parse the arguments (`--relabel` may be combined with any form):

- **No ticket arguments:** all open `ready-for-agent` issues (`gh issue list --state open --label ready-for-agent --json number,title,labels`).
- **`#<spec>`:** open `ready-for-agent` child issues of `<spec>` (`gh api --paginate 'repos/{owner}/{repo}/issues/<spec>/sub_issues' --jq '.[] | select(.state == "open" and any(.labels[]; .name == "ready-for-agent")) | {number, title, labels: [.labels[].name]}'`).
- **Ticket list (`#a #b`):** the listed issue numbers.

Without `--relabel`, skip any ticket that already has a `route:*` label.

## 2. Gather facts per ticket

For each selected ticket, read its full body and comments (`gh issue view <n> --json number,title,body,labels,comments`).

Find these facts:

- **Expected files:** files likely touched (with count). If the ticket does not name the files, launch one read-only Paseo `explorer` agent for that ticket (copy the `explorer` profile from `list_profiles`, run in its own worktree with `notifyOnFinish: false` and `labels: { "agent-policy.forwardResult": "true" }`, then archive the workspace after reading the result). Without Paseo, inspect the repo directly.
- **Modules:** number and names of modules/packages affected.
- **Tests:** existing tests covering the change, or named tests/checks per acceptance criterion.
- **Exclusion hits:** any match against the exclusion list in `docs/agents.md#ticket-routing`, or `none`.

## 3. Choose label and update the issue

Match the gathered facts against `docs/agents.md#ticket-routing` to pick one `route:*` label and its deciding fact.

Update the issue:

1. **Label:** if `--relabel` is set and an old `route:*` label differs, remove the old one with `gh issue edit <n> --remove-label "<old>"`. Add the chosen label with `gh issue edit <n> --add-label "<label>"`.
2. **Body (`## Routing`):** keep all existing user text unchanged. Append this section at the end (or, with `--relabel`, replace only the existing `## Routing` section up to the next `## ` heading or end of body):

```markdown
## Routing

- Expected files: <paths or summary> (<count>)
- Modules: <count> (<names>)
- Tests: <existing or named tests/checks>
- Exclusion hits: <none or matched areas>
- Label: `<route:*>` (<deciding fact>)
```

Write the updated body with `gh issue edit <n> --body-file -` (or `--body`).

## 4. Output

Print one summary table for all processed tickets (and note skipped tickets if any):

| Ticket | Label | Deciding fact |
|---|---|---|
| `#<n>` | `route:...` | ... |
