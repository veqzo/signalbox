import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type EventType =
  | "permission"
  | "create_agent"
  | "usage"
  | "handoff"
  | "agent"
  | "notification";

export interface RoutingLabels {
  "routing.ticket"?: string;
  "routing.label"?: string;
}

export interface BaseEvent {
  timestamp: string;
  host: string;
  type: EventType;
  agentId?: string;
  labels?: RoutingLabels;
}

export type LogEventInput = {
  type: EventType;
  agentId?: string;
  labels?: RoutingLabels;
  [key: string]: unknown;
};

export interface EventLog {
  write(event: LogEventInput): void;
  flush(): Promise<void>;
  currentFilePath(): string;
}

const FILE_NAME_RE = /^events-(\d{4})-(\d{2})\.jsonl$/;
const RETENTION_MONTHS = 3;

const ENV_SECRET_RE =
  /(\b(?:[A-Za-z0-9_]*_(?:TOKEN|KEY|SECRET)|TOKEN|APIKEY|SECRET)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"`}\]]+)/gi;
const JSON_SECRET_RE = /("([A-Za-z0-9_.-]+)"\s*:\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/g;
const JSON_SECRET_KEY_RE =
  /(?:^|[_.-])(?:token|key|secret|password|passwd|pat)(?:$|[_.-]|[A-Z0-9])|(?:^|[_.-])(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|PAT)(?:$|[_.-]|[0-9])|[a-z0-9](?:Token|Key|Secret|Password|Passwd|Pat)(?:$|[_.-]|[A-Z0-9])/;
const CAMEL_SECRET_RE =
  /\b([A-Za-z0-9_]*(?:Token|Key|Secret|Password|Passwd)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"`}\]]+)/g;
const PASSWORD_RE =
  /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"`}\]]+)/gi;
const PAT_RE = /\b([A-Za-z0-9_]*_PAT\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"`}\]]+)/gi;
const CLI_SECRET_RE =
  /(^|\s)(--(?:[\w-]*(?:token|secret|password|passwd|key)|pat)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s,;'"`)}\]]+)/gi;
const CURL_USER_RE =
  /(^|\s)(-(?:-user(?:=|\s+)|u(?:\s+|=?)))(["']?)([^/\s:@"'`]+):([^"'\s,;)`}\]]+)\3/gi;
const URL_CREDENTIAL_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const AUTH_BASIC_RE = /\b(Authorization:\s*Basic\s+)[^\s,;'"`}\]]+/gi;
const BASIC_B64_RE = /\b(Basic\s+)(?=[A-Za-z0-9+/=]*[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}\b/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})/g;
const OPENBAO_TOKEN_RE = /\bhv[sbr]\.[A-Za-z0-9_-]{20,}/g;
const DISCORD_TOKEN_RE = /\b[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/g;
const API_KEY_RE = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const MAX_LOG_STRING_LENGTH = 4000;
const TRUNCATED_SUFFIX = "…[truncated]";

/** Replaces known secret/token patterns in text with `[REDACTED]`. */
export function redactText(text: string): string {
  return text
    .replace(URL_CREDENTIAL_RE, "$1$2:[REDACTED]@")
    .replace(JSON_SECRET_RE, (match, prefix: string, key: string) =>
      JSON_SECRET_KEY_RE.test(key) ? `${prefix}[REDACTED]` : match,
    )
    .replace(ENV_SECRET_RE, "$1[REDACTED]")
    .replace(CAMEL_SECRET_RE, "$1[REDACTED]")
    .replace(PASSWORD_RE, "$1[REDACTED]")
    .replace(PAT_RE, "$1[REDACTED]")
    .replace(CLI_SECRET_RE, "$1$2[REDACTED]")
    .replace(CURL_USER_RE, "$1$2$3$4:[REDACTED]$3")
    .replace(BEARER_RE, "$1[REDACTED]")
    .replace(AUTH_BASIC_RE, "$1[REDACTED]")
    .replace(BASIC_B64_RE, "$1[REDACTED]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED]")
    .replace(OPENBAO_TOKEN_RE, "[REDACTED]")
    .replace(DISCORD_TOKEN_RE, "[REDACTED]")
    .replace(API_KEY_RE, "[REDACTED]");
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") {
    const redacted = redactText(value);
    if (redacted.length > MAX_LOG_STRING_LENGTH) {
      return `${redacted.slice(0, MAX_LOG_STRING_LENGTH - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
    }
    return redacted;
  }
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = redactValue(entry);
    }
    return out;
  }
  return value;
}

function monthParts(nowMs: number): { year: number; month: number; key: string } {
  const date = new Date(nowMs);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  return {
    year,
    month,
    key: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`,
  };
}

function monthIndex(year: number, month: number): number {
  return year * 12 + (month - 1);
}

/** Extracts `routing.ticket` and `routing.label` from metadata and/or labels when present. */
export function extractRoutingLabels(
  ...sources: ReadonlyArray<Readonly<Record<string, unknown>> | undefined>
): RoutingLabels | undefined {
  let ticket: string | undefined;
  let label: string | undefined;
  for (const source of sources) {
    if (!source) continue;
    if (ticket === undefined && typeof source["routing.ticket"] === "string" && source["routing.ticket"]) {
      ticket = source["routing.ticket"];
    }
    if (label === undefined && typeof source["routing.label"] === "string" && source["routing.label"]) {
      label = source["routing.label"];
    }
  }
  if (!ticket && !label) return undefined;
  return {
    ...(ticket ? { "routing.ticket": ticket } : {}),
    ...(label ? { "routing.label": label } : {}),
  };
}

/**
 * Monthly JSONL event log under the plugin settings directory.
 * Redacts known token patterns before writing, prunes files older than 3 months,
 * and logs warnings without throwing on I/O failures.
 */
export function createEventLog(options: {
  dir: string;
  host?: string;
  now?: () => number;
  warn?: (message: string, detail?: string) => void;
}): EventLog {
  const { dir } = options;
  const host = options.host ?? os.hostname();
  const now = options.now ?? Date.now;
  const warn =
    options.warn ??
    ((message: string, detail?: string) => {
      if (detail) console.warn(message, detail);
      else console.warn(message);
    });

  let lastPrunedMonth: string | null = null;
  let queue: Promise<void> = Promise.resolve();

  const fileForMonth = (key: string) => path.join(dir, `events-${key}.jsonl`);

  const pruneOldFiles = async (year: number, month: number, key: string): Promise<void> => {
    if (lastPrunedMonth === key) return;
    lastPrunedMonth = key;
    const currentIdx = monthIndex(year, month);
    try {
      const entries = await fs.readdir(dir);
      for (const entry of entries) {
        const match = FILE_NAME_RE.exec(entry);
        if (!match?.[1] || !match[2]) continue;
        const fileYear = Number(match[1]);
        const fileMonth = Number(match[2]);
        if (currentIdx - monthIndex(fileYear, fileMonth) > RETENTION_MONTHS) {
          await fs.unlink(path.join(dir, entry));
        }
      }
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "ENOENT") {
        warn("[agent-policy] failed to prune old event logs:", error instanceof Error ? error.message : String(error));
      }
    }
  };

  return {
    currentFilePath(): string {
      return fileForMonth(monthParts(now()).key);
    },
    flush(): Promise<void> {
      return queue;
    },
    write(event: LogEventInput): void {
      const nowMs = now();
      const { year, month, key } = monthParts(nowMs);
      const { type, agentId, labels, ...rest } = event;
      const record: Record<string, unknown> = {
        timestamp: new Date(nowMs).toISOString(),
        host,
        type,
        ...(agentId ? { agentId } : {}),
        ...(labels && (labels["routing.ticket"] || labels["routing.label"]) ? { labels } : {}),
        ...rest,
      };
      const sanitized = redactValue(record);
      const line = `${JSON.stringify(sanitized)}\n`;
      const targetFile = fileForMonth(key);
      queue = queue.then(async () => {
        try {
          await fs.mkdir(dir, { recursive: true, mode: 0o700 });
          await pruneOldFiles(year, month, key);
          await fs.appendFile(targetFile, line, { encoding: "utf8", mode: 0o600 });
        } catch (error) {
          warn("[agent-policy] failed to write event log:", error instanceof Error ? error.message : String(error));
        }
      });
    },
  };
}
