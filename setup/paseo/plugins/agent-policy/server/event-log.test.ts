import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createEventLog, redactText } from "./event-log.ts";
import { makeTempPaseoHome } from "./test-harness.ts";

test("redacts API keys", () => {
  const input = "using sk-ant-api03-1234567890abcdef and AIzaSyDummyKey1234567890abcd"; // secret-scan:allow
  const result = redactText(input);
  assert.doesNotMatch(result, /sk-ant-api03-1234567890abcdef/); // secret-scan:allow
  assert.doesNotMatch(result, /AIzaSyDummyKey1234567890abcd/);
  assert.match(result, /\[REDACTED\]/);
});

test("redacts Bearer tokens", () => {
  const input = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig";
  const result = redactText(input);
  assert.doesNotMatch(result, /eyJhbGciOiJIUzI1NiJ9/);
  assert.equal(result, "Authorization: Bearer [REDACTED]");
});

test("redacts ghp_ tokens", () => {
  const input = "https://ghp_1234567890abcdefABCDEF@github.com/org/repo";
  const result = redactText(input);
  assert.doesNotMatch(result, /ghp_1234567890abcdefABCDEF/);
  assert.equal(result, "https://[REDACTED]@github.com/org/repo");
});

test("redacts *_TOKEN variable values", () => {
  const input = 'GITHUB_TOKEN="secret-tok-123" NTFY_TOKEN=ntfy_abc123';
  const result = redactText(input);
  assert.doesNotMatch(result, /secret-tok-123/);
  assert.doesNotMatch(result, /ntfy_abc123/);
  assert.match(result, /GITHUB_TOKEN=/);
  assert.match(result, /NTFY_TOKEN=/);
});

test("redacts *_KEY variable values", () => {
  const input = "OPENAI_API_KEY='sk-test-xyz' OPENCODE_KEY=opk_999";
  const result = redactText(input);
  assert.doesNotMatch(result, /sk-test-xyz/);
  assert.doesNotMatch(result, /opk_999/);
  assert.match(result, /OPENAI_API_KEY=/);
  assert.match(result, /OPENCODE_KEY=/);
});

test("redacts *_SECRET variable values", () => {
  const input = "CLIENT_SECRET=my-super-secret-value";
  const result = redactText(input);
  assert.doesNotMatch(result, /my-super-secret-value/);
  assert.equal(result, "CLIENT_SECRET=[REDACTED]");
});

test("redacts JSON-style secret keys", () => {
  const result = redactText('{"GITHUB_TOKEN": "json-secret-value", "apiKey": "k-123", "db_password": "pw"}');
  assert.doesNotMatch(result, /json-secret-value/);
  assert.doesNotMatch(result, /k-123/);
  assert.doesNotMatch(result, /"pw"/);
  assert.match(result, /"GITHUB_TOKEN": \[REDACTED\]/);
  assert.match(result, /"apiKey": \[REDACTED\]/);
  assert.match(result, /"db_password": \[REDACTED\]/);
});

test("redacts JSON-style secret keys with suffixes after the secret word", () => {
  const result = redactText(
    '{"token_value": "tv-1", "secret_value": "sv-2", "passwordHash": "ph-3", "apiKeyId": "ak-4"}',
  );
  assert.doesNotMatch(result, /tv-1/);
  assert.doesNotMatch(result, /sv-2/);
  assert.doesNotMatch(result, /ph-3/);
  assert.doesNotMatch(result, /ak-4/);
  assert.match(result, /"token_value": \[REDACTED\]/);
  assert.match(result, /"secret_value": \[REDACTED\]/);
  assert.match(result, /"passwordHash": \[REDACTED\]/);
  assert.match(result, /"apiKeyId": \[REDACTED\]/);
});

test("does not redact non-secret JSON keys like path, pattern, or maxTokens", () => {
  const input = '{"path": "/src/app.ts", "patch": "diff", "pattern": "*.ts", "keyword": "fn", "maxTokens": 4096}';
  assert.equal(redactText(input), input);
});

test("redactText handles 100000-character adversarial input in linear time", () => {
  const adversarial = `"${"a".repeat(100_000)}`;
  const repeatedKey = `"${"TOKEN_".repeat(20_000)}`;
  const start = performance.now();
  assert.equal(redactText(adversarial), adversarial);
  assert.equal(redactText(repeatedKey), repeatedKey);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 200, `expected <200ms, got ${elapsedMs}ms`);
});

test("redacts camelCase secret names", () => {
  const input = "apiKey=abc123 accessToken: tok456 clientSecret='s3cr3t'";
  const result = redactText(input);
  assert.doesNotMatch(result, /abc123/);
  assert.doesNotMatch(result, /tok456/);
  assert.doesNotMatch(result, /s3cr3t/);
});

