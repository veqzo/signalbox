import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
  implementerPermissionDecision,
  repoFromRemoteUrl,
  isReadOnlyCommand,
  parseCheckCommand,
  readOnlyPermissionDecision,
} from "./readonly.ts";

const allowed = (command: string) => assert.equal(isReadOnlyCommand(command), true, JSON.stringify(command));
const manual = (command: unknown) => assert.equal(isReadOnlyCommand(command), false, JSON.stringify(command));

test("common read commands are approved", () => {
  for (const command of [
    // A reviewer agent ran this one during the 2026-12-03 audit.
    String.raw`Get-ChildItem -Path rules, templates\project -Recurse -File | Select-Object -ExpandProperty FullName`,
    "git status --short",
    "git --no-pager log --oneline -20",
    "git diff master...HEAD -- scripts/hooks",
    "git log --format=%h:%s -5",
    "git show HEAD~1:README.md",
    "rg -n 'TODO|FIXME' scripts",
    "Select-String -Path README.md, CLAUDE.md -Pattern 'Explore|haiku'",
    "Get-Content README.md -TotalCount 40",
    "cat package.json | head -20",
    "Get-ChildItem -Recurse -Filter *.md | Measure-Object",
    "Get-Content .env.example",
    "Get-Content .env.sample",
    "Get-Content .env.template",
    "gh repo view",
    "gh repo view --json description,repositoryTopics,homepageUrl,visibility",
    "gh issue view 26",
    "gh issue list --json number,title",
    "gh pr view 12",
    "gh pr list",
    "gh pr diff 12",
    "gh pr checks 12",
    "gh api repos/owner/repo",
    "gh api -X GET repos/owner/repo",
    "gh api --method=GET repos/owner/repo",
    "git status\r\ngit diff --stat",
    "cd scripts; ls",
  ]) allowed(command);
});

test("findings of the 2026-12-03 security review stay manual", () => {
  for (const command of [
    `echo "'"; git push; echo "'"`, // 1: quotes inside other quotes
    String.raw`echo \'; git push; echo \'`, // 2: escaped quotes
    "echo 'a’; git push; echo ‘b'", // 2: smart quotes
    "git status # it's fine",
    "$x += git push origin master", // 3
    "$a, $b = git push",
    "$SHELL -c 'git push'", // 4
    "$alias:ls='Remove-Item'; ls a.txt", // 5
    "$f = Get-Item a.txt; echo $f.'Delete'()", // 6
    "git status\rgh pr merge 1", // 7: lone CR
    "git grep -Ocalc foo", // 8
    "git grep -nOcalc foo",
    `git log -1 "--output=x.txt"`, // 9
    "rg '--pre=./x.sh' foo",
    String.raw`rg --pre\=./x.sh foo`,
    "rg --hostname-bin=./x --hyperlink-format='{host}' foo", // 10
    "tree -o out.txt",
    "git log > nul.txt", // 11
    "echo x >/dev/null-x",
    "echo $ANTHROPIC_API_KEY", // 12
    "cat /proc/self/environ",
    "gc .e*", // 13
    `gc .e"nv"`,
    "gc ('.e'+'nv')",
    "rg -uuu KEY .",
    "rg --hidden KEY",
    `gci e"nv:"`,
    "cat ~/.ssh/id_ed25519", // 14
    "cat .envrc",
    "cat config/.env_prod",
    "cat .env.example.local",
    "cat .env.production.local",
    "cat .env.dist",
    "rg -n KEY --glob=.env",
    "rg -n KEY -g.env.local",
    "git show HEAD:config/.env",
    "gh",
    "gh auth status",
    "gh pr create",
    "gh pr merge 1",
    "gh pr checkout 1",
    "gh issue create",
    "gh issue close 1",
    "gh repo clone owner/repo",
    "gh api -X POST repos/owner/repo",
    "gh api --method DELETE repos/owner/repo",
    "gh api --method=PATCH repos/owner/repo",
    "gh api -f title=x repos/owner/repo",
    "gh api -F count=1 repos/owner/repo",
    "gh api --field a=b repos/owner/repo",
    "gh api --raw-field a=b repos/owner/repo",
    "gh api --input body.json repos/owner/repo",
    "cat ../other/file",
    "Get-Content D:/data/secret.txt",
    String.raw`Get-Content \\attacker.example\s\f`, // 15
    "Get-Content //attacker.example/s/f",
  ]) manual(command);
});

