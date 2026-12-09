---
title: wayfinder
group: Toolbox
runner: main session
provider: both
trigger: user only
upstream: true
---

## What it does

`wayfinder` maps a large planning effort in your issue tracker. A parent issue names the destination and links child tickets. Each child ticket records one decision and its evidence. Dependencies show which decisions can move forward.

## When to use it

Run `/wayfinder` when a change spans several sessions and has open decisions. Resolve the decision tickets until the next step is clear. Use [to-spec](/skills/to-spec/) when the decisions are ready to become a build plan.

## Where it fits

Use it during planning. The decision map gives later sessions a place to resume the work.

## Why it is in my setup

Each decision has its own issue and references. The parent issue shows what remains open.