test("redacts PASSWORD and PASSWD names", () => {
  const result = redactText("PASSWORD=hunter2 PASSWD: pass123 MY_PASSWORD=other");
  assert.doesNotMatch(result, /hunter2/);
  assert.doesNotMatch(result, /pass123/);
  assert.doesNotMatch(result, /other/);
});

test("redacts _PAT names", () => {
  const result = redactText("GITHUB_PAT=pat_123456");
  assert.doesNotMatch(result, /pat_123456/);
  assert.match(result, /GITHUB_PAT=\[REDACTED\]/);
});

test("redacts CLI token and password flags", () => {
  const result = redactText("curl --token cli-token-value --password cli-pass-value https://example.com");
  assert.doesNotMatch(result, /cli-token-value/);
  assert.doesNotMatch(result, /cli-pass-value/);
});

test("redacts URL credentials", () => {
  const result = redactText("https://user:s3cr3t-pass@example.com/owner/repo");
  assert.doesNotMatch(result, /s3cr3t-pass/);
  assert.match(result, /https:\/\/user:\[REDACTED\]@example\.com/);
});

test("writes JSONL with timestamp, host, type, agentId, and routing labels", async (t) => {
  const dir = path.join(makeTempPaseoHome(t), "plugin-settings", "agent-policy");
  const nowMs = Date.parse("2026-12-09T10:15:30.000Z");
  const log = createEventLog({ dir, host: "vps-01", now: () => nowMs });

  log.write({
    type: "permission",
    agentId: "agent-42",
    labels: { "routing.ticket": "81", "routing.label": "route:complex" },
    rule: "read-only",
    result: "allow",
  });
  await log.flush();

  const filePath = path.join(dir, "events-2026-12.jsonl");
  const lines = fs.readFileSync(filePath, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(parsed.timestamp, "2026-12-09T10:15:30.000Z");
  assert.equal(parsed.host, "vps-01");
  assert.equal(parsed.type, "permission");
  assert.equal(parsed.agentId, "agent-42");
  assert.deepEqual(parsed.labels, { "routing.ticket": "81", "routing.label": "route:complex" });
  assert.equal(parsed.rule, "read-only");
  assert.equal(parsed.result, "allow");
});

test("creates directory with 0o700 and log file with 0o600 permissions", async (t) => {
  if (process.platform === "win32") return;
  const dir = path.join(makeTempPaseoHome(t), "plugin-settings", "agent-policy");
  const log = createEventLog({
    dir,
    host: "vps-01",
    now: () => Date.parse("2026-12-09T10:15:30.000Z"),
  });

  log.write({ type: "usage", provider: "claude", fiveHourPct: 20 });
  await log.flush();

  const dirMode = fs.statSync(dir).mode & 0o777;
  const fileMode = fs.statSync(path.join(dir, "events-2026-12.jsonl")).mode & 0o777;
  assert.equal(dirMode, 0o700);
  assert.equal(fileMode, 0o600);
});

test("file name contains year and month and starts a new file on a new month", async (t) => {
  const dir = path.join(makeTempPaseoHome(t), "plugin-settings", "agent-policy");
  let nowMs = Date.parse("2026-12-31T23:59:00.000Z");
  const log = createEventLog({ dir, host: "host-a", now: () => nowMs });

  log.write({ type: "usage", provider: "claude", fiveHourPct: 20 });
  nowMs = Date.parse("2027-01-01T00:01:00.000Z");
  log.write({ type: "usage", provider: "claude", fiveHourPct: 25 });
  await log.flush();

  const decFile = path.join(dir, "events-2026-12.jsonl");
  const janFile = path.join(dir, "events-2027-01.jsonl");
  assert.equal(fs.existsSync(decFile), true);
  assert.equal(fs.existsSync(janFile), true);
  assert.equal(fs.readFileSync(decFile, "utf8").trim().split("\n").length, 1);
  assert.equal(fs.readFileSync(janFile, "utf8").trim().split("\n").length, 1);
});

test("deletes event log files older than 3 months and keeps newer and unrelated files", async (t) => {
  const dir = path.join(makeTempPaseoHome(t), "plugin-settings", "agent-policy");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "events-2026-07.jsonl"), "{}\n");
  fs.writeFileSync(path.join(dir, "events-2026-08.jsonl"), "{}\n");
  fs.writeFileSync(path.join(dir, "events-2026-09.jsonl"), "{}\n");
  fs.writeFileSync(path.join(dir, "events-2026-10.jsonl"), "{}\n");
  fs.writeFileSync(path.join(dir, "events-2026-11.jsonl"), "{}\n");
  fs.writeFileSync(path.join(dir, "cap-state.json"), "{}");

  const log = createEventLog({
    dir,
    host: "host-a",
    now: () => Date.parse("2026-12-09T12:00:00.000Z"),
  });
  log.write({ type: "notification", title: "test" });
  await log.flush();

  assert.equal(fs.existsSync(path.join(dir, "events-2026-07.jsonl")), false);
  assert.equal(fs.existsSync(path.join(dir, "events-2026-08.jsonl")), false);
  assert.equal(fs.existsSync(path.join(dir, "events-2026-09.jsonl")), true);
  assert.equal(fs.existsSync(path.join(dir, "events-2026-10.jsonl")), true);
  assert.equal(fs.existsSync(path.join(dir, "events-2026-11.jsonl")), true);
  assert.equal(fs.existsSync(path.join(dir, "events-2026-12.jsonl")), true);
  assert.equal(fs.existsSync(path.join(dir, "cap-state.json")), true);
});

