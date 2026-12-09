import fs from "node:fs";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";

export interface Alert {
  title: string;
  body: string;
  /** Same key inside the cooldown sends once. */
  key: string;
  cooldownMs: number;
  /** ntfy priority: 3 default, 4 high. */
  priority: 3 | 4;
  tags: string[];
  agentId?: string;
}

export interface NtfyTarget {
  enabled: boolean;
  url: string;
  topic: string;
}

export interface Delivery {
  push: string;
  ntfy: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : "unknown error";
}

// Plugin notifications arrive after the published 0.17.5 SDK, so the type is local
// and the API is detected at runtime.
interface PushApi {
  send(input: {
    title: string;
    body: string;
    key?: string;
    open?: { type: "agent"; agentId: string };
  }): Promise<{ status: string }>;
}

function isPushApi(value: unknown): value is PushApi {
  return typeof value === "object" && value !== null && "send" in value && typeof value.send === "function";
}

async function sendPush(server: PluginServerContext, alert: Alert): Promise<string> {
  const api: unknown = "notifications" in server ? server.notifications : undefined;
  if (!isPushApi(api)) return "unsupported by this Paseo version";
  try {
    const payload: Parameters<PushApi["send"]>[0] = {
      title: alert.title.slice(0, 160),
      body: alert.body.slice(0, 500),
      key: alert.key.slice(0, 128),
    };
    if (alert.agentId) {
      payload.open = { type: "agent", agentId: alert.agentId };
    }
    const result = await api.send(payload);
    return result.status;
  } catch (error) {
    return `failed: ${errorText(error)}`;
  }
}

/**
 * The token stays in the daemon environment (OpenBao or the compose env file), never
 * in settings. It goes only to the origin in NTFY_URL, so a changed server URL in
 * the settings cannot collect it.
 */
function httpsOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function ntfyAllowed(url: string, configured = process.env.NTFY_URL ?? ""): boolean {
  const origin = httpsOrigin(url);
  return origin !== null && (origin === "https://ntfy.sh" || origin === httpsOrigin(configured));
}

export function tokenFor(url: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const token = env.NTFY_TOKEN?.trim();
  const allowed = env.NTFY_URL?.trim();
  if (!token || !allowed) return null;
  const origin = httpsOrigin(url);
  return origin && origin === httpsOrigin(allowed) ? token : null;
}

