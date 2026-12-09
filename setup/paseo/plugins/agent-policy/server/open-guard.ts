import type { PluginHookContext } from "@getpaseo/plugin/server";
import { FORWARD_RESULT_LABEL, isForwardableMetadata, savedDelegationId } from "./delegation.ts";
import { extractRoutingLabels, type EventLog, type RoutingLabels } from "./event-log.ts";
import type { Guard, Settings } from "./guard.ts";
import { HANDOFF_META, type HandoffManager } from "./handoff.ts";
import type { Alert } from "./notify.ts";
import { READ_ONLY_META } from "./readonly.ts";
import { parseRole, ROLE_META, type Role } from "./roles.ts";
import { checkRoutingGuard } from "./routing-guard.ts";
import { assessMonthlyPace } from "./usage.ts";
import { checkWorkerBlock } from "./workspace-context.ts";

export interface OpenGuardDeps {
  readonly guard: Guard;
  readonly handoff: HandoffManager;
  readonly eventLog: EventLog;
  readonly agentLabels: Map<string, RoutingLabels>;
  readonly optedInAgents: Map<string, string>;
  readonly profileMetaKey: string;
  readonly clock: () => number;
  readonly getCurrentSettings: () => Settings | null;
  readonly loadSettings: () => Promise<Settings>;
  readonly notify: (alert: Alert) => void;
}

