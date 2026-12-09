import type { PluginHookAgent, PluginHookContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { READ_ONLY_META } from "./readonly.ts";
import { ROLE_META } from "./roles.ts";

type Paseo = PluginHookContext["paseo"];

export const FORWARD_RESULT_LABEL = "agent-policy.forwardResult";
export const DELEGATION_META = "agent-policy.delegationId";
export const PERMISSION_CHECK_DELAY_MS = 15_000;

const REPORT_RETRY_DELAY_MS = 500;
const MAX_REPORT_RETRIES = 2;

export function isForwardableMetadata(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  return metadata?.[READ_ONLY_META] === true || metadata?.[ROLE_META] === "implementer";
}

export function forwardedDelegation(agent: PluginHookAgent, optedInAgents: ReadonlyMap<string, string>) {
  const id = savedDelegationId(agent.metadata) ?? optedInAgents.get(agent.id);
  if (!isForwardableMetadata(agent.metadata) || !agent.parentAgentId || typeof id !== "string" || !id) {
    return null;
  }
  return { id, parentId: agent.parentAgentId };
}

export function savedDelegationId(metadata?: Readonly<Record<string, unknown>>): string | undefined {
  const id = metadata?.[DELEGATION_META];
  return typeof id === "string" && id ? id : undefined;
}

export async function recoverForwardedDelegation(
  agent: PluginHookAgent,
  optedInAgents: Map<string, string>,
  paseo: Paseo,
) {
  const known = forwardedDelegation(agent, optedInAgents);
  if (known || !isForwardableMetadata(agent.metadata) || !agent.parentAgentId) return known;
  try {
    const refreshed = await paseo.agents.ref(agent.id).refresh();
    if (refreshed?.agent.labels?.[FORWARD_RESULT_LABEL] !== "true") return null;
    const id = savedDelegationId(refreshed.agent.metadata) ?? agent.id;
    optedInAgents.set(agent.id, id);
    return { id, parentId: agent.parentAgentId };
  } catch {
    return null;
  }
}

export function terminalMessage(
  agentId: string,
  outcome: PluginTurnOutcome,
  reply: string,
  limit: { text: string; handoffStatus?: string } | null,
): string {
  const child = `Child agent ${agentId}`;
  const inspect = "Inspect the child in Paseo for details.";
  if (limit) {
    const status = limit.handoffStatus?.replaceAll("_", " ");
    return `${child} hit a quota limit${briefDetail(limit.text)}. Handoff did not start${briefDetail(status)}. ${inspect}`;
  }
  if (outcome.kind === "failed") {
    return `${child} failed${briefDetail(outcome.error.message)}. ${inspect}`;
  }
  if (outcome.kind === "canceled") {
    return `${child} was canceled${briefDetail(outcome.reason)}. ${inspect}`;
  }
  if (!reply.trim()) {
    return `${child} completed, but no final reply was available. ${inspect}`;
  }

  // Keep the entire reply inside the fence, including any code fences from the child.
  let fenceLength = 3;
  for (const match of reply.matchAll(/`{3,}/g)) {
    fenceLength = Math.max(fenceLength, match[0].length + 1);
  }
  const fence = "`".repeat(fenceLength);
  return `${child} completed. Child output follows.\n\n${fence}\n${reply}\n${fence}`;
}

function briefDetail(text?: string): string {
  const line = text?.replace(/\s+/g, " ").trim();
  return line ? ` (${line.length > 180 ? `${line.slice(0, 177)}...` : line})` : "";
}

interface ParentReport {
  readonly messageId: string;
  readonly parentId: string;
  readonly agentId: string;
  readonly message: string;
  readonly permissionId?: string;
}

async function sendToParent(paseo: Paseo, report: ParentReport): Promise<"sent" | "retryable" | "receipt_error"> {
  const { parentId, agentId, message, messageId } = report;
  try {
    await paseo.agents.ref(parentId).send(message, { sourceAgentId: agentId, activeTurnBehavior: "queue", messageId });
    return "sent";
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const detail = error instanceof Error ? error.message : String(error);
    const receiptError = /\bagent_request_(?:outcome_unknown|key_conflict)\b/.exec(`${code ?? ""} ${detail}`);
    const reason = receiptError ? ` (${receiptError[0]})` : "";
    console.warn(`[agent-policy] could not send parent message ${messageId}${reason}`);
    return receiptError ? "receipt_error" : "retryable";
  }
}

interface Delivery {
  readonly report: ParentReport;
  retries: number;
  inFlight: boolean;
  canceled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Reuse the complete payload for every attempt so Paseo can match its message receipt. */
export class ParentReports {
  private readonly deliveries = new Map<string, Delivery>();
  private readonly deliveredIds = new Set<string>();
  private readonly active = new Set<Delivery>();
  private disposed = false;

  isDelivered(messageId: string): boolean {
    return this.deliveredIds.has(messageId);
  }

  async report(paseo: Paseo, report: ParentReport) {
    if (this.disposed || this.isDelivered(report.messageId)) return;
    const delivery = this.deliveries.get(report.messageId) ?? {
      report, retries: 0, inFlight: false, canceled: false,
    };
    this.deliveries.set(report.messageId, delivery);
    await this.attempt(paseo, delivery);
  }

  async replay(paseo: Paseo, messageId: string): Promise<boolean> {
    if (this.isDelivered(messageId)) return true;
    const delivery = this.deliveries.get(messageId);
    if (!delivery) return false;
    await this.attempt(paseo, delivery);
    return true;
  }

  private async attempt(paseo: Paseo, delivery: Delivery, automatic = false) {
    if (this.disposed || delivery.inFlight || delivery.canceled) return;
    clearTimeout(delivery.timer);
    delivery.timer = undefined;
    delivery.inFlight = true;
    this.active.add(delivery);
    try {
      const { report } = delivery;
      const status = automatic && report.permissionId
        ? await permissionStatus(paseo, report.agentId, report.permissionId)
        : "pending";
      if (status === "resolved" || this.disposed || delivery.canceled) return;
      const result = status === "unknown" ? "retryable" : await sendToParent(paseo, report);
      if (result === "sent") {
        this.deliveredIds.add(report.messageId);
        this.deliveries.delete(report.messageId);
      }
      if (result !== "retryable" || this.disposed || delivery.canceled || delivery.retries >= MAX_REPORT_RETRIES) return;
      delivery.timer = setTimeout(() => {
        delivery.retries++;
        void this.attempt(paseo, delivery, true);
      }, REPORT_RETRY_DELAY_MS);
      delivery.timer.unref?.();
    } finally {
      delivery.inFlight = false;
      if (!delivery.timer) this.active.delete(delivery);
    }
  }

  cancelPermissions(agentId: string, requestId?: string) {
    for (const delivery of this.active) {
      const { report } = delivery;
      if (report.agentId === agentId && report.permissionId !== undefined &&
          (requestId === undefined || report.permissionId === requestId)) {
        delivery.canceled = true;
        clearTimeout(delivery.timer);
        delivery.timer = undefined;
        if (!delivery.inFlight) this.active.delete(delivery);
      }
    }
  }

  dispose() {
    this.disposed = true;
    for (const delivery of this.active) clearTimeout(delivery.timer);
    this.active.clear();
  }
}

function permissionMessageId(agentId: string, requestId: string): string {
  return `agent-policy:permission:${agentId}:${requestId}`;
}

async function permissionStatus(paseo: Paseo, agentId: string, requestId: string): Promise<"pending" | "resolved" | "unknown"> {
  try {
    const refreshed = await paseo.agents.ref(agentId).refresh();
    return refreshed?.agent.pendingPermissions.some((pending) => pending.id === requestId) ? "pending" : "resolved";
  } catch {
    console.warn(`[agent-policy] could not refresh pending permissions for child ${agentId}`);
    return "unknown";
  }
}

interface PendingPermissionCheck {
  timer?: ReturnType<typeof setTimeout>;
}

/** Watches for requests the daemon could not resolve after the SDK sent a response. */
export class PermissionFollowUps {
  private readonly checks = new Map<string, Map<string, PendingPermissionCheck>>();
  private readonly delayMs: number;
  private readonly reports: ParentReports;

  constructor(delayMs: number, reports: ParentReports) {
    this.delayMs = delayMs;
    this.reports = reports;
  }

  track(agentId: string, requestId: string, parentId: string, paseo: Paseo) {
    const messageId = permissionMessageId(agentId, requestId);
    if (this.reports.isDelivered(messageId)) return;
    const checks = this.checks.get(agentId) ?? new Map<string, PendingPermissionCheck>();
    if (checks.has(requestId)) return;
    const entry: PendingPermissionCheck = {};
    checks.set(requestId, entry);
    this.checks.set(agentId, checks);

    const isTracked = () => this.checks.get(agentId)?.get(requestId) === entry;
    const check = async () => {
      if (!isTracked()) return;
      try {
        const status = await permissionStatus(paseo, agentId, requestId);
        if (!isTracked() || status !== "pending") return;
        const message = `Child agent ${agentId} is waiting for permission request ${requestId}. Resolve this request in Paseo to continue.`;
        await this.reports.report(paseo, { messageId, parentId, agentId, message, permissionId: requestId });
      } finally {
        if (isTracked()) this.cancel(agentId, requestId);
      }
    };

    return {
      check,
      cancel: () => { if (isTracked()) this.cancel(agentId, requestId); },
      schedule: () => {
        if (!isTracked()) return;
        entry.timer = setTimeout(() => { void check(); }, this.delayMs);
        entry.timer.unref?.();
      },
    };
  }

  cancel(agentId: string, requestId: string) {
    const checks = this.checks.get(agentId);
    if (!checks) return;
    clearTimeout(checks.get(requestId)?.timer);
    checks.delete(requestId);
    if (checks.size === 0) this.checks.delete(agentId);
  }

  cancelAgent(agentId: string) {
    const checks = this.checks.get(agentId);
    if (!checks) return;
    for (const entry of checks.values()) clearTimeout(entry.timer);
    this.checks.delete(agentId);
  }

  dispose() {
    for (const agentId of this.checks.keys()) this.cancelAgent(agentId);
  }
}