async function sendNtfy(target: NtfyTarget, alert: Alert): Promise<string> {
  if (!target.enabled || !target.topic) return "off";
  if (!ntfyAllowed(target.url)) return "failed: use https://ntfy.sh or the daemon's NTFY_URL origin";
  const token = tokenFor(target.url);
  const headers: Record<string, string> = {
    Title: alert.title.replace(/[^\x20-\x7e]/g, "?").slice(0, 160),
    Priority: String(alert.priority),
    Tags: alert.tags.join(","),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const response = await fetch(`${target.url.replace(/\/+$/, "")}/${encodeURIComponent(target.topic)}`, {
      method: "POST",
      redirect: "error",
      headers,
      body: alert.body,
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok ? "sent" : `failed: HTTP ${response.status}`;
  } catch (error) {
    return `failed: ${errorText(error)}`;
  }
}

export interface CapAlertInput {
  provider: string;
  title: string;
  body: string;
  /** Epoch ms when the capped period resets, or null if unknown. */
  resetsAtMs: number | null;
  priority?: 3 | 4;
  tags?: string[];
  agentId?: string;
}

export interface FallbackAlertInput {
  fromProvider: string;
  title: string;
  body: string;
  key: string;
  agentId?: string;
}

export interface Notifier {
  send(alert: Alert, ntfy: NtfyTarget): Promise<Delivery>;
  cap(input: CapAlertInput, ntfy: NtfyTarget): Promise<Delivery>;
  fallback(input: FallbackAlertInput, ntfy: NtfyTarget): Promise<Delivery>;
  syncCap(provider: string, fresh: boolean): void;
}

function capDelivered(delivery: Delivery): boolean {
  const pushDelivered =
    !delivery.push.startsWith("failed") && delivery.push !== "unsupported by this Paseo version";
  const ntfyDelivered = delivery.ntfy === "sent";
  const anyFailed = delivery.push.startsWith("failed") || delivery.ntfy.startsWith("failed");
  return pushDelivered || ntfyDelivered || !anyFailed;
}

const NULL_RESET_PERIOD_MS = 3600_000;
// Without fresh usage numbers, a period ends only after usage has been unavailable this long
// (and past its nominal end), so a broken usage source cannot suppress alerts forever,
// and a short outage cannot end a period that is still capped.
const NO_FRESH_DATA_GRACE_MS = 3600_000;

interface ActiveCap {
  resetsAtMs: number | null;
  startedAtMs: number;
  /** First non-fresh, non-capped reading since the last capped or fresh reading. */
  noDataSinceMs?: number;
}

interface PersistedCapState {
  activeCaps: Record<string, ActiveCap>;
  periods: Record<string, number>;
}

function nominalCapPeriodEndMs(period: ActiveCap): number {
  return period.resetsAtMs ?? period.startedAtMs + NULL_RESET_PERIOD_MS;
}

function canEndCapPeriod(period: ActiveCap, nowMs: number, fresh: boolean): boolean {
  const nominalEndMs = nominalCapPeriodEndMs(period);
  if (fresh) return nowMs >= nominalEndMs;
  const noDataSinceMs = period.noDataSinceMs ?? nowMs;
  return nowMs >= Math.max(nominalEndMs, noDataSinceMs + NO_FRESH_DATA_GRACE_MS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseActiveCap(value: unknown): ActiveCap | undefined {
  if (!isRecord(value)) return undefined;
  const { startedAtMs, resetsAtMs, noDataSinceMs } = value;
  if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs)) return undefined;
  if (resetsAtMs !== null && (typeof resetsAtMs !== "number" || !Number.isFinite(resetsAtMs))) return undefined;
  if (typeof noDataSinceMs === "number" && Number.isFinite(noDataSinceMs)) {
    return { resetsAtMs, startedAtMs, noDataSinceMs };
  }
  return { resetsAtMs, startedAtMs };
}

function parsePeriod(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function readRecordMap<T>(raw: unknown, parse: (value: unknown) => T | undefined): Map<string, T> {
  const result = new Map<string, T>();
  if (!isRecord(raw)) return result;
  for (const [key, value] of Object.entries(raw)) {
    const parsed = parse(value);
    if (parsed !== undefined) result.set(key, parsed);
  }
  return result;
}

function readPersistedState(stateFile: string | undefined): {
  activeCaps: Map<string, ActiveCap>;
  periods: Map<string, number>;
} {
  if (!stateFile) return { activeCaps: new Map(), periods: new Map() };
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (!isRecord(raw)) return { activeCaps: new Map(), periods: new Map() };
    return {
      activeCaps: readRecordMap(raw.activeCaps, parseActiveCap),
      periods: readRecordMap(raw.periods, parsePeriod),
    };
  } catch (error) {
    const code = isRecord(error) ? error.code : undefined;
    if (code !== "ENOENT") {
      console.warn("[agent-policy] failed to read cap state:", errorText(error));
    }
    return { activeCaps: new Map(), periods: new Map() };
  }
}

let tmpCounter = 0;

export function createNotifier(
  server: PluginServerContext,
  now: () => number = Date.now,
  options?: { stateFile?: string; onDeliver?: (alert: Alert, delivery: Delivery) => void },
): Notifier {
  const lastSent = new Map<string, number>();
  const initial = readPersistedState(options?.stateFile);
  const activeCaps = initial.activeCaps;
  const periods = initial.periods;
  const inFlightCaps = new Map<string, Promise<Delivery>>();

  const saveState = () => {
    if (!options?.stateFile) return;
    const tmpFile = `${options.stateFile}.${process.pid}.${++tmpCounter}.tmp`;
    try {
      fs.mkdirSync(path.dirname(options.stateFile), { recursive: true });
      const payload: PersistedCapState = {
        activeCaps: Object.fromEntries(activeCaps),
        periods: Object.fromEntries(periods),
      };
      fs.writeFileSync(tmpFile, JSON.stringify(payload), "utf8");
      fs.renameSync(tmpFile, options.stateFile);
    } catch (error) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Ignore cleanup failure when the temp file was never created or already renamed.
      }
      console.warn("[agent-policy] failed to persist cap state:", errorText(error));
    }
  };

  const deliver = async (alert: Alert, ntfy: NtfyTarget): Promise<Delivery> => {
    const [push, remote] = await Promise.all([sendPush(server, alert), sendNtfy(ntfy, alert)]);
    if (push.startsWith("failed") || remote.startsWith("failed"))
      console.warn(`[agent-policy] notification "${alert.key}": push ${push}, ntfy ${remote}`);
    const delivery = { push, ntfy: remote };
    options?.onDeliver?.(alert, delivery);
    return delivery;
  };

  const send = async (alert: Alert, ntfy: NtfyTarget): Promise<Delivery> => {
    const previous = lastSent.get(alert.key);
    if (previous !== undefined && now() - previous < alert.cooldownMs)
      return { push: "cooldown", ntfy: "cooldown" };
    lastSent.set(alert.key, now());
    return deliver(alert, ntfy);
  };

  return {
    send,
    syncCap(provider: string, fresh: boolean): void {
      const existing = activeCaps.get(provider);
      if (!existing) return;
      const nowMs = now();
      if (canEndCapPeriod(existing, nowMs, fresh)) {
        activeCaps.delete(provider);
        saveState();
        return;
      }
      if (fresh && existing.noDataSinceMs !== undefined) {
        const { noDataSinceMs: _cleared, ...rest } = existing;
        activeCaps.set(provider, rest);
        saveState();
      } else if (!fresh && existing.noDataSinceMs === undefined) {
        activeCaps.set(provider, { ...existing, noDataSinceMs: nowMs });
        saveState();
      }
    },
    async cap(input: CapAlertInput, ntfy: NtfyTarget): Promise<Delivery> {
      while (inFlightCaps.has(input.provider)) {
        await inFlightCaps.get(input.provider);
      }
      const existing = activeCaps.get(input.provider);
      if (existing) {
        // A capped reading: extend to a later reset and clear any outage timer.
        const { noDataSinceMs, ...rest } = existing;
        const laterReset =
          input.resetsAtMs !== null && (rest.resetsAtMs === null || input.resetsAtMs > rest.resetsAtMs);
        if (laterReset || noDataSinceMs !== undefined) {
          activeCaps.set(input.provider, laterReset ? { ...rest, resetsAtMs: input.resetsAtMs } : rest);
          saveState();
        }
        return { push: "cooldown", ntfy: "cooldown" };
      }
      const run = (async () => {
        const period = (periods.get(input.provider) ?? 0) + 1;
        const startedAtMs = now();
        const delivery = await deliver(
          {
            title: input.title,
            body: input.body,
            key: `cap:${input.provider}:${period}`,
            cooldownMs: 0,
            priority: input.priority ?? 4,
            tags: input.tags ?? ["warning"],
            ...(input.agentId ? { agentId: input.agentId } : {}),
          },
          ntfy,
        );
        if (capDelivered(delivery)) {
          periods.set(input.provider, period);
          activeCaps.set(input.provider, { resetsAtMs: input.resetsAtMs, startedAtMs });
          saveState();
        }
        return delivery;
      })();
      inFlightCaps.set(input.provider, run);
      try {
        return await run;
      } finally {
        inFlightCaps.delete(input.provider);
      }
    },
    async fallback(input: FallbackAlertInput, ntfy: NtfyTarget): Promise<Delivery> {
      while (inFlightCaps.has(input.fromProvider)) {
        await inFlightCaps.get(input.fromProvider);
      }
      if (activeCaps.has(input.fromProvider)) {
        return { push: "suppressed", ntfy: "suppressed" };
      }
      return send(
        {
          title: input.title,
          body: input.body,
          key: input.key,
          cooldownMs: 0,
          priority: 3,
          tags: ["twisted_rightwards_arrows"],
          ...(input.agentId ? { agentId: input.agentId } : {}),
        },
        ntfy,
      );
    },
  };
}
