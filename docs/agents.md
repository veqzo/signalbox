# Agent routing

## Ticket routing

The `router` profile runs `/route-tickets` on Claude Opus. It can inspect source files and start read-only explorers. It records a `## Routing fact` section in each ready ticket and sets one route label in the current GitHub repository. The orchestrator then launches the worker for that route. [Paseo agent profiles](paseo.md#profiles)

| Route | Profile | Criteria |
| --- | --- | --- |
| `route:fast` | `implementer-fast` on OpenCode Go, low thinking | Up to two files in one module. An existing test covers the change or the ticket names a new test. |
| `route:standard` | `implementer-standard` on OpenCode Go, high thinking | Up to six files in two modules, with a named test or check for each acceptance criterion. No new external dependency, database schema migration, or public API contract change. |
| `route:complex` | `implementer` on agy, Gemini Hydrogen | Any other ticket. Unlabeled tickets also use this profile. |

Use `route:complex` for any of these areas even if the change is small.

- Authentication, sessions, and authorization
- Secrets and OpenBao handling
- Security exposure, including firewalls, public ports, Cloudflare and TLS settings, AppArmor and user namespaces, CORS, and security headers
- Agent Policy, Paseo profiles, and Paseo permissions

Ordinary Docker, Compose, Traefik, Dokploy, and CI changes can use OpenCode if they meet the route criteria. Workflows that handle secrets or deploy belong on the complex route.

### Escalation and usage limits

- After a failed check, rejected review, or worker abandonment, move one tier up in the same worktree with the failure evidence. The order is fast, standard, then complex. Use one attempt per tier.
- Use `implementer-hard` on Gemini Neon after Hydrogen tries a concrete approach and hits a technical blocker. Include the attempted approach, the evidence, and a different approach for Neon.
- When monthly Go usage runs more than 10 percentage points ahead of the elapsed month, Agent Policy blocks new standard Go launches. Relaunch on `implementer` with `routing.reason=budget-downgrade`. Fast work and exploration can still use Go below the regular caps.
- When handoff is enabled and a running Go implementer reports a usage limit for a ticket, Agent Policy can start one replacement on the Antigravity handoff profile in the same worktree.

### Routing reports

Agent Policy records route decisions and permission results in local event logs. The routing report combines those logs with `routing-outcome:` issue comments. [Report script](../setup/scripts/paseo/routing-report.js)

```sh
node setup/scripts/paseo/routing-report.js --repo <owner/repo> <events.jsonl>
```