export interface AgentOpenRequest {
  readonly agentId: string;
  readonly workspaceId: string | null;
  readonly provider: string;
  readonly reason: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function warnAndNull(context: string): (error: unknown) => null {
  return (error) => {
    console.warn(`[agent-policy] ${context}:`, error instanceof Error ? error.message : String(error));
    return null;
  };
}

function addToSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

const MAX_AGENT_LIST_PAGES = 20;

async function isWorkspaceOwnedByRouter(
  parentId: string,
  agentId: string,
  workspaceId: string,
  paseo: PluginHookContext["paseo"],
  routerChildAgents: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<boolean> {
  const listAgents = paseo?.agents?.list;
  if (typeof listAgents !== "function") return false;
  const knownChildren = routerChildAgents.get(parentId);
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_AGENT_LIST_PAGES; page += 1) {
      const result = await listAgents({
        includeBackground: true,
        filter: { includeArchived: true, includeInternal: true, includeBackground: true },
        page: cursor ? { limit: 100, cursor } : { limit: 100 },
      });
      if (!result || !Array.isArray(result.entries)) return false;
      for (const entry of result.entries) {
        const other = entry?.agent;
        if (!other || other.workspaceId !== workspaceId) continue;
        const isOwnChild =
          other.id === agentId ||
          knownChildren?.has(other.id) === true ||
          other.labels?.["paseo.parent-agent-id"] === parentId;
        if (!isOwnChild) return false;
      }
      if (!result.pageInfo?.hasMore) return true;
      if (!result.pageInfo.nextCursor) return false;
      cursor = result.pageInfo.nextCursor;
    }
    return false;
  } catch (error) {
    console.warn(
      "[agent-policy] failed to check workspace agents for router ownership:",
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

/** Handles `agent.open.before` routing guard, child tracking for routers, and worker-creation blocking. */
export function createOpenGuard(deps: OpenGuardDeps) {
  const {
    guard,
    handoff,
    eventLog,
    agentLabels,
    optedInAgents,
    profileMetaKey,
    clock,
    getCurrentSettings,
    loadSettings,
    notify,
  } = deps;
  const routerChildAgents = new Map<string, Set<string>>();
  const routerChildWorkspaces = new Map<string, Set<string>>();

  const sweepForeignWorkspaceOwners = (workspaceId: string, parentId: string | undefined): boolean => {
    let hadForeignOwner = false;
    for (const [ownerParentId, workspaces] of routerChildWorkspaces) {
      if (ownerParentId !== parentId && workspaces.delete(workspaceId)) {
        hadForeignOwner = true;
      }
    }
    return hadForeignOwner;
  };

  const handleOpenBefore = async (request: AgentOpenRequest, paseo: PluginHookContext["paseo"]) => {
    const openLabels = extractRoutingLabels(request.labels, request.metadata);
    if (openLabels) agentLabels.set(request.agentId, openLabels);
    const parentId = request.labels["paseo.parent-agent-id"];
    if (
      parentId &&
      (request.reason === "create" || request.reason === "resume" || request.reason === "refresh")
    ) {
      const reason =
        request.reason === "create"
          ? await checkWorkerBlock(parentId, "create_agent", paseo, request.metadata?.[ROLE_META])
          : null;
      if (reason) {
        if (!getCurrentSettings()) {
          await loadSettings().catch(warnAndNull("failed to load settings for worker block notification"));
        }
        notify({
          title: "Blocked worker agent creation",
          body: reason,
          key: `worker-guard:create-agent:${parentId}`,
          cooldownMs: 0,
          priority: 4,
          tags: ["no_entry"],
          agentId: parentId,
        });
        throw new Error(reason);
      }
    }
    if (request.reason === "create") {
      const role = parseRole(request.metadata?.[ROLE_META]);
      const rawProfile = request.metadata?.[profileMetaKey];
      const profileId = typeof rawProfile === "string" && rawProfile ? rawProfile : null;
      const fromAgentId = request.metadata?.[HANDOFF_META.fromAgentId];
      const handoffProfile = request.metadata?.[HANDOFF_META.profile];
      let isPendingHandoff = false;
      if (typeof fromAgentId === "string" && handoff.isPendingFrom(fromAgentId)) {
        // Mirror agent.create.before: a pending handoff must name a profile that exists on the daemon.
        // A caller that copies only `fromAgentId` must not buy a routing exemption.
        if (typeof handoffProfile === "string") {
          const daemonConfig = await paseo.config
            .get()
            .catch(warnAndNull("failed to load daemon config for handoff check"));
          const profiles = daemonConfig?.config.agentProfiles ?? [];
          isPendingHandoff = profiles.length === 0 || profiles.some((profile) => profile.id === handoffProfile);
        }
      }
      const isReadOnly = request.metadata?.[READ_ONLY_META] === true;
      const hasParent = typeof parentId === "string" && parentId.length > 0;
      const effectiveRole: Role = role === "unknown" && !isReadOnly && hasParent ? "implementer" : role;
      if (effectiveRole === "implementer") {
        const settingsNow =
          getCurrentSettings() ??
          (await loadSettings().catch(warnAndNull("failed to load settings for monthly pacing")));
        const paceResult = settingsNow
          ? assessMonthlyPace(guard.opencodeGo, settingsNow.opencodePaceMarginPct, clock())
          : { ok: false as const, reason: "settings unavailable" };
        if (!paceResult.ok) {
          eventLog.write({
            type: "usage",
            provider: "opencode-go",
            agentId: request.agentId,
            ...(openLabels ? { labels: openLabels } : {}),
            pacingSkipped: true,
            reason: paceResult.reason,
          });
        }
        const opencodeMonthlyPace = paceResult.ok ? paceResult.evaluation : null;
        const routingDecision = checkRoutingGuard({
          role: effectiveRole,
          profileId,
          labels: request.labels,
          isPendingHandoff,
          opencodeMonthlyPace,
        });
        if (!routingDecision.ok) {
          eventLog.write({
            type: "create_agent",
            agentId: request.agentId,
            ...(openLabels ? { labels: openLabels } : {}),
            decision: "blocked",
            role: effectiveRole,
            provider: request.provider,
            ...(profileId ? { profile: profileId } : {}),
            reason: routingDecision.error,
          });
          throw new Error(routingDecision.error);
        }
        eventLog.write({
          type: "create_agent",
          agentId: request.agentId,
          ...(openLabels ? { labels: openLabels } : {}),
          decision: "allow",
          role: effectiveRole,
          provider: request.provider,
          ...(profileId ? { profile: profileId } : {}),
          ...(routingDecision.reason ? { reason: routingDecision.reason } : {}),
        });
      }
    }
    if (request.reason !== "create" && request.reason !== "resume" && request.reason !== "refresh") return;
    if (request.workspaceId) {
      sweepForeignWorkspaceOwners(request.workspaceId, parentId);
    }
    if (!parentId) return undefined;
    addToSetMap(routerChildAgents, parentId, request.agentId);
    if (request.workspaceId) {
      const owned = await isWorkspaceOwnedByRouter(
        parentId,
        request.agentId,
        request.workspaceId,
        paseo,
        routerChildAgents,
      );
      const hadForeignOwner = sweepForeignWorkspaceOwners(request.workspaceId, parentId);
      if (owned && !hadForeignOwner) {
        addToSetMap(routerChildWorkspaces, parentId, request.workspaceId);
      } else {
        routerChildWorkspaces.get(parentId)?.delete(request.workspaceId);
      }
    }
    if (request.labels[FORWARD_RESULT_LABEL] === "true" && isForwardableMetadata(request.metadata)) {
      optedInAgents.set(request.agentId, savedDelegationId(request.metadata) ?? request.agentId);
    }
    return undefined;
  };

  return {
    routerChildAgents,
    routerChildWorkspaces,
    handleOpenBefore,
  };
}
