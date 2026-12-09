import {
  allowDecision,
  denyDecision,
  diagnoseShellCommand,
  isCwdInsideWorkspace,
  isShellRequest,
  readOnlyPermissionDecision,
  requestCwd,
  shellCommand,
  type PermissionDecision,
  type PermissionRequestLike,
  type RouterShellHooks,
  type ShellWord,
} from "./readonly.ts";

const GH_LABEL_ACTIONS = new Set(["list", "create", "edit"]);
const GH_LABEL_VALUE_FLAGS = new Set(["-d", "--description", "-c", "--color"]);
const ROUTER_ISSUE_EDIT_FLAGS = new Set(["--add-label", "--remove-label", "--body", "--body-file"]);
const ROUTER_ROUTE_LABEL_RE = /^route:(fast|standard|complex)$/;
const ROUTER_LABEL_NAMES = new Set(["route:fast", "route:standard", "route:complex", "regression"]);

const ROUTER_PASEO_TOOLS = new Set([
  "list_profiles",
  "create_workspace",
  "create_agent",
  "archive_workspace",
  "archive_agent",
  "list_agents",
  "get_agent_status",
  "get_agent_activity",
  "list_workspaces",
  "list_hosts",
  "list_providers",
  "list_models",
]);

function flagName(text: string): string {
  const eq = text.indexOf("=");
  return eq === -1 ? text : text.slice(0, eq);
}

function isRelativePath(text: string): boolean {
  return !/^[\\/~]/.test(text) && !/^[A-Za-z]:/.test(text) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(text);
}

/** Router `gh issue edit` may change labels and the body only, for one numeric issue in the current repo. */
function diagnoseRouterIssueEdit(args: readonly ShellWord[]): string | null {
  const positional: string[] = [];
  for (let i = 2; i < args.length; i += 1) {
    const text = args[i]!.value;
    if (text === "--") {
      for (const word of args.slice(i + 1)) positional.push(word.value);
      break;
    }
    if (!text.startsWith("-")) {
      positional.push(text);
      continue;
    }
    const flag = flagName(text);
    if (!ROUTER_ISSUE_EDIT_FLAGS.has(flag)) {
      return `Router: gh issue edit only allows --add-label, --remove-label, --body, and --body-file (got ${flag}).`;
    }
    if (flag === "--add-label" || flag === "--remove-label") {
      const eq = text.indexOf("=");
      const value = eq !== -1 ? text.slice(eq + 1) : args[++i]?.value;
      if (!value) {
        return `Router: gh issue edit ${flag} requires a label value.`;
      }
      if (!value.split(",").every((label) => ROUTER_ROUTE_LABEL_RE.test(label))) {
        return `Router: gh issue edit ${flag} only allows route:fast, route:standard, or route:complex.`;
      }
      continue;
    }
    if (flag === "--body-file") {
      const value = text.startsWith("--body-file=") ? text.slice("--body-file=".length) : args[++i]?.value;
      if (!value || !isRelativePath(value)) {
        return "Router: gh issue edit --body-file requires a relative path inside the workspace.";
      }
      continue;
    }
    if (!text.includes("=")) {
      i += 1;
    }
  }
  if (positional.length !== 1 || !/^\d+$/.test(positional[0]!)) {
    return "Router: gh issue edit requires exactly one numeric issue number.";
  }
  return null;
}

/** Router `gh label` commands keep their flags except `--force` / `-f` and `--name`; create/edit are limited to routing labels and `regression`. */
function diagnoseRouterLabel(args: readonly ShellWord[]): string | null {
  const action = args[1];
  if (action?.bare && action.value === "clone") {
    return "Router: gh label clone is not allowed.";
  }
  const positional: string[] = [];
  for (let i = 2; i < args.length; i += 1) {
    const text = args[i]!.value;
    if (text === "--") {
      for (const word of args.slice(i + 1)) positional.push(word.value);
      break;
    }
    if (!text.startsWith("-")) {
      positional.push(text);
      continue;
    }
    const flag = flagName(text);
    if (flag === "--force" || (!flag.startsWith("--") && /^-[^-]*f/.test(flag))) {
      return "Router: gh label commands do not allow --force or -f.";
    }
    if (flag === "--name") {
      return "Router: gh label commands do not allow --name.";
    }
    if (flag === "--repo" || (!flag.startsWith("--") && /^-[^-]*R/.test(flag))) {
      return "Router: gh label commands do not allow -R or --repo.";
    }
    if (!text.includes("=") && GH_LABEL_VALUE_FLAGS.has(flag)) {
      i += 1;
    }
  }
  if (
    action?.bare &&
    (action.value === "create" || action.value === "edit") &&
    (positional.length !== 1 || !ROUTER_LABEL_NAMES.has(positional[0]!))
  ) {
    return `Router: gh label ${action.value} only allows route:fast, route:standard, route:complex, or regression.`;
  }
  return null;
}

