import type { EventLog, RoutingLabels } from "./event-log.ts";

export interface PendingPermissionEntry {
  readonly rule: string;
  readonly kind: string;
  readonly tool?: string;
  readonly command?: string;
}

/** Tracks pending/decided permissions and writes permission events to the event log. */
export function createPermissionTracker(
  eventLog: EventLog,
  labelsFor: (agentId: string | undefined, metadata?: Readonly<Record<string, unknown>>) => RoutingLabels | undefined,
) {
  const pendingPermissions = new Map<string, PendingPermissionEntry>();
  const decidedPermissions = new Set<string>();

  const recordPending = (requestId: string, entry: PendingPermissionEntry) => {
    pendingPermissions.set(requestId, entry);
  };

  const recordDecided = (
    agent: { readonly id: string; readonly metadata?: Readonly<Record<string, unknown>> },
    requestId: string,
    entry: PendingPermissionEntry,
    result: string,
  ) => {
    decidedPermissions.add(requestId);
    const permLabels = labelsFor(agent.id, agent.metadata);
    eventLog.write({
      type: "permission",
      agentId: agent.id,
      ...(permLabels ? { labels: permLabels } : {}),
      requestId,
      kind: entry.kind,
      ...(entry.tool ? { tool: entry.tool } : {}),
      ...(entry.command ? { command: entry.command } : {}),
      rule: entry.rule,
      result,
    });
  };

  const resolvePermission = (
    agent: { readonly id: string; readonly metadata?: Readonly<Record<string, unknown>> },
    requestId: string,
    behavior: string,
  ) => {
    if (decidedPermissions.delete(requestId)) {
      pendingPermissions.delete(requestId);
      return;
    }
    const pending = pendingPermissions.get(requestId);
    pendingPermissions.delete(requestId);
    const permLabels = labelsFor(agent.id, agent.metadata);
    eventLog.write({
      type: "permission",
      agentId: agent.id,
      ...(permLabels ? { labels: permLabels } : {}),
      requestId,
      ...(pending?.kind ? { kind: pending.kind } : {}),
      ...(pending?.tool ? { tool: pending.tool } : {}),
      ...(pending?.command ? { command: pending.command } : {}),
      rule: pending?.rule ?? "passthrough",
      result: behavior,
    });
  };

  return {
    recordPending,
    recordDecided,
    resolvePermission,
  };
}
