---
title: route-tickets
group: Toolbox
runner: main session
provider: Claude
trigger: model too
upstream: false
---

## What it does

`route-tickets` inspects ready GitHub tickets and the source files they affect. It records the deciding facts and applies one route label.

## When to use it

Run it in the Paseo `router` profile after the tickets are ready to build.

## Where it fits

Run it after [to-tickets](/skills/to-tickets/) and before [implement-spec](/skills/implement-spec/). [Ticket routing criteria](/guides/agents/#ticket-routing)

## Why it is in my setup

The route gives the orchestrator a profile for each ticket. Changes that need more judgment go to Hydrogen. Bounded changes with clear checks can go to OpenCode Go.
