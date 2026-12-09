import path from "node:path";

// Permission policy for read-only agents (`reviewer`, `reviewer-claude`, `explorer`).
// An agent counts as read-only when it runs in plan or auto mode and its system prompt starts with
// READ_ONLY_MARKER. Every permission request of a read-only agent is answered at once:
// read/list/search tools, allow-listed read-only shell commands, and the workspace `check`
// script are approved; everything else is denied with a hint. Non-read-only agents get null.
// Shell check is an allow-list grammar that must hold for PowerShell and Bash at the same time.

export const READ_ONLY_MARKER = "Read-only review.";
export const READ_ONLY_META = "agent-policy.readOnly";

/** Commands that only read. Matched case-insensitively against the first word of a command. */
const READERS = new Set([
  "get-childitem", "gci", "ls", "dir", "get-content", "gc", "cat", "type", "head", "tail",
  "select-string", "sls", "rg", "grep", "wc", "cut", "select-object", "where-object",
  "sort-object", "group-object", "measure-object", "format-table", "format-list", "out-string",
  "get-item", "test-path", "resolve-path", "get-location", "pwd", "cd", "set-location",
  "echo", "write-output", "split-path", "join-path", "git", "gh",
]);

/** Listing commands: globs only list names, so they may use * and ?. */
const LISTERS = new Set(["get-childitem", "gci", "ls", "dir"]);

/** In PowerShell these read the files that come in through a pipe, e.g. `gci | gc`. */
const FILE_READERS = new Set(["get-content", "gc", "cat", "type", "select-string", "sls"]);

const GIT_READERS = new Set(["status", "diff", "log", "show", "ls-files", "grep", "blame", "rev-parse"]);

/**
 * Exact allow-lists of options. Git and GNU grep accept unique abbreviations of long options
 * (`--open-files-in-pag`), so a deny-list cannot work. Every word that starts with `-` must match.
 */
const GIT_OPTIONS = new RegExp(
  String.raw`^(?:--|-\d+|-[nspuwbzlicevEFhq]+|-[UABC]\d+|--(?:` +
    "stat|shortstat|numstat|name-only|name-status|short|oneline|graph|decorate|all|cached|staged|patch|" +
    "porcelain|branch|no-color|word-diff|ignore-all-space|abbrev-ref|show-toplevel|show-current|" +
    "line-number|ignore-case|count|files-with-matches|fixed-strings|extended-regexp|word-regexp|" +
    "reverse|first-parent|merges|no-merges|follow|summary|no-pager" +
    String.raw`)|--(?:format|pretty|since|until|after|before|author|grep|max-count|unified|color|stat|diff-filter|date)=.*)$`,
);
const RG_OPTIONS = new RegExp(
  String.raw`^(?:--|-[nilcvwFSsxoH]+|-[ABCm]\d+|-[ABCmte]|--(?:` +
    "line-number|ignore-case|smart-case|case-sensitive|files-with-matches|count|fixed-strings|" +
    "word-regexp|invert-match|only-matching|no-heading|heading|files|vimgrep|json|with-filename|no-filename" +
    String.raw`)|--(?:type|max-count|context|before-context|after-context|color)=[\w-]+)$`,
);
const GREP_OPTIONS = new RegExp(
  String.raw`^(?:--|-[nilcvwxEFHhoqs]+|-[ABCm]\d+|-[ABCme]|--(?:` +
    "line-number|ignore-case|count|files-with-matches|fixed-strings|extended-regexp|invert-match|" +
    "word-regexp|only-matching|with-filename|no-filename" +
    String.raw`)|--color=never)$`,
);
const OPTIONS: Readonly<Record<string, RegExp>> = { git: GIT_OPTIONS, rg: RG_OPTIONS, grep: GREP_OPTIONS };