test("findings of the re-review stay manual", () => {
  for (const command of [
    `rg "foo"--pre=./x.cmd src`, // A: PowerShell splits a word that starts with a quote
    `git log "-1"--output=x.txt`,
    "Select-String 'a'/srv/app/.credentials.json", // B
    "Select-String 'a'//host/share/f",
    "git grep --open-files-in-pag=calc foo", // C: abbreviated long option
    "git blame --contents=D:/keys/id_ed25519 README.md", // D
    "git diff D:/keys/id_ed25519 README.md",
    "cd; cat .ssh/id_ed25519", // E
    "cd -; cat file",
    "cd",
    "grep --recur KEY .", // F
    "git grep --untracked --no-exclude-standard KEY", // G
    "git grep --no-inde KEY .",
    "cat ENV~1", // H: 8.3 short name
    String.raw`rg 'a b\' ' --pre=./x.cmd ' src`, // third pass: Windows PowerShell 5.1 native quoting
    `git grep 'x\\" --open-files-in-pager=calc'`,
    `rg 'say "hi"' src`,
    "git log --format=%GS -1",
    "wc --files0-from=list",
    "Select-String -Path ,README.md -Pattern x",
  ]) manual(command);
});

test("writes, other programs and PowerShell tricks stay manual", () => {
  for (const command of [
    "Remove-Item -Recurse dist",
    "rm -rf node_modules",
    "Get-ChildItem | Remove-Item",
    "Get-ChildItem -Filter .e* | Get-Content",
    "Get-ChildItem | Select-String KEY",
    "git push origin feat/x",
    "git -c core.pager=evil log",
    "git diff --no-index a b",
    "git diff --ext-diff",
    "Get-ChildItem | ForEach-Object Delete",
    "Where-Object { $_.Length -gt 0 }",
    "(Get-Item a.txt).Delete()",
    "[IO.File]::WriteAllText('a', 'b')",
    "& 'C:\\tools\\x.exe'",
    "git status && git push",
    "git status || git push",
    "git status |",
    "Invoke-Expression 'ls'",
    "npm test",
    "'rm' -rf x",
    String.raw`\rm -rf x`,
    "PAGER=evil git log",
    "grep -r KEY .",
    "grep -rn KEY src",
    "git log --% x",
    "Get-Content `\nx",
    "cat 'unclosed",
    "echo \"a\\\"; git push; \\\"\"",
    "",
    "   ",
  ]) manual(command);
});

test("non-string input is not read-only", () => {
  for (const value of [undefined, null, 1, {}, ["ls"]]) manual(value);
});

test("gh api enforces GET-only and flag allowlist including combined short flags", () => {
  for (const command of [
    "gh api --paginate repos/owner/repo",
    "gh api -q .title repos/owner/repo",
    "gh api --jq .title repos/owner/repo",
    "gh api --jq=.title repos/owner/repo",
    "gh api --hostname github.example.com repos/owner/repo",
    "gh api --cache 1h repos/owner/repo",
    "gh api --method GET repos/owner/repo",
  ]) {
    allowed(command);
  }
  for (const command of [
    "gh api -iXDELETE repos/o/r/issues/comments/1",
    "gh api -iX POST repos/o/r/issues/comments/1",
    "gh api -qXPOST repos/o/r",
    "gh api -if a=b repos/o/r",
    "gh api -iF a=b repos/o/r",
    "gh api -i repos/o/r",
    "gh api --unknown repos/o/r",
    "gh api -H X-HTTP-Method-Override=DELETE repos/o/r",
    "gh api --header=X-HTTP-Method-Override=POST repos/o/r",
    "gh api -X",
    "gh api --jq",
  ]) {
    manual(command);
  }
});

const agyRequest = (command: string) => ({
  provider: "antigravity",
  kind: "tool",
  name: "run_command",
  input: { CommandLine: command },
  detail: { type: "shell", command },
  actions: [
    { id: "allow", behavior: "allow" },
    { id: "deny", behavior: "deny" },
  ],
});