test("write failure does not throw and reports via warning path", async (t) => {
  const base = makeTempPaseoHome(t);
  const blockerFile = path.join(base, "not-a-directory");
  fs.writeFileSync(blockerFile, "file");
  const warnings: string[] = [];
  const log = createEventLog({
    dir: blockerFile,
    host: "host-a",
    now: () => Date.parse("2026-12-09T12:00:00.000Z"),
    warn: (message, detail) => warnings.push(detail ? `${message} ${detail}` : message),
  });

  assert.doesNotThrow(() => {
    log.write({ type: "usage", provider: "gemini" });
  });
  await log.flush();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /failed to write event log/);
});

test("redacts bare TOKEN=, APIKEY=, and SECRET= values", () => {
  const result = redactText("TOKEN=tok-bare APIKEY=key-bare SECRET=sec-bare");
  assert.doesNotMatch(result, /tok-bare/);
  assert.doesNotMatch(result, /key-bare/);
  assert.doesNotMatch(result, /sec-bare/);
  assert.equal(result, "TOKEN=[REDACTED] APIKEY=[REDACTED] SECRET=[REDACTED]");
});

test("redacts --auth-token, --client-secret, and generic --*-(token|secret|password|passwd|key) flags", () => {
  const result = redactText(
    "cmd --auth-token tok123 --client-secret sec456 --signing-key=key789 --db-passwd pw000",
  );
  assert.doesNotMatch(result, /tok123|sec456|key789|pw000/);
  assert.equal(
    result,
    "cmd --auth-token [REDACTED] --client-secret [REDACTED] --signing-key=[REDACTED] --db-passwd [REDACTED]",
  );
});

test("redacts curl -u and --user credentials", () => {
  const password = "fixture".repeat(2);
  const result = redactText(`curl -u alice:${password} --user=bob:${password} https://example.com`);
  assert.equal(result, "curl -u alice:[REDACTED] --user=bob:[REDACTED] https://example.com");
});

test("redacts Authorization: Basic and Basic base64 credentials without false positives", () => {
  const result = redactText("Authorization: Basic dXNlcjpwYXNz and Basic YWxpY2U6c2VjcmV0");
  assert.doesNotMatch(result, /dXNlcjpwYXNz|YWxpY2U6c2VjcmV0/);
  assert.equal(result, "Authorization: Basic [REDACTED] and Basic [REDACTED]");
  assert.equal(redactText("Basic configuration guide"), "Basic configuration guide");
});

test("redacts OpenBao hvs./hvb./hvr. tokens", () => {
  const fixtures = ["s", "b", "r"].map((kind) => `hv${kind}.${"fixture".repeat(4)}`);
  const result = redactText(fixtures.join(" "));
  assert.equal(result, "[REDACTED] [REDACTED] [REDACTED]");
});

test("redacts Discord bot token shape", () => {
  const syntheticUser = Buffer.from("0".repeat(18)).toString("base64url");
  const fakeDiscord = [syntheticUser, "x".repeat(6), "fixture".repeat(4)].join(".");
  const result = redactText(`DISCORD_BOT_TOKEN_PLAIN ${fakeDiscord}`);
  assert.equal(result, "DISCORD_BOT_TOKEN_PLAIN [REDACTED]");
});

test("caps logged string values at 4000 characters with truncation suffix", async (t) => {
  const dir = path.join(makeTempPaseoHome(t), "plugin-settings", "agent-policy");
  const log = createEventLog({ dir, host: "host-a", now: () => Date.parse("2026-12-09T12:00:00.000Z") });

  const huge = "x".repeat(6000);
  log.write({ type: "permission", command: huge });
  await log.flush();

  const filePath = path.join(dir, "events-2026-12.jsonl");
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").trim()) as { command: string };
  assert.ok(parsed.command.length <= 4000, `expected <=4000, got ${parsed.command.length}`);
  assert.ok(parsed.command.endsWith("…[truncated]"));
});