/** Plain ASCII only: no $, backtick, brackets, braces, parentheses, &, <, >, #, ! or smart quotes. */
const ALLOWED_CHARS = /^[A-Za-z0-9 \t\n_.\/\\:,=+*?%^~'"|;-]*$/;

export interface ShellWord {
  readonly value: string;
  readonly bare: boolean;
}
type Word = ShellWord;
type Command = readonly Word[];
type Pipeline = readonly Command[];

export interface RouterShellHooks {
  readonly allowColonPrefix?: (ghSubcommand: string | undefined) => boolean;
  readonly diagnoseGh?: (sub: string, args: readonly ShellWord[]) => string | null | undefined;
}

/** Splits left to right into statements (`;`, new line), pipelines (`|`) and words. Null on any doubt. */
function parse(command: string): Pipeline[] | null {
  const statements: Pipeline[] = [];
  let pipeline: Command[] = [];
  let words: Word[] = [];
  let value = "";
  let bare = true;
  let inWord = false;

  const endWord = () => {
    if (inWord) words.push({ value, bare });
    value = "";
    bare = true;
    inWord = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (char === "'" || char === '"') {
      // A string is a whole word. PowerShell splits `"a"b` into two arguments, Bash joins them.
      if (inWord) return null;
      const close = command.indexOf(char, i + 1);
      if (close < 0 || !/^[ \t|;\n]?$/.test(command[close + 1] ?? "")) return null;
      const inner = command.slice(i + 1, close);
      // No new line (hides a statement break), `"` or `\` (Bash escapes, and Windows PowerShell 5.1
      // passes them to native programs so that one quoted word becomes several arguments).
      if (/[\n"\\]/.test(inner)) return null;
      value += inner;
      bare = false;
      inWord = true;
      i = close;
    } else if (char === "\\") {
      // Only path separators: `templates\project`. No escapes of quotes, spaces or new lines.
      if (!/[\w.*-]/.test(command[i + 1] ?? "")) return null;
      value += char;
      inWord = true;
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (char === "|") {
      endWord();
      if (words.length === 0) return null; // `||` or a pipe without a command
      pipeline.push(words);
      words = [];
    } else if (char === ";" || char === "\n") {
      endWord();
      if (words.length > 0) pipeline.push(words);
      else if (pipeline.length > 0) return null; // `a |` followed by a break
      if (pipeline.length > 0) statements.push(pipeline);
      pipeline = [];
      words = [];
    } else {
      value += char;
      inWord = true;
    }
  }
  endWord();
  if (words.length > 0) pipeline.push(words);
  else if (pipeline.length > 0) return null;
  if (pipeline.length > 0) statements.push(pipeline);
  return statements;
}

/** The value as PowerShell sees it and as Bash sees it (Bash drops a backslash). */
function forms(word: Word): string[] {
  return [word.value, word.value.replace(/\\/g, "")];
}

/** Path-like parts of an argument: the value after `-Option:` or `--option=`, split on commas. */
function parts(text: string): string[] {
  return text.replace(/^-+[\w-]+[:=]/, "").split(",");
}

function diagnoseArgument(word: Word, name: string, isGit: boolean, allowColonPrefix = isGit): string | null {
  for (const text of forms(word)) {
    if (text === "--%" || text.startsWith(",")) {
      return "Read-only: disallowed shell argument; use plain relative arguments.";
    }
    if (isGit && text.includes("%G")) {
      return "Read-only: git signature format placeholders (%G) are not allowed.";
    }
    if (name === "wc" && text.startsWith("--")) {
      return "Read-only: wc long options are not allowed; use -l, -w, or -c.";
    }
    if (/[*?]/.test(text) && !LISTERS.has(name)) {
      return "Read-only: wildcards (*, ?) are only allowed in ls, dir, or Get-ChildItem; use rg -n or find_by_name instead.";
    }
    for (const part of parts(text)) {
      if (mentionsRealEnvFile(part)) {
        return "Read-only: real .env files may hold secrets; read .env.example instead.";
      }
      if (
        /^[\\/~]/.test(part) ||
        /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(part) ||
        (allowColonPrefix ? /^[A-Za-z]:/.test(part) : /^[A-Za-z][\w-]*:/.test(part))
      ) {
        return "Read-only: shell arguments must be relative paths inside the workspace; use read, list, or search tools for full paths.";
      }
      if (!isGit && part.includes("~")) {
        return "Read-only: ~ is not allowed outside git revisions; use relative paths.";
      }
    }
  }
  return null;
}

const GH_PR_ACTIONS = new Set(["view", "list", "diff", "checks"]);
const GH_API_VALUE_FLAGS = new Set(["-q", "--jq", "--hostname", "--cache"]);
const GH_API_HEADER_FLAGS = new Set(["-H", "--header"]);
const DISALLOWED_GH_API_HEADER_RE = /^\s*(?:x-http-method-override|x-method-override)\b/i;

function diagnoseGhApi(rest: readonly Word[]): string | null {
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    const wordForms = forms(word);
    if (!wordForms.some((t) => t.startsWith("-"))) continue;
    if (wordForms.some((t) => t === "-X" || t === "--method")) {
      const next = rest[i + 1];
      if (!next || !forms(next).every((v) => v.toUpperCase() === "GET")) {
        return "Read-only: gh api only allows GET requests.";
      }
      i += 1;
      continue;
    }
    if (wordForms.some((t) => t.startsWith("--method="))) {
      if (!wordForms.every((t) => t.startsWith("--method=") && t.slice("--method=".length).toUpperCase() === "GET")) {
        return "Read-only: gh api only allows GET requests.";
      }
      continue;
    }
    if (wordForms.some((t) => t.startsWith("-X"))) {
      if (!wordForms.every((t) => t.startsWith("-X") && t.slice(2).toUpperCase() === "GET")) {
        return "Read-only: gh api only allows GET requests.";
      }
      continue;
    }
    if (wordForms.some((t) => /^-[^-]*X/.test(t))) {
      return "Read-only: gh api only allows GET requests.";
    }
    if (
      wordForms.some(
        (t) =>
          t === "--field" ||
          t === "--raw-field" ||
          t === "--input" ||
          t.startsWith("--field=") ||
          t.startsWith("--raw-field=") ||
          t.startsWith("--input=") ||
          (!t.startsWith("--") && /^-[^-]*[fF]/.test(t)),
      )
    ) {
      return "Read-only: gh api with -f, -F, --field, --raw-field, or --input is not allowed.";
    }
    if (wordForms.every((t) => t === "--paginate")) continue;
    if (wordForms.every((t) => GH_API_HEADER_FLAGS.has(t))) {
      const next = rest[i + 1];
      if (!next) return `Read-only: gh api flag '${word.value}' requires a value.`;
      if (forms(next).some((v) => DISALLOWED_GH_API_HEADER_RE.test(v))) {
        return "Read-only: gh api only allows GET-safe headers.";
      }
      i += 1;
      continue;
    }
    if (wordForms.every((t) => t.startsWith("--header="))) {
      if (wordForms.some((t) => DISALLOWED_GH_API_HEADER_RE.test(t.slice("--header=".length)))) {
        return "Read-only: gh api only allows GET-safe headers.";
      }
      continue;
    }
    if (wordForms.every((t) => GH_API_VALUE_FLAGS.has(t))) {
      if (i + 1 >= rest.length) return `Read-only: gh api flag '${word.value}' requires a value.`;
      i += 1;
      continue;
    }
    if (
      wordForms.every((t) => {
        const eq = t.indexOf("=");
        return eq > 0 && GH_API_VALUE_FLAGS.has(t.slice(0, eq)) && t.slice(0, eq) !== "-q";
      })
    ) {
      continue;
    }
    return `Read-only: gh api flag '${word.value}' is not allowed.`;
  }
  return null;
}

function diagnoseGhCommand(
  args: readonly Word[],
  diagnoseRouterGh?: (sub: string, args: readonly Word[]) => string | null | undefined,
): string | null {
  const sub = args[0];
  if (!sub?.bare) {
    return "Read-only: only gh repo view, gh issue view|list, gh pr view|list|diff|checks, and read-only gh api are allowed.";
  }
  if (diagnoseRouterGh) {
    const routerResult = diagnoseRouterGh(sub.value, args);
    if (routerResult !== undefined) return routerResult;
  }
  if (sub.value === "repo") {
    const action = args[1];
    return action?.bare && action.value === "view" ? null : "Read-only: only gh repo view is allowed.";
  }
  if (sub.value === "issue") {
    const action = args[1];
    const allowed = action?.bare && (action.value === "view" || action.value === "list");
    return allowed ? null : "Read-only: only gh issue view and gh issue list are allowed.";
  }
  if (sub.value === "pr") {
    const action = args[1];
    return action?.bare && GH_PR_ACTIONS.has(action.value)
      ? null
      : "Read-only: only gh pr view, list, diff, and checks are allowed.";
  }
  if (sub.value === "api") {
    return diagnoseGhApi(args.slice(1));
  }
  return "Read-only: only gh repo view, gh issue view|list, gh pr view|list|diff|checks, and read-only gh api are allowed.";
}

function diagnoseCommand(command: Command, index: number, routerHooks?: RouterShellHooks): string | null {
  const [head, ...args] = command;
  if (!head?.bare) {
    return "Read-only: command name must be unquoted; use rg -n, Get-Content, or git directly.";
  }
  const name = head.value.toLowerCase();
  if (!READERS.has(name)) {
    if (name === "rtk" || name === "rtk.exe") {
      return "Read-only: do not wrap commands with rtk; run git, rg, Get-Content, or Select-String directly.";
    }
    if (name === "find") {
      return "Read-only: find is not allowed; use Get-ChildItem, ls, or rg --files.";
    }
    if (name === "sed" || name === "awk") {
      return "Read-only: sed/awk are not allowed; use Get-Content, Select-String, or rg -n.";
    }
    return `Read-only: command '${head.value}' is not allowed. Use read, list, search tools, read-only shell commands (git status/diff/log/show, rg, Get-Content, Get-ChildItem), or the workspace check script.`;
  }
  if (index > 0 && FILE_READERS.has(name)) {
    return "Read-only: file readers (Get-Content, cat, Select-String) must be first in a pipe, or use rg -n directly.";
  }
  const isGit = name === "git";
  const ghSubcommand = name === "gh" ? args[0]?.value : undefined;
  const allowColonPrefix = isGit || (routerHooks?.allowColonPrefix?.(ghSubcommand) ?? false);
  for (const word of args) {
    const issue = diagnoseArgument(word, name, isGit, allowColonPrefix);
    if (issue) return issue;
  }
  // `cd` alone goes home and `cd -` goes back: both leave the worktree.
  if (name === "cd" || name === "set-location") {
    return args.length === 1 && !args[0].value.startsWith("-")
      ? null
      : "Read-only: cd requires one relative path inside the workspace.";
  }
  const options = OPTIONS[name];
  if (options && !args.flatMap(forms).every((text) => !text.startsWith("-") || options.test(text))) {
    return `Read-only: disallowed option for '${head.value}'; use standard flags like -n, --oneline, --stat, or --files.`;
  }
  if (isGit) {
    const rest = args[0]?.value === "--no-pager" ? args.slice(1) : args;
    const sub = rest[0];
    if (sub === undefined || !sub.bare || !GIT_READERS.has(sub.value)) {
      return "Read-only: only git status, diff, log, show, ls-files, grep, blame and rev-parse are allowed.";
    }
  }
  if (name === "gh") {
    return diagnoseGhCommand(args, routerHooks?.diagnoseGh);
  }
  return null;
}

function diagnoseShellSyntax(text: string): string {
  if (/[$`{}()]/.test(text)) {
    return "Read-only: no $, {} or () or backticks; use rg -n or plain Select-String.";
  }
  if (/[&<>#]/.test(text)) {
    return "Read-only: no &&, ||, &, redirects or # comments; run separate commands joined by ; or newline, or use rg -n / Get-Content.";
  }
  return "Read-only: plain ASCII only (no UNC paths, backslashes \\\\, lone CR or smart quotes).";
}

function parseShellStatements(command: unknown): { readonly statements: Pipeline[] } | { readonly error: string } {
  if (typeof command !== "string" || command.length > 4000) {
    return { error: "Read-only: invalid or overly long shell command." };
  }
  const text = command.replace(/\r\n/g, "\n");
  if (!text.trim()) return { error: "Read-only: empty shell command." };
  if (!ALLOWED_CHARS.test(text) || text.includes("\\\\")) {
    return { error: diagnoseShellSyntax(text) };
  }
  const statements = parse(text);
  if (!statements || statements.length === 0) {
    return {
      error:
        "Read-only: keep quotes balanced with no \\ or newlines inside quotes; use simple single-quoted arguments with rg -n or Get-Content.",
    };
  }
  return { statements };
}

export function diagnoseShellCommand(command: unknown, routerHooks?: RouterShellHooks): string | null {
  const parsed = parseShellStatements(command);
  if ("error" in parsed) return parsed.error;
  for (const pipeline of parsed.statements) {
    for (let i = 0; i < pipeline.length; i += 1) {
      const issue = diagnoseCommand(pipeline[i], i, routerHooks);
      if (issue) return issue;
    }
  }
  return null;
}

// Groups: 1 = --repo before the body, 2 = double-quoted body, 3 = single-quoted body, 4 = --repo after the body.
const IMPLEMENTER_ISSUE_COMMENT_RE =
  /^[ \t]*gh[ \t]+issue[ \t]+comment[ \t]+[0-9]+(?:[ \t]+(?:--repo|-R)[ \t]+([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+))?[ \t]+(?:(?:--body|-b)[ \t]+|--body=)(?:"([^"\r\n]+)"|'([^'\r\n]+)')(?:[ \t]+(?:--repo|-R)[ \t]+([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+))?[ \t]*$/;
const GITHUB_REMOTE_RE = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

/** "owner/name" from a GitHub remote URL, or null for any other host or shape. */
export function repoFromRemoteUrl(url: string): string | null {
  const match = GITHUB_REMOTE_RE.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;
const DOUBLE_QUOTED_COMMENT_FORBIDDEN_RE = /["`$%\\]/;
// cmd.exe ignores single quotes (% | & < > ^), and PowerShell 5.1 splits native args on inner ".
const SINGLE_QUOTED_COMMENT_FORBIDDEN_RE = /['"%|&<>^]/;

/**
 * True only for `gh issue comment <N> (--body|-b) <quoted>` or `--body=<quoted>` with no chaining, pipes,
 * redirects, or substitution. One `--repo`/`-R owner/name` is allowed only when it names the workspace's repo.
 */
function isImplementerIssueCommentCommand(command: unknown, ownRepo: string | null): boolean {
  if (typeof command !== "string" || command.length > 4000) return false;
  const match = IMPLEMENTER_ISSUE_COMMENT_RE.exec(command);
  if (!match) return false;
  if (match[1] !== undefined && match[4] !== undefined) return false;
  const repo = match[1] ?? match[4];
  if (repo !== undefined && (ownRepo === null || repo.toLowerCase() !== ownRepo.toLowerCase())) return false;
  const doubleBody = match[2];
  const singleBody = match[3];
  const body = doubleBody ?? singleBody;
  if (body === undefined || !PRINTABLE_ASCII_RE.test(body)) return false;
  if (doubleBody !== undefined && DOUBLE_QUOTED_COMMENT_FORBIDDEN_RE.test(doubleBody)) return false;
  if (singleBody !== undefined && SINGLE_QUOTED_COMMENT_FORBIDDEN_RE.test(singleBody)) return false;
  return !mentionsRealEnvFile(body);
}

/** True only when every command is a known read-only command with safe arguments. */
export function isReadOnlyCommand(command: unknown): boolean {
  return diagnoseShellCommand(command) === null;
}

export interface PermissionRequestLike {
  readonly provider?: string;
  readonly kind: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly detail?: unknown;
  readonly actions?: readonly { readonly id: string; readonly behavior: string }[];
}

export interface ReadOnlyDecisionContext {
  readonly readOnly: boolean;
  readonly checkCommand?: string | null;
  readonly workspaceId?: string | null;
  readonly workspaceDir?: string | null;
}

export type PermissionDecision =
  | { readonly behavior: "allow"; readonly selectedActionId?: string }
  | { readonly behavior: "deny"; readonly selectedActionId?: string; readonly message: string };

const SHELL_TOOLS = new Set(["run_command", "bash", "powershell", "shell", "execute", "exec"]);

const READ_LIST_SEARCH_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list",
  "ls",
  "list_dir",
  "find_by_name",
  "glob",
  "search",
  "grep",
  "grep_search",
  "web_search",
  "websearch",
  "search_web",
  "ripgrep",
  "find_in_files",
]);

// Aligned with scripts/lib/secret-scan.js FORBIDDEN_FILE: only .env.example, .env.sample, .env.template are safe.
const REAL_ENV_FILE_RE = /(?:^|[\\/])\.env(?:(?:\.(?!example$|sample$|template$)|[_-])[^\\/]+)?$/i;
const ENV_SEARCH_PATTERN_RE = /(?:^|[\\/])(?:\*\.env|\.env\*)/i;

const PATH_INPUT_KEYS = [
  "file_path",
  "filePath",
  "path",
  "file",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "target_file",
  "SearchPath",
  "SearchDirectory",
  "Directory",
] as const;

const SEARCH_PATTERN_KEYS = ["glob", "pattern", "Pattern", "include", "includes", "Includes"] as const;

function detailTypeOf(detail: unknown): string | null {
  if (!detail || typeof detail !== "object" || !("type" in detail)) return null;
  return typeof detail.type === "string" ? detail.type : null;
}

export function shellCommand(request: PermissionRequestLike): unknown {
  const detail = request.detail;
  if (detail && typeof detail === "object" && "type" in detail && detail.type === "shell" && "command" in detail) {
    return detail.command;
  }
  if (!SHELL_TOOLS.has(request.name.toLowerCase())) return undefined;
  return request.input?.CommandLine ?? request.input?.command;
}

export function isShellRequest(request: PermissionRequestLike): boolean {
  return detailTypeOf(request.detail) === "shell" || SHELL_TOOLS.has(request.name.toLowerCase());
}

/** Extracts the trimmed shell command string from a permission request when present. */
export function extractShellCommand(request: PermissionRequestLike): string | undefined {
  const raw = shellCommand(request);
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

export function requestCwd(request: PermissionRequestLike): string | null {
  const detail = request.detail;
  if (detail && typeof detail === "object" && "cwd" in detail && typeof detail.cwd === "string" && detail.cwd.trim()) {
    return detail.cwd.trim();
  }
  const input = request.input;
  if (!input) return null;
  for (const key of ["Cwd", "cwd", "workdir", "working_directory"] as const) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function isCwdInsideWorkspace(cwd: string, workspaceDir: string | null | undefined): boolean {
  if (!workspaceDir) return false;
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, cwd);
  const rel = path.relative(root, resolved);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isRealEnvFilePath(filePath: string): boolean {
  const cleaned = filePath.replace(/^["']|["']$/g, "");
  const base = cleaned.split(/[\\/]/).pop() ?? "";
  if (base.toLowerCase() === ".envrc") return true;
  return REAL_ENV_FILE_RE.test(cleaned);
}

/** True when any `.env…` name inside a shell word or text is a real env file. */
function mentionsRealEnvFile(word: string): boolean {
  const lower = word.toLowerCase();
  for (let i = lower.indexOf(".env"); i !== -1; i = lower.indexOf(".env", i + 1)) {
    const name = lower.slice(i).split(/[:=,;\s()[\]]/)[0] ?? "";
    if (isRealEnvFilePath(name)) return true;
  }
  return false;
}

function isEnvSearchPattern(value: string): boolean {
  const cleaned = value.replace(/^["']|["']$/g, "");
  return isRealEnvFilePath(cleaned) || ENV_SEARCH_PATTERN_RE.test(cleaned);
}

function matchesSearchValue(value: unknown, check: (text: string) => boolean): boolean {
  if (typeof value === "string") return check(value);
  if (Array.isArray(value)) return value.some((item) => typeof item === "string" && check(item));
  return false;
}

function targetsRealEnvFile(request: PermissionRequestLike): boolean {
  const detail = request.detail;
  if (detail && typeof detail === "object" && "filePath" in detail && typeof detail.filePath === "string") {
    if (isRealEnvFilePath(detail.filePath)) return true;
  }
  if (!request.input) return false;
  for (const key of PATH_INPUT_KEYS) {
    if (matchesSearchValue(request.input[key], isRealEnvFilePath)) return true;
  }
  for (const key of SEARCH_PATTERN_KEYS) {
    if (matchesSearchValue(request.input[key], isEnvSearchPattern)) return true;
  }
  return false;
}

export function allowDecision(request: PermissionRequestLike): PermissionDecision {
  if (!request.actions?.length) return { behavior: "allow" };
  // Only a one-time allow action. Never an "always allow" variant.
  const allow = request.actions.find(
    (action) => action.behavior === "allow" && (action.id === "allow" || action.id === "allow_once"),
  );
  return allow
    ? { behavior: "allow", selectedActionId: allow.id }
    : denyDecision(request, "Read-only: no one-time allow action is available.");
}

export function denyDecision(request: PermissionRequestLike, message: string): PermissionDecision {
  const denyAction =
    request.actions?.find(
      (action) => action.behavior === "deny" && (action.id === "deny" || action.id === "reject_once"),
    ) ?? request.actions?.find((action) => action.behavior === "deny");
  return denyAction ? { behavior: "deny", selectedActionId: denyAction.id, message } : { behavior: "deny", message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Extracts `scripts.check.command` from raw `paseo.json` text, or null when missing or invalid. */
export function parseCheckCommand(rawJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) return null;
    const scripts = parsed.scripts;
    if (!isRecord(scripts)) return null;
    const check = scripts.check;
    if (!isRecord(check)) return null;
    if (check.type !== undefined && check.type !== "script") return null;
    if (typeof check.command !== "string") return null;
    const normalized = check.command.replace(/\r\n/g, "\n").trim();
    return normalized.length > 0 ? normalized : null;
  } catch (error) {
    console.warn(
      "[agent-policy] failed to parse paseo.json:",
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

function normalizeCommand(command: string): string {
  return command.replace(/\r\n/g, "\n").trim();
}

function matchesCheckCommand(command: unknown, checkCommand: string | null | undefined): boolean {
  if (typeof command !== "string" || typeof checkCommand !== "string") return false;
  const expected = normalizeCommand(checkCommand);
  return expected.length > 0 && normalizeCommand(command) === expected;
}

const START_WORKSPACE_SCRIPT_TOOLS = new Set([
  "start_workspace_script",
  "mcp__paseo__start_workspace_script",
  "mcp_paseo_start_workspace_script",
]);

const LIST_WORKSPACE_SCRIPTS_TOOLS = new Set([
  "list_workspace_scripts",
  "mcp__paseo__list_workspace_scripts",
  "mcp_paseo_list_workspace_scripts",
]);

function matchesWorkspace(inputWorkspaceId: unknown, agentWorkspaceId: string | null | undefined): boolean {
  if (typeof inputWorkspaceId !== "string" || agentWorkspaceId === undefined) return true;
  return agentWorkspaceId !== null && inputWorkspaceId === agentWorkspaceId;
}

const EDIT_WRITE_TOOLS = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "delete_file",
]);

const SUB_AGENT_TOOLS = new Set([
  "agent",
  "task",
  "invoke_subagent",
  "define_subagent",
  "create_agent",
  "mcp__paseo__create_agent",
  "mcp_paseo_create_agent",
]);

const NON_TOOL_HINTS: Readonly<Record<string, string>> = {
  plan: "Read-only: cannot exit plan mode or wait for approval. Return your findings directly.",
  question: "Read-only: cannot ask interactive questions. Return your findings and list any open questions in your reply.",
  mode: "Read-only: cannot change mode. Stay in plan mode and return your findings directly.",
};

function nonReadOnlyToolHint(request: PermissionRequestLike, detailType: string | null, normalizedName: string): string {
  if (detailType === "edit" || detailType === "write" || EDIT_WRITE_TOOLS.has(normalizedName)) {
    return "Read-only: cannot edit, write, or delete files. Report the needed change with file:line instead.";
  }
  if (detailType === "sub_agent" || SUB_AGENT_TOOLS.has(normalizedName)) {
    return "Read-only: cannot start other agents. Inspect files directly with read, list, or search tools.";
  }
  if (detailType === "fetch" || normalizedName === "fetch" || normalizedName === "webfetch") {
    return "Read-only: web fetch is not allowed. Use local read, list, or search tools.";
  }
  return `Read-only: tool '${request.name}' is not allowed. Use read, list, search tools, read-only shell commands, or the workspace check script.`;
}

function evaluateRestrictedPermission(
  request: PermissionRequestLike,
  context: {
    readonly checkCommand?: string | null;
    readonly workspaceId?: string | null;
    readonly workspaceDir?: string | null;
  },
): PermissionDecision {
  if (request.kind !== "tool") {
    return denyDecision(
      request,
      NON_TOOL_HINTS[request.kind] ??
        "Read-only: this request type is not allowed. Use read, list, search tools or read-only shell commands.",
    );
  }

  const detailType = detailTypeOf(request.detail);
  const normalizedName = request.name.toLowerCase();

  if (isShellRequest(request)) {
    const cwd = requestCwd(request);
    if (cwd !== null && !isCwdInsideWorkspace(cwd, context.workspaceDir)) {
      return denyDecision(request, "Read-only: shell working directory must be inside the workspace.");
    }
    const command = shellCommand(request);
    if (matchesCheckCommand(command, context.checkCommand)) {
      return allowDecision(request);
    }
    const issue = diagnoseShellCommand(command);
    if (issue === null) return allowDecision(request);
    return denyDecision(request, issue);
  }

  if (LIST_WORKSPACE_SCRIPTS_TOOLS.has(normalizedName)) {
    return matchesWorkspace(request.input?.workspaceId, context.workspaceId)
      ? allowDecision(request)
      : denyDecision(request, "Read-only: cannot list scripts outside this workspace.");
  }

  if (START_WORKSPACE_SCRIPT_TOOLS.has(normalizedName)) {
    if (!matchesWorkspace(request.input?.workspaceId, context.workspaceId)) {
      return denyDecision(request, "Read-only: cannot run scripts outside this workspace.");
    }
    return request.input?.scriptName === "check"
      ? allowDecision(request)
      : denyDecision(request, "Read-only: only the workspace check script may be started.");
  }

  if (detailType === "read" || detailType === "search" || READ_LIST_SEARCH_TOOLS.has(normalizedName)) {
    if (targetsRealEnvFile(request)) {
      return denyDecision(
        request,
        "Read-only: real .env files may hold secrets. Read .env.example instead, or exclude .env files from search.",
      );
    }
    return allowDecision(request);
  }

  return denyDecision(request, nonReadOnlyToolHint(request, detailType, normalizedName));
}

/**
 * Decides a permission request for an agent. Returns null for non-read-only agents so normal
 * permission handling applies. For read-only agents, always returns allow or deny with a hint.
 */
export function readOnlyPermissionDecision(
  request: PermissionRequestLike,
  context: ReadOnlyDecisionContext,
): PermissionDecision | null {
  if (!context.readOnly) return null;
  return evaluateRestrictedPermission(request, context);
}

/**
 * Auto-allows a single `gh issue comment` shell command for implementer agents.
 * Returns null for everything else so normal parent permission handling applies.
 */
export function implementerPermissionDecision(
  request: PermissionRequestLike,
  context: { readonly workspaceDir?: string | null; readonly repo?: string | null },
): PermissionDecision | null {
  if (request.kind !== "tool" || !isShellRequest(request)) return null;
  const cwd = requestCwd(request);
  if (cwd !== null && !isCwdInsideWorkspace(cwd, context.workspaceDir)) return null;
  if (!isImplementerIssueCommentCommand(shellCommand(request), context.repo ?? null)) return null;
  const decision = allowDecision(request);
  return decision.behavior === "allow" ? decision : null;
}

const READ_ONLY_MODES = new Set<unknown>(["plan", "auto", "explorer-opencode"]);

/** True when the agent config runs in plan or auto mode with the read-only marker prompt. */
export function isReadOnlyConfig(config: { readonly systemPrompt?: unknown; readonly modeId?: unknown }): boolean {
  const prompt = config.systemPrompt;
  return (
    READ_ONLY_MODES.has(config.modeId) && typeof prompt === "string" && prompt.trimStart().startsWith(READ_ONLY_MARKER)
  );
}

/** Agent metadata with the read-only flag set from the config only. A flag from the caller is dropped. */
export function withReadOnlyFlag<T>(
  metadata: Readonly<Record<string, T>> | undefined,
  config: { readonly systemPrompt?: unknown; readonly modeId?: unknown },
): Record<string, T | boolean> {
  const rest: Record<string, T | boolean> = Object.fromEntries(
    Object.entries(metadata ?? {}).filter(([key]) => key !== READ_ONLY_META),
  );
  return isReadOnlyConfig(config) ? { ...rest, [READ_ONLY_META]: true } : rest;
}