test("non-read-only agents get no decision for any request", () => {
  assert.equal(readOnlyPermissionDecision(agyRequest("git status"), { readOnly: false }), null);
  assert.equal(readOnlyPermissionDecision(agyRequest("git push"), { readOnly: false }), null);
  assert.equal(
    readOnlyPermissionDecision({ provider: "claude", kind: "tool", name: "Edit" }, { readOnly: false }),
    null,
  );
  assert.equal(
    readOnlyPermissionDecision({ provider: "antigravity", kind: "plan", name: "ExitPlanMode" }, { readOnly: false }),
    null,
  );
});

test("implementer issue comments may name the workspace's own repo with --repo or -R", () => {
  const ctx = { workspaceDir: path.resolve("repo"), repo: "Owner/Self" };
  for (const command of [
    'gh issue comment 47 --repo owner/self --body "Step 1 done (16/16 pass)."',
    "gh issue comment 47 -R Owner/Self -b 'done'",
    'gh issue comment 47 --body "done" --repo owner/self',
  ]) {
    assert.deepEqual(implementerPermissionDecision(agyRequest(command), ctx), {
      behavior: "allow",
      selectedActionId: "allow",
    }, command);
  }
  for (const command of [
    'gh issue comment 47 --repo owner/other --body "x"',
    'gh issue comment 47 --repo owner/self.evil --body "x"',
    'gh issue comment 47 --repo owner/self --body "x" --repo owner/self',
    'gh issue comment 47 --repo=owner/self --body "x"',
    'gh issue comment 47 --repo "owner/self" --body "x"',
  ]) {
    assert.equal(implementerPermissionDecision(agyRequest(command), ctx), null, command);
  }
  const noRepo = { workspaceDir: path.resolve("repo"), repo: null };
  assert.equal(implementerPermissionDecision(agyRequest('gh issue comment 47 --repo owner/self --body "x"'), noRepo), null);
});

test("repoFromRemoteUrl reads owner/name from GitHub remote URLs only", () => {
  assert.equal(repoFromRemoteUrl("https://github.com/acme/widgets"), "acme/widgets");
  assert.equal(repoFromRemoteUrl("https://github.com/acme/widgets.git\n"), "acme/widgets");
  assert.equal(repoFromRemoteUrl("git@github.com:acme/widgets.git"), "acme/widgets");
  assert.equal(repoFromRemoteUrl("https://gitlab.com/acme/widgets"), null);
  assert.equal(repoFromRemoteUrl(""), null);
});

