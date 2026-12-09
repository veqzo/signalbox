import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { PluginHookAgent, PluginHookContext } from "@getpaseo/plugin/server";
import { parseCheckCommand, repoFromRemoteUrl } from "./readonly.ts";
import { ROLE_META, workerBlockReason, type WorkerAction } from "./roles.ts";

/** Reads the `check` script command from `paseo.json` in `dir`, or returns null. */
export async function readPaseoJsonCheck(dir: string): Promise<string | null> {
  const filePath = path.join(dir, "paseo.json");
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") {
      console.warn(
        `[agent-policy] failed to read ${filePath}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
  return parseCheckCommand(raw);
}

/** Resolves the workspace directory and `check` script command for shell permission checks. */
export async function readWorkspaceShellContext(
  agent: Pick<PluginHookAgent, "cwd" | "workspaceId">,
  paseo: PluginHookContext["paseo"],
): Promise<{ checkCommand: string | null; workspaceDir: string }> {
  const fromCwd = await readPaseoJsonCheck(agent.cwd);
  if (!agent.workspaceId) return { checkCommand: fromCwd, workspaceDir: agent.cwd };
  const ws = await paseo.workspaces
    ?.ref(agent.workspaceId)
    ?.refresh?.()
    .catch((error) => {
      console.warn(
        `[agent-policy] failed to refresh workspace ${agent.workspaceId}:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    });
  const wsDir = typeof ws?.workspaceDirectory === "string" && ws.workspaceDirectory ? ws.workspaceDirectory : null;
  if (fromCwd) return { checkCommand: fromCwd, workspaceDir: wsDir ?? agent.cwd };
  if (!wsDir || wsDir === agent.cwd) return { checkCommand: null, workspaceDir: agent.cwd };
  return { checkCommand: await readPaseoJsonCheck(wsDir), workspaceDir: wsDir };
}

/** "owner/name" of the workspace's GitHub origin, or null when git fails or the remote is not GitHub. */
export function readWorkspaceRepo(dir: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "remote", "get-url", "origin"], { timeout: 3000, encoding: "utf8" }, (error, stdout) => {
      resolve(error ? null : repoFromRemoteUrl(stdout));
    });
  });
}

/** Returns a worker-guard block reason if the parent agent is a worker not allowed to perform `action`. */
export async function checkWorkerBlock(
  agentId: string,
  action: WorkerAction,
  paseo: PluginHookContext["paseo"],
  childRole?: unknown,
): Promise<string | null> {
  try {
    const refreshed = await paseo.agents.ref(agentId).refresh();
    if (!refreshed) return null;
    return workerBlockReason(refreshed.agent.metadata?.[ROLE_META], action, childRole);
  } catch (error) {
    console.warn(
      `[agent-policy] worker guard failed for ${agentId}:`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}