function diagnoseRouterGh(sub: string, args: readonly ShellWord[]): string | null | undefined {
  if (sub === "issue") {
    const action = args[1];
    if (!action?.bare || (action.value !== "view" && action.value !== "list" && action.value !== "edit")) {
      return "Router: only gh issue view, list, and edit are allowed.";
    }
    return action.value === "edit" ? diagnoseRouterIssueEdit(args) : null;
  }
  if (sub === "label") {
    const action = args[1];
    if (!action?.bare || !GH_LABEL_ACTIONS.has(action.value)) {
      return "Router: only gh label list, create, and edit are allowed.";
    }
    return diagnoseRouterLabel(args);
  }
  return undefined;
}

const ROUTER_SHELL_HOOKS: RouterShellHooks = {
  allowColonPrefix: (ghSubcommand) => ghSubcommand === "issue" || ghSubcommand === "label",
  diagnoseGh: diagnoseRouterGh,
};

function paseoToolName(normalizedName: string): string | null {
  return normalizedName.startsWith("mcp__paseo__")
    ? normalizedName.slice("mcp__paseo__".length)
    : normalizedName.startsWith("mcp_paseo_")
      ? normalizedName.slice("mcp_paseo_".length)
      : null;
}

const ROUTER_DENIED_SCRIPT_TOOLS = new Set(["start_workspace_script", "list_workspace_scripts"]);

function evaluateRouterPaseoTool(
  normalizedName: string,
  request: PermissionRequestLike,
  ownedAgentIds?: ReadonlySet<string>,
  ownedWorkspaceIds?: ReadonlySet<string>,
): PermissionDecision | null {
  const tool = paseoToolName(normalizedName);
  if (ROUTER_DENIED_SCRIPT_TOOLS.has(tool ?? normalizedName)) {
    return denyDecision(
      request,
      `Router: Paseo tool '${request.name}' is not allowed. Only read/list tools and explorer lifecycle tools are allowed.`,
    );
  }
  if (tool === "archive_agent") {
    const targetId = typeof request.input?.agentId === "string" ? request.input.agentId.trim() : "";
    if (targetId && ownedAgentIds?.has(targetId)) {
      return allowDecision(request);
    }
    return denyDecision(request, "Router: archive_agent is only allowed for child agents started by this router.");
  }
  if (tool === "archive_workspace") {
    const targetId = typeof request.input?.workspaceId === "string" ? request.input.workspaceId.trim() : "";
    if (targetId && ownedWorkspaceIds?.has(targetId)) {
      return allowDecision(request);
    }
    return denyDecision(
      request,
      "Router: archive_workspace is only allowed for workspaces of child agents started by this router.",
    );
  }
  if (tool !== null && ROUTER_PASEO_TOOLS.has(tool)) {
    return allowDecision(request);
  }
  if (normalizedName.startsWith("mcp__paseo__") || normalizedName.startsWith("mcp_paseo_")) {
    return denyDecision(
      request,
      `Router: Paseo tool '${request.name}' is not allowed. Only read/list tools and explorer lifecycle tools are allowed.`,
    );
  }
  return null;
}

/**
 * Decides a permission request for a `router` agent: allows reads, `gh issue view|edit`,
 * `gh label` commands, and Paseo MCP tools; denies file edits and other shell writes.
 */
export function routerPermissionDecision(
  request: PermissionRequestLike,
  context: {
    readonly router: boolean;
    readonly workspaceDir?: string | null;
    readonly ownedAgentIds?: ReadonlySet<string>;
    readonly ownedWorkspaceIds?: ReadonlySet<string>;
  },
): PermissionDecision | null {
  if (!context.router) return null;
  if (request.kind === "tool") {
    if (isShellRequest(request)) {
      const cwd = requestCwd(request);
      if (cwd !== null && !isCwdInsideWorkspace(cwd, context.workspaceDir)) {
        return denyDecision(request, "Read-only: shell working directory must be inside the workspace.");
      }
      const issue = diagnoseShellCommand(shellCommand(request), ROUTER_SHELL_HOOKS);
      return issue === null ? allowDecision(request) : denyDecision(request, issue);
    }
    const paseoDecision = evaluateRouterPaseoTool(
      request.name.toLowerCase(),
      request,
      context.ownedAgentIds,
      context.ownedWorkspaceIds,
    );
    if (paseoDecision) return paseoDecision;
  }
  return readOnlyPermissionDecision(request, { readOnly: true, workspaceDir: context.workspaceDir });
}