test("implementer agents auto-allow single gh issue comment commands and leave other writes manual", () => {
  const ctx = { workspaceDir: path.resolve("repo") };
  for (const command of [
    'gh issue comment 35 --body "x"',
    "gh issue comment 35 --body 'x'",
    'gh issue comment 35 --body "Note: done"',
    'gh issue comment 35 --body "ran /verify"',
    'gh issue comment 35 --body "ready?"',
    'gh issue comment 35 --body="done"',
    "gh issue comment 35 --body='done'",
    'gh issue comment 40 --body "Step 1: fixed cap-alerts (95/95 pass)! See #40 @veqzo [done]: check /verify?"',
    "gh issue comment 40 --body 'Step 1: fixed cap-alerts (95/95 pass)! See #40 @veqzo [done]: check /verify?'",
    'gh issue comment 40 -b "Progress (1/3): updated #40 @owner [ok]!"',
    "gh issue comment 40 -b 'Progress (1/3): updated #40 @owner [ok]!'",
    'gh issue comment 40 --body="Done: check /status? (#40)"',
    'gh issue comment 40 --body "Updated .env.example safely"',
  ]) {
    assert.deepEqual(implementerPermissionDecision(agyRequest(command), ctx), {
      behavior: "allow",
      selectedActionId: "allow",
    }, command);
  }
  assert.deepEqual(
    implementerPermissionDecision(
      { provider: "claude", kind: "tool", name: "Bash", input: { command: 'gh issue comment 35 -b "x"' } },
      ctx,
    ),
    { behavior: "allow" },
  );

  for (const command of [
    "gh pr create",
    "gh pr merge 1",
    "gh issue close 1",
    "gh issue edit 1",
    "git push",
    'gh issue comment 35 --body "x" && rm -rf .',
    'gh issue comment 35 --body "x"; git push',
    'gh issue comment 35 --body "x"\nrm -rf .',
    'gh issue comment 35 --body "a\nb"',
    'gh issue comment 35 --body "a\r\nb"',
    'gh issue comment 35 --body "x" | cat',
    'gh issue comment 35 --body "x" > out.txt',
    'gh issue comment 35 --body "$(whoami)"',
    'gh issue comment 35 --body "`whoami`"',
    'gh issue comment 35 --body "${HOME}"',
    'gh issue comment 35 --body "$env:USERPROFILE"',
    'gh issue comment 35 --body "%USERPROFILE%"',
    'gh issue comment 35 --body "a\\b"',
    "gh issue comment 35 --body 'a | cat'",
    "gh issue comment 35 --body 'a && rm -rf .'",
    "gh issue comment 35 --body 'a & calc'",
    "gh issue comment 35 --body '%PATH%'",
    "gh issue comment 35 --body 'a > out'",
    "gh issue comment 35 --body 'a < in'",
    "gh issue comment 35 --body 'a ^ b'",
    `gh issue comment 35 --body 'x " --body-file secret.txt'`,
    'gh issue comment 35 --body "x\u201d; git push"',
    "gh issue comment 35 --body \u201cx\u201d",
    'FOO=1 gh issue comment 35 --body "x"',
    'gh issue comment 35 --body "x" extra',
    "gh issue comment 35 --body-file README.md",
    'gh issue comment 35 --body-file "README.md"',
    "gh issue comment 35 -F README.md",
    'gh issue comment 35 -F "README.md"',
    'gh issue comment 35 --repo owner/other --body "x"',
    'gh issue comment 35 --body "x" --repo owner/other',
    'gh issue comment 35 -R owner/other --body "x"',
    'gh issue comment 35 --edit-last --body "x"',
    "gh issue comment 35 --delete-last",
    'gh issue comment 35 --create-if-none --body "x"',
    "gh issue comment 35 --web",
    "gh issue comment 35 -w",
    "gh issue comment 35 -e",
    "gh issue comment 35 --editor",
    'gh issue comment abc --body "x"',
    'gh issue comment #35 --body "x"',
    'gh issue comment 35a --body "x"',
    "gh issue comment 35",
    "gh issue comment 35 --body",
    "gh issue comment 35 -b",
    "gh issue comment 35 --body=",
    'gh issue comment 35 --body ""',
    "gh issue comment 35 --body ''",
    "gh issue comment 35 --body *",
    "gh issue comment 35 --body=done",
    "gh issue comment 35 -b x",
    'gh issue comment 35 --body "x" --body "y"',
    'gh issue comment 35 --body "x" -b "y"',
    'gh issue comment 35 --body "secret .env"',
    'gh issue comment 35 --body "read .env now"',
    'gh issue comment 35 --body "check (.env.local) file"',
  ]) {
    assert.equal(implementerPermissionDecision(agyRequest(command), ctx), null, command);
  }

  assert.equal(
    implementerPermissionDecision({ provider: "antigravity", kind: "tool", name: "write_file" }, ctx),
    null,
  );
  assert.equal(
    implementerPermissionDecision(
      { ...agyRequest('gh issue comment 35 --body "x"'), detail: { type: "shell", command: 'gh issue comment 35 --body "x"', cwd: path.resolve("other") } },
      ctx,
    ),
    null,
  );
  // Read-only agents still deny gh issue comment.
  assert.equal(readOnlyPermissionDecision(agyRequest('gh issue comment 35 --body "x"'), { readOnly: true })?.behavior, "deny");
});

test("read, list and search tool calls are approved for read-only agents", () => {
  const ro = { readOnly: true } as const;
  assert.deepEqual(
    readOnlyPermissionDecision(
      {
        provider: "antigravity",
        kind: "tool",
        name: "read_file",
        detail: { type: "read", filePath: "C:/repo/README.md" },
        actions: [
          { id: "allow", behavior: "allow" },
          { id: "deny", behavior: "deny" },
        ],
      },
      ro,
    ),
    { behavior: "allow", selectedActionId: "allow" },
  );
  assert.deepEqual(
    readOnlyPermissionDecision(
      {
        provider: "antigravity",
        kind: "tool",
        name: "grep_search",
        detail: { type: "search", query: "READ_ONLY", toolName: "grep" },
        actions: [
          { id: "allow", behavior: "allow" },
          { id: "deny", behavior: "deny" },
        ],
      },
      ro,
    ),
    { behavior: "allow", selectedActionId: "allow" },
  );
  for (const name of ["Read", "Glob", "Grep", "LS", "WebSearch"]) {
    assert.deepEqual(
      readOnlyPermissionDecision({ provider: "claude", kind: "tool", name, input: { file_path: "src/index.ts" } }, ro),
      { behavior: "allow" },
      name,
    );
  }
  for (const name of ["view_file", "view_file_outline", "view_code_item", "list_dir", "find_by_name", "grep_search"]) {
    assert.deepEqual(
      readOnlyPermissionDecision({ provider: "antigravity", kind: "tool", name, input: { path: "src" } }, ro),
      { behavior: "allow" },
      name,
    );
  }
  // Safe .env.example / .env.sample / .env.template reads are allowed; every real .env file is denied.
  for (const safe of [".env.example", ".env.sample", ".env.template"]) {
    assert.deepEqual(
      readOnlyPermissionDecision(
        { provider: "claude", kind: "tool", name: "Read", input: { file_path: `C:/repo/${safe}` } },
        ro,
      ),
      { behavior: "allow" },
      safe,
    );
  }
  for (const unsafe of [".env", ".env.local", ".env.production.local", ".env.example.local", ".env.dist"]) {
    const res = readOnlyPermissionDecision(
      { provider: "claude", kind: "tool", name: "Read", input: { file_path: `C:/repo/${unsafe}` } },
      ro,
    );
    assert.equal(res?.behavior, "deny", unsafe);
    assert.match(res?.message ?? "", /Read-only:.*\.env\.example/i, unsafe);
  }
  // Search/glob tools targeting .env* in glob/pattern/include keys are denied.
  for (const input of [
    { path: ".", glob: ".env*" },
    { path: ".", pattern: "**/.env*" },
    { SearchDirectory: ".", Pattern: ".env.*" },
    { SearchDirectory: ".", Includes: [".env*"] },
  ]) {
    const res = readOnlyPermissionDecision(
      { provider: "claude", kind: "tool", name: "Grep", input },
      ro,
    );
    assert.equal(res?.behavior, "deny", JSON.stringify(input));
    assert.match(res?.message ?? "", /Read-only:.*\.env\.example/i, JSON.stringify(input));
  }
  const envDeny = readOnlyPermissionDecision(
    {
      provider: "antigravity",
      kind: "tool",
      name: "read_file",
      detail: { type: "read", filePath: "C:/repo/.env.local" },
      actions: [
        { id: "allow", behavior: "allow" },
        { id: "deny", behavior: "deny" },
      ],
    },
    ro,
  );
  assert.equal(envDeny?.behavior, "deny");
  assert.equal(envDeny?.selectedActionId, "deny");
  assert.match(envDeny?.message ?? "", /Read-only:.*\.env\.example/i);
});

test("an agy read shell request gets the one-time allow action", () => {
  assert.deepEqual(readOnlyPermissionDecision(agyRequest("git status"), { readOnly: true }), {
    behavior: "allow",
    selectedActionId: "allow",
  });
});

test("a Claude Bash read request without actions is allowed", () => {
  assert.deepEqual(
    readOnlyPermissionDecision(
      { provider: "claude", kind: "tool", name: "Bash", input: { command: "git diff" } },
      { readOnly: true },
    ),
    { behavior: "allow" },
  );
});

test("shell requests honour request cwd and deny reads outside the workspace", () => {
  const workspaceDir = "C:/repo/worktree";
  assert.deepEqual(
    readOnlyPermissionDecision(
      {
        provider: "antigravity",
        kind: "tool",
        name: "run_command",
        input: { CommandLine: "cat README.md", Cwd: "C:/repo/worktree/packages/app" },
        detail: { type: "shell", command: "cat README.md" },
        actions: [
          { id: "allow", behavior: "allow" },
          { id: "deny", behavior: "deny" },
        ],
      },
      { readOnly: true, workspaceDir },
    ),
    { behavior: "allow", selectedActionId: "allow" },
  );

  for (const outsideCwd of ["C:/other", "../outside", "/etc"]) {
    const res = readOnlyPermissionDecision(
      {
        provider: "antigravity",
        kind: "tool",
        name: "run_command",
        input: { CommandLine: "cat README.md", Cwd: outsideCwd },
        detail: { type: "shell", command: "cat README.md" },
        actions: [
          { id: "allow", behavior: "allow" },
          { id: "deny", behavior: "deny" },
        ],
      },
      { readOnly: true, workspaceDir },
    );
    assert.equal(res?.behavior, "deny", outsideCwd);
    assert.match(res?.message ?? "", /Read-only:.*working directory|workspace/i, outsideCwd);
  }
});

test("workspace check script is approved via shell command or workspace script MCP tools", () => {
  const checkCmd =
    'node --test "scripts/**/*.test.js" && npm run --prefix paseo/plugins/agent-policy typecheck && npm test --prefix paseo/plugins/agent-policy';
  const paseoJson = JSON.stringify({
    worktree: { setup: ["npm ci --prefix paseo/plugins/agent-policy"] },
    scripts: {
      check: { command: checkCmd },
      dev: { type: "service", command: "npm run dev" },
    },
  });
  assert.equal(parseCheckCommand(paseoJson), checkCmd);
  assert.equal(parseCheckCommand(JSON.stringify({ scripts: { check: { type: "service", command: "npm start" } } })), null);
  assert.equal(parseCheckCommand("not-json"), null);

  // Shell invocation matching scripts.check.command (trimmed / CRLF normalized) is approved even with && and *.
  assert.deepEqual(
    readOnlyPermissionDecision(agyRequest(`  ${checkCmd}  `), { readOnly: true, checkCommand: checkCmd }),
    { behavior: "allow", selectedActionId: "allow" },
  );
  // Appending another command to the check command is denied.
  const injected = readOnlyPermissionDecision(agyRequest(`${checkCmd} && git push`), {
    readOnly: true,
    checkCommand: checkCmd,
  });
  assert.equal(injected?.behavior, "deny");
  assert.equal(injected?.selectedActionId, "deny");

  // Paseo MCP workspace script tools: check script and list_workspace_scripts are approved; other scripts or workspaces are denied.
  for (const name of ["start_workspace_script", "mcp__paseo__start_workspace_script", "mcp_paseo_start_workspace_script"]) {
    assert.deepEqual(
      readOnlyPermissionDecision(
        {
          provider: "antigravity",
          kind: "tool",
          name,
          input: { workspaceId: "wks-1", scriptName: "check" },
          actions: [
            { id: "allow", behavior: "allow" },
            { id: "deny", behavior: "deny" },
          ],
        },
        { readOnly: true, workspaceId: "wks-1" },
      ),
      { behavior: "allow", selectedActionId: "allow" },
      name,
    );
  }
  const otherScript = readOnlyPermissionDecision(
    {
      provider: "claude",
      kind: "tool",
      name: "mcp__paseo__start_workspace_script",
      input: { workspaceId: "wks-1", scriptName: "dev" },
    },
    { readOnly: true, workspaceId: "wks-1" },
  );
  assert.equal(otherScript?.behavior, "deny");
  assert.match(otherScript?.message ?? "", /Read-only:.*check/i);

  const otherWorkspace = readOnlyPermissionDecision(
    {
      provider: "claude",
      kind: "tool",
      name: "mcp__paseo__start_workspace_script",
      input: { workspaceId: "wks-other", scriptName: "check" },
    },
    { readOnly: true, workspaceId: "wks-1" },
  );
  assert.equal(otherWorkspace?.behavior, "deny");

  assert.deepEqual(
    readOnlyPermissionDecision(
      {
        provider: "claude",
        kind: "tool",
        name: "mcp__paseo__list_workspace_scripts",
        input: { workspaceId: "wks-1" },
      },
      { readOnly: true, workspaceId: "wks-1" },
    ),
    { behavior: "allow" },
  );
});

test("every disallowed request for a read-only agent is denied with a helpful hint", () => {
  const ro = { readOnly: true } as const;

  // Shell syntax with $, {}, () gives a specific hint.
  const psVars = readOnlyPermissionDecision(agyRequest("Get-ChildItem | Where-Object { $_.Name -eq 'a' }"), ro);
  assert.equal(psVars?.behavior, "deny");
  assert.equal(psVars?.selectedActionId, "deny");
  assert.match(psVars?.message ?? "", /Read-only: no \$, \{\} or \(\).*rg -n.*Select-String/);

  // Shell && / redirects / # comments give a specific hint.
  const chained = readOnlyPermissionDecision(agyRequest("git status && git diff"), ro);
  assert.equal(chained?.behavior, "deny");
  assert.match(chained?.message ?? "", /Read-only: no &&/);

  // Disallowed git subcommand gives git-specific hint.
  const gitPush = readOnlyPermissionDecision(agyRequest("git push origin feat/x"), ro);
  assert.equal(gitPush?.behavior, "deny");
  assert.match(gitPush?.message ?? "", /Read-only:.*git status.*diff.*log/);

  // Non-reader command gives command hint.
  const rmCmd = readOnlyPermissionDecision(agyRequest("Remove-Item dist"), ro);
  assert.equal(rmCmd?.behavior, "deny");
  assert.match(rmCmd?.message ?? "", /Read-only:.*Remove-Item/);

  // Pipe into file reader gives pipe hint.
  const pipeReader = readOnlyPermissionDecision(agyRequest("Get-ChildItem | Get-Content"), ro);
  assert.equal(pipeReader?.behavior, "deny");
  assert.match(pipeReader?.message ?? "", /first in a pipe/i);

  // Absolute/parent path in shell gives path hint.
  const absPath = readOnlyPermissionDecision(agyRequest("Get-Content C:/secret.txt"), ro);
  assert.equal(absPath?.behavior, "deny");
  assert.match(absPath?.message ?? "", /relative paths/i);

  // Write/edit, sub-agent, fetch, and unknown tools are denied with hints.
  const editDeny = readOnlyPermissionDecision(
    { provider: "claude", kind: "tool", name: "Edit", detail: { type: "edit", filePath: "a.ts" } },
    ro,
  );
  assert.equal(editDeny?.behavior, "deny");
  assert.match(editDeny?.message ?? "", /Read-only:.*edit|write/i);

  const writeDeny = readOnlyPermissionDecision(
    { provider: "antigravity", kind: "tool", name: "write_file", input: { command: "ls" } },
    ro,
  );
  assert.equal(writeDeny?.behavior, "deny");
  assert.match(writeDeny?.message ?? "", /Read-only:.*edit|write/i);

  const subAgentDeny = readOnlyPermissionDecision(
    { provider: "claude", kind: "tool", name: "Agent", detail: { type: "sub_agent", log: "" } },
    ro,
  );
  assert.equal(subAgentDeny?.behavior, "deny");
  assert.match(subAgentDeny?.message ?? "", /Read-only:.*other agents/i);

  const fetchDeny = readOnlyPermissionDecision(
    { provider: "claude", kind: "tool", name: "WebFetch", detail: { type: "fetch", url: "https://example.com" } },
    ro,
  );
  assert.equal(fetchDeny?.behavior, "deny");
  assert.match(fetchDeny?.message ?? "", /Read-only:.*fetch/i);

  // Non-tool requests (plan, question, mode, other) are denied with hints and never wait for a human.
  for (const kind of ["plan", "question", "mode", "other"] as const) {
    const res = readOnlyPermissionDecision({ ...agyRequest("git status"), kind }, ro);
    assert.equal(res?.behavior, "deny", kind);
    assert.equal(res?.selectedActionId, "deny", kind);
    assert.match(res?.message ?? "", /^Read-only: /, kind);
  }

  // Only "always allow" action without one-time allow is denied instead of picking always or waiting.
  const alwaysOnly = readOnlyPermissionDecision(
    { ...agyRequest("ls"), actions: [{ id: "always", behavior: "allow" }] },
    ro,
  );
  assert.equal(alwaysOnly?.behavior, "deny");
  assert.match(alwaysOnly?.message ?? "", /^Read-only: /);
});
