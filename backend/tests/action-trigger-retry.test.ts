import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import assert from "node:assert";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

/**
 * Behavioural tests for the retry policy of the "Preflight checks" and
 * "Trigger deploy" steps of the GitHub Action (action/action.yml, step ids
 * preflight and deploy). In the style of action-poll.test.ts: each step's
 * `run:` script is extracted from the YAML and run under bash against a stub
 * `curl` (a scripted sequence of answers) and a stub `sleep` (records its
 * argument, does not sleep).
 *
 * Preflight only reads, so curl exits 6, 7, 18, 28, 52 and 56, 408, 429 and
 * 5xx are retried (4 attempts, backoff base, 2 x base, 3 x base); any other
 * curl failure (35, 60) and any other non-2xx code is fatal at once.
 * `POST /api/v1/deploy` is not idempotent: only a connection that could not
 * be made (curl exit 6 or 7), 429 and 503 are retried; every other 5xx, a
 * client timeout or a reset (any other curl failure) fail after one call with
 * a "may have started" message, and any other non-2xx code fails after one
 * call with the body printed. Every case
 * asserts the call count: one successful POST per run, never a second one
 * after an answer that may already have created a deploy.
 *
 * Each scripted line is `<http code> <body>`, `exit<N>` (curl exits N and,
 * like curl, still prints the `-w` format with code 000) or
 * `exit<N> <http code> <body>` (curl fails after a reply, e.g. a truncated
 * body: the body and that code are printed, then curl exits N). The last line
 * repeats when the sequence runs out, so a regressed attempt bound loops
 * until spawnSync's hard timeout kills the script, which fails the one case
 * instead of hanging vitest. DEPLOY_PANEL_ACTION_TEST_POLL_BASE is the steps'
 * test-harness knob for the backoff base; the stub `sleep` makes any base
 * instant, so a non-zero base pins the backoff sequence.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

interface ActionStep {
  id?: string;
  run?: string;
}
interface ActionFile {
  runs: { steps: ActionStep[] };
}

const actionDoc = yaml.load(readFileSync(path.join(repoRoot, "action", "action.yml"), "utf8")) as ActionFile;
const scriptOf = (id: string): string => actionDoc.runs.steps.find((s) => s.id === id)?.run ?? "";
const preflightScript = scriptOf("preflight");
const deployScript = scriptOf("deploy");

const hasJq = spawnSync("jq", ["--version"], { encoding: "utf8" }).status === 0;

const API_KEY = "dp_TOPSECRET_key_0123456789";

const STUB_CURL = `#!/usr/bin/env bash
{ printf '%s\\n' "$@"; echo "--end--"; } >> "$STUB_ARGV"
prior=$(wc -l < "$STUB_CALLS" 2>/dev/null || echo 0)
prior=$(printf '%s' "$prior" | tr -d ' ')
idx=$((prior + 1))
echo x >> "$STUB_CALLS"
line=$(sed -n "\${idx}p" "$STUB_SEQ")
if [ -z "$line" ]; then line=$(tail -n 1 "$STUB_SEQ"); fi
fmt=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-w" ]; then fmt="$2"; shift 2; else shift; fi
done
case "$line" in
  exit*)
    first=$(echo "$line" | cut -d ' ' -f 1)
    rc="\${first#exit}"
    rest=$(echo "$line" | cut -s -d ' ' -f 2-)
    code=000
    body=""
    if [ -n "$rest" ]; then
      code=$(echo "$rest" | cut -d ' ' -f 1)
      body=$(echo "$rest" | cut -s -d ' ' -f 2-)
    fi
    printf '%b' "$body"
    if [ -n "$fmt" ]; then printf '%b' "\${fmt//%\\{http_code\\}/$code}"; fi
    exit "$rc"
    ;;
esac
code=$(echo "$line" | cut -d ' ' -f 1)
body=$(echo "$line" | cut -s -d ' ' -f 2-)
printf '%b' "$body"
if [ -n "$fmt" ]; then
  printf '%b' "\${fmt//%\\{http_code\\}/$code}"
fi
`;

const STUB_SLEEP = `#!/usr/bin/env bash
echo "$1" >> "$STUB_SLEEP_LOG"
exit 0
`;

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: number;
  sleeps: string[];
  argv: string[];
  output: Record<string, string>;
  /** Raw lines of the GITHUB_OUTPUT file: an injected extra line shows up here. */
  outputLines: string[];
}

function runStep(dir: string, name: string, script: string, seq: string[], opts: { base?: string; force?: string } = {}): RunResult {
  const seqFile = path.join(dir, "seq.txt");
  const calls = path.join(dir, "calls.txt");
  const sleeps = path.join(dir, "sleeps.txt");
  const argvFile = path.join(dir, "argv.txt");
  const ghOut = path.join(dir, "gh_output.txt");
  const scriptFile = path.join(dir, `${name}.sh`);
  const stubDir = path.join(dir, "stub");

  writeFileSync(seqFile, seq.map((l) => `${l}\n`).join(""));
  writeFileSync(calls, "");
  writeFileSync(sleeps, "");
  writeFileSync(argvFile, "");
  writeFileSync(ghOut, "");
  writeFileSync(scriptFile, script);
  mkdirSync(stubDir, { recursive: true });
  const curlStub = path.join(stubDir, "curl");
  const sleepStub = path.join(stubDir, "sleep");
  writeFileSync(curlStub, STUB_CURL);
  writeFileSync(sleepStub, STUB_SLEEP);
  chmodSync(curlStub, 0o755);
  chmodSync(sleepStub, 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${stubDir}:${process.env.PATH}`,
    // A UTF-8 locale: the steps must cope with it, as on a runner.
    LC_ALL: "en_US.UTF-8",
    PANEL_URL: "http://127.0.0.1:1",
    API_KEY,
    SERVER: "srv",
    APP: "my-app",
    FORCE: opts.force ?? "false",
    DEPLOY_PANEL_ACTION_TEST_POLL_BASE: opts.base ?? "5",
    STUB_SEQ: seqFile,
    STUB_CALLS: calls,
    STUB_ARGV: argvFile,
    STUB_SLEEP_LOG: sleeps,
    GITHUB_OUTPUT: ghOut,
  };

  // Both steps declare `shell: bash`, which Actions runs as
  // `bash --noprofile --norc -eo pipefail`. The hard timeout turns a
  // regressed attempt bound into a failed case, not a hung test run.
  const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", scriptFile], { env, encoding: "utf8", timeout: 8000, killSignal: "SIGKILL" });
  assert.ok(proc.error === undefined, `spawnSync failed: ${String(proc.error)}`);
  assert.ok(proc.signal === null, `${name} step was killed by ${String(proc.signal)} after the 8 s harness timeout (unbounded retry?)`);

  const output: Record<string, string> = {};
  for (const line of readFileSync(ghOut, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) output[line.slice(0, i)] = line.slice(i + 1);
  }
  const lines = (f: string): string[] => readFileSync(f, "utf8").split("\n").filter((l) => l.length > 0);
  const result: RunResult = {
    status: proc.status,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
    calls: lines(calls).length,
    sleeps: lines(sleeps),
    argv: lines(argvFile),
    output,
    outputLines: readFileSync(ghOut, "utf8").split("\n").filter((l) => l.length > 0),
  };
  // Neither step may echo the API key.
  expect(result.stdout).not.toContain(API_KEY);
  expect(result.stderr).not.toContain(API_KEY);
  return result;
}

// The runner splits output on any line break, drops leading blanks and still
// runs the older `##[command]` form anywhere in a line. Returns every line
// that would act as a workflow command under those rules.
const commandLinesOf = (out: string): string[] =>
  out.split(/\r\n|\r|\n/).filter((l) => l.trimStart().startsWith("::") || l.includes("##["));
// The stub prints the answer through printf %b, so a backslash of the JSON
// text is doubled to reach jq as written.
const jsonBody = (v: unknown): string => JSON.stringify(v).replace(/\\/g, "\\\\");

const PREFLIGHT_OK = '200 {"passed": true, "checks": [{"name": "disk", "passed": true, "message": "ok"}]}';
// The deploy id is a UUID (the panel's id format); the step refuses any other shape.
const DEPLOY_ID = "0b6f1c2e-3d4a-4e5f-8a9b-0c1d2e3f4a5b";
const DEPLOY_OK = `202 {"deploy": {"id": "${DEPLOY_ID}"}}`;

describe.skipIf(!hasJq)("action preflight step (retry policy)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "action-preflight-retry-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("000, 429, 503 then 200 succeeds with the backoff 5, 10, 15 recorded", () => {
    const r = runStep(dir, "preflight", preflightScript, ["exit7", "429 slow down", "503 busy", PREFLIGHT_OK]);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(4);
    expect(r.sleeps).toEqual(["5", "10", "15"]);
    expect(r.stdout).toContain("disk: ok");
  });

  it("the call is a POST to /api/v1/preflight with --max-time 20 and the bearer header", () => {
    const r = runStep(dir, "preflight", preflightScript, [PREFLIGHT_OK]);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(1);
    expect(r.argv).toContain("http://127.0.0.1:1/api/v1/preflight");
    expect(r.argv).toContain("--max-time");
    expect(r.argv[r.argv.indexOf("--max-time") + 1]).toBe("20");
    expect(r.argv).toContain(`Authorization: Bearer ${API_KEY}`);
  });

  it("a 401 is fatal after one call, no sleep, and the body is printed", () => {
    const r = runStep(dir, "preflight", preflightScript, ['401 {"error":"invalid api key"}', PREFLIGHT_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).toContain("HTTP 401");
    expect(r.stdout).toContain("invalid api key");
  });

  it.each(["400", "403", "404", "422"])("a %s is fatal after one call", (code) => {
    const r = runStep(dir, "preflight", preflightScript, [`${code} {"error":"refused"}`, PREFLIGHT_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).toContain(`HTTP ${code}`);
    expect(r.stdout).toContain("refused");
  });

  it.each(["408", "429", "500", "502", "503", "504", "520", "524"])("a %s is retried once and then 200 succeeds", (code) => {
    const r = runStep(dir, "preflight", preflightScript, [`${code} nope`, PREFLIGHT_OK]);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(2);
    expect(r.sleeps).toEqual(["5"]);
  });

  it.each([
    ["a connect failure", "exit7"],
    ["a client timeout", "exit28"],
  ])("%s is retried (preflight only reads)", (_label, line) => {
    const r = runStep(dir, "preflight", preflightScript, [line, PREFLIGHT_OK]);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(2);
  });

  it.each([
    ["exit18 200 {\"passed\": tr", "a truncated 200 (curl exit 18)"],
    ["exit56 200 {\"passed\": tr", "a reset after a 200 (curl exit 56)"],
    ["exit52", "an empty reply (curl exit 52)"],
    ["exit6", "a resolve failure (curl exit 6)"],
  ])("%s then 200 is retried (the partial body is never used)", (line) => {
    const r = runStep(dir, "preflight", preflightScript, [line, PREFLIGHT_OK]);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(2);
    expect(r.sleeps).toEqual(["5"]);
    expect(r.stdout).toContain("disk: ok");
  });

  it.each([
    ["exit35", "35"],
    ["exit60", "60"],
    ["exit3 200 ok", "3"],
  ])("%s (not a transient curl failure) fails after one attempt naming the curl exit", (line, rc) => {
    const r = runStep(dir, "preflight", preflightScript, [line, PREFLIGHT_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).toContain(`curl exit ${rc}`);
    expect(r.stdout).not.toContain("after 4 attempts");
  });

  it("the backoff base falls back to 10 for a non-number: 10, 20, 30", () => {
    const r = runStep(dir, "preflight", preflightScript, ["503 a", "503 b", "503 c", PREFLIGHT_OK], { base: "abc" });
    expect(r.status).toBe(0);
    expect(r.sleeps).toEqual(["10", "20", "30"]);
  });

  it("four transient failures in a row fail with the last code named, 4 calls, 3 sleeps", () => {
    const r = runStep(dir, "preflight", preflightScript, ["503 a", "429 b", "502 c", '503 {"error":"still busy"}']);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(4);
    expect(r.sleeps).toEqual(["5", "10", "15"]);
    expect(r.stdout).toContain("after 4 attempts");
    expect(r.stdout).toContain("HTTP 503");
    expect(r.stdout).toContain("still busy");
  });

  it("four connect failures in a row fail and name the curl exit", () => {
    const r = runStep(dir, "preflight", preflightScript, ["exit7"]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(4);
    expect(r.stdout).toContain("HTTP 000");
    expect(r.stdout).toContain("curl exit 7");
  });

  it("a failed check with a 200 still stops the run without force and passes with force", () => {
    const failed = '200 {"passed": false, "checks": [{"name": "disk", "passed": false, "message": "full"}]}';
    const stop = runStep(dir, "preflight", preflightScript, [failed], { force: "false" });
    expect(stop.status).toBe(1);
    expect(stop.calls).toBe(1);
    expect(stop.stdout).toContain("Preflight checks failed");
    const forced = runStep(dir, "preflight", preflightScript, [failed], { force: "true" });
    expect(forced.status).toBe(0);
    expect(forced.calls).toBe(1);
  });

  it.each([
    { name: "carriage returns", body: "bad\\r::warning::INJECTED\\r\\n::add-mask::x\\r::stop-commands::y" },
    { name: "a mid-line ##[ opener", body: "bad ##[error]INJECTED more" },
    { name: "a ##[ opener split by a control character", body: "bad #\\x01#[add-mask]INJECTED" },
    { name: "a tripled ##[ opener", body: "bad ###[error]INJECTED" },
    { name: "an indented command line", body: "bad\\n   ::error::INJECTED" },
    { name: "an escape sequence", body: "bad \\x1b[31mred\\x1b[0m INJECTED", shown: "| bad  [31mred [0m INJECTED" },
    { name: "a valid multi-byte character", body: "bad \\xc3\\xa4 INJECTED", shown: "| bad \u00e4 INJECTED" },
    { name: "invalid UTF-8 before a ##[ opener", body: "bad \\xff##[error]INJECTED" },
  ] as Array<{ name: string; body: string; shown?: string }>)("a body with $name cannot start a workflow command", ({ body, shown }) => {
    const r = runStep(dir, "preflight", preflightScript, [`422 ${body}`]);
    expect(r.status).toBe(1);
    expect(commandLinesOf(r.stdout)).toEqual(["::group::Preflight checks", "::error::Preflight request failed with HTTP 422", "::endgroup::"]);
    expect(r.stdout).toContain("INJECTED");
    // The printed body holds no control character but the line feed.
    expect(r.stdout).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
    if (shown) expect(r.stdout).toContain(shown);
  });

  // A 2xx preflight reply is panel text too: a check name or message with a
  // line break must not start a workflow command, and an unreadable body is
  // replaced by a fixed line instead of being echoed.
  it.each([
    { field: "name", checks: [{ name: "disk\n::error::INJECTED", passed: true, message: "ok" }] },
    { field: "message", checks: [{ name: "disk", passed: false, message: "full\r\n::add-mask::INJECTED\n::stop-commands::x" }] },
    { field: "message object", checks: [{ name: "disk", passed: true, message: { a: "x\n::error::INJECTED" } }] },
    { field: "long message", checks: [{ name: "disk", passed: true, message: "A".repeat(3000) + "END" }] },
    { field: "long name", checks: [{ name: "A".repeat(200) + "END", passed: true, message: "ok" }] },
    { field: "long message with a command past the name limit", checks: [{ name: "disk", passed: false, message: "A".repeat(500) + "\r\n::error::INJECTED #\u0001#[add-mask]INJECTED ##[error]INJECTED" }] },
    { field: "name with a lone carriage return", checks: [{ name: "disk\r::error::INJECTED", passed: true, message: "ok" }] },
    { field: "message with a lone carriage return", checks: [{ name: "disk", passed: true, message: "full\r::add-mask::INJECTED" }] },
    { field: "name with an indented command after a break", checks: [{ name: "disk\n   ::error::INJECTED", passed: true, message: "ok" }] },
    { field: "name with a mid-line ##[ opener", checks: [{ name: "disk ##[error]INJECTED", passed: true, message: "ok" }] },
    { field: "message with a ##[ opener", checks: [{ name: "disk", passed: true, message: "full ###[add-mask]INJECTED" }] },
    { field: "message with a ##[ opener split by a control character", checks: [{ name: "disk", passed: true, message: "full #\u0001#[add-mask]INJECTED" }] },
  ])("a check $field cannot start a workflow command", ({ checks }) => {
    const r = runStep(dir, "preflight", preflightScript, [`200 ${jsonBody({ passed: true, checks })}`]);
    expect(r.status).toBe(0);
    expect(commandLinesOf(r.stdout)).toEqual(["::group::Preflight checks", "::endgroup::"]);
    expect(r.stdout).not.toContain("END");
  });

  // The remedy sits at the end of a failed check, so a message is printed
  // whole up to 2000 characters; a longer one is cut there.
  it.each([
    { length: 600, printed: 600 },
    { length: 2000, printed: 2000 },
    { length: 2001, printed: 2000 },
  ])("a check message of $length characters prints $printed of them", ({ length, printed }) => {
    const message = "A".repeat(length - 1) + "Z";
    const r = runStep(dir, "preflight", preflightScript, [`200 ${jsonBody({ passed: true, checks: [{ name: "app-secrets", passed: false, message }] })}`]);
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n")).toContain(`❌ app-secrets: ${message.slice(0, printed)}`);
  });

  // A 2xx body that is no JSON object ends the step with a fixed message and
  // a closed log group, also with force: true.
  it.each([
    { name: "text", reply: "200 not json\\n::error::INJECTED", force: "false" },
    { name: "text", reply: "200 not json\\n::error::INJECTED", force: "true" },
    { name: "an empty body", reply: "200", force: "false" },
    { name: "an empty body", reply: "200", force: "true" },
    { name: "null", reply: "200 null", force: "false" },
    { name: "null", reply: "200 null", force: "true" },
    { name: "an array", reply: "200 []", force: "true" },
    { name: "two objects", reply: '200 {"passed": true} {"passed": true}', force: "true" },
  ])("an unreadable 2xx body ($name) ends with an error and a closed group (force=$force)", ({ reply, force }) => {
    const r = runStep(dir, "preflight", preflightScript, [reply], { force });
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.stdout).not.toContain("INJECTED");
    expect(r.stdout.split(/\r\n|\r|\n/).filter((l) => l.startsWith("::"))).toEqual([
      "::group::Preflight checks",
      "::error::The preflight response could not be read.",
      "::endgroup::",
    ]);
  });

  it("an unreadable 2xx body is replaced by a fixed line, never echoed", () => {
    const r = runStep(dir, "preflight", preflightScript, ["200 not json\\n::error::INJECTED"]);
    expect(r.stdout).toContain("preflight response could not be read");
    expect(r.stdout).not.toContain("INJECTED");
  });

  it("response body lines never start a workflow command and a long body is cut", () => {
    const hostile = `401 ::error::injected\\n::add-mask::x\\n${"A".repeat(3000)}END`;
    const r = runStep(dir, "preflight", preflightScript, [hostile]);
    expect(r.status).toBe(1);
    const commandLines = r.stdout.split("\n").filter((l) => l.startsWith("::"));
    expect(commandLines.every((l) => l.startsWith("::error::Preflight request failed") || l === "::endgroup::" || l === "::group::Preflight checks")).toBe(true);
    expect(r.stdout).toContain("| ::error::injected");
    expect(r.stdout).not.toContain("END");
  });
});

describe.skipIf(!hasJq)("action trigger step (retry policy for a non-idempotent POST)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "action-trigger-retry-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("000 (connect failure), 429, 503 are retried and then a 202 yields deploy_id", () => {
    const r = runStep(dir, "deploy", deployScript, ["exit7", "429 slow down", "503 busy", DEPLOY_OK, DEPLOY_OK]);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(4);
    expect(r.sleeps).toEqual(["5", "10", "15"]);
    expect(r.output.deploy_id).toBe(DEPLOY_ID);
  });

  it("a resolve failure (curl exit 6) is retried like a connect failure", () => {
    const r = runStep(dir, "deploy", deployScript, ["exit6", DEPLOY_OK]);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(2);
    expect(r.output.deploy_id).toBe(DEPLOY_ID);
  });

  it("an immediate 202 is one call and no sleep", () => {
    const r = runStep(dir, "deploy", deployScript, [DEPLOY_OK]);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.output.deploy_id).toBe(DEPLOY_ID);
  });

  it("the call is a POST to /api/v1/deploy with --max-time 20 and the bearer header", () => {
    const r = runStep(dir, "deploy", deployScript, [DEPLOY_OK]);
    expect(r.argv).toContain("http://127.0.0.1:1/api/v1/deploy");
    expect(r.argv).toContain("POST");
    expect(r.argv[r.argv.indexOf("--max-time") + 1]).toBe("20");
    expect(r.argv).toContain(`Authorization: Bearer ${API_KEY}`);
  });

  it.each(["500", "501", "502", "504", "505", "520", "524"])("a %s fails after one call and says the deploy may have started", (code) => {
    const r = runStep(dir, "deploy", deployScript, [`${code} {"error":"gateway"}`, DEPLOY_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).toContain("may have started");
    expect(r.stdout).toContain(`HTTP ${code}`);
    expect(r.output.deploy_id).toBeUndefined();
  });

  it.each([
    ["a client timeout (curl exit 28)", "exit28"],
    ["an empty reply (curl exit 52)", "exit52"],
    ["a connection reset (curl exit 56)", "exit56"],
  ])("%s fails after one call and says the deploy may have started", (_label, line) => {
    const r = runStep(dir, "deploy", deployScript, [line, DEPLOY_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).toContain("may have started");
    expect(r.output.deploy_id).toBeUndefined();
  });

  it.each(["400", "401", "403", "404", "409", "422"])("a %s fails after one call with the body printed", (code) => {
    const r = runStep(dir, "deploy", deployScript, [`${code} {"error":"refused by panel"}`, DEPLOY_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).toContain(`HTTP ${code}`);
    expect(r.stdout).toContain("refused by panel");
    expect(r.stdout).not.toContain("may have started");
    expect(r.output.deploy_id).toBeUndefined();
  });

  it("a curl failure after a 202 (exit 56) fails after exactly one POST and says the deploy may have started", () => {
    const r = runStep(dir, "deploy", deployScript, [`exit56 202 {"deploy": {"id": "${DEPLOY_ID}"}}`, DEPLOY_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).toContain("may have started");
    expect(r.output.deploy_id).toBeUndefined();
  });

  it("four retryable failures in a row fail, 4 calls, and name the last code", () => {
    const r = runStep(dir, "deploy", deployScript, ["503 a", "429 b", "exit7", '503 {"error":"auth busy"}', DEPLOY_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(4);
    expect(r.sleeps).toEqual(["5", "10", "15"]);
    expect(r.stdout).toContain("after 4 attempts");
    expect(r.stdout).toContain("HTTP 503");
    expect(r.stdout).toContain("auth busy");
    expect(r.stdout).not.toContain("may have started");
    expect(r.output.deploy_id).toBeUndefined();
  });

  it("four connect failures in a row fail and name the curl exit", () => {
    const r = runStep(dir, "deploy", deployScript, ["exit7"]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(4);
    expect(r.stdout).toContain("curl exit 7");
  });

  it("a retry that is followed by a 504 stops there: no third POST", () => {
    const r = runStep(dir, "deploy", deployScript, ["503 busy", "504 timeout", DEPLOY_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(2);
    expect(r.stdout).toContain("may have started");
  });

  it("a retry that is followed by a 401 stops there with the body printed", () => {
    const r = runStep(dir, "deploy", deployScript, ["exit7", '401 {"error":"bad key"}', DEPLOY_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(2);
    expect(r.stdout).toContain("bad key");
  });

  it("the backoff base falls back to 10 for a non-number: 10, 20, 30", () => {
    const r = runStep(dir, "deploy", deployScript, ["503 a", "503 b", "503 c", DEPLOY_OK], { base: "abc" });
    expect(r.status).toBe(0);
    expect(r.sleeps).toEqual(["10", "20", "30"]);
  });

  it.each([
    { name: "carriage returns", body: "bad\\r::warning::INJECTED\\r\\n::add-mask::x\\r::stop-commands::y" },
    { name: "a mid-line ##[ opener", body: "bad ##[error]INJECTED more" },
    { name: "a ##[ opener split by a control character", body: "bad #\\x01#[add-mask]INJECTED" },
    { name: "a tripled ##[ opener", body: "bad ###[error]INJECTED" },
    { name: "an indented command line", body: "bad\\n   ::error::INJECTED" },
    { name: "an escape sequence", body: "bad \\x1b[31mred\\x1b[0m INJECTED", shown: "| bad  [31mred [0m INJECTED" },
    { name: "a valid multi-byte character", body: "bad \\xc3\\xa4 INJECTED", shown: "| bad \u00e4 INJECTED" },
    { name: "invalid UTF-8 before a ##[ opener", body: "bad \\xff##[error]INJECTED" },
  ] as Array<{ name: string; body: string; shown?: string }>)("a body with $name cannot start a workflow command", ({ body, shown }) => {
    const r = runStep(dir, "deploy", deployScript, [`422 ${body}`]);
    expect(r.status).toBe(1);
    expect(commandLinesOf(r.stdout)).toEqual(["::error::Deploy request failed with HTTP 422"]);
    expect(r.stdout).toContain("INJECTED");
    // The printed body holds no control character but the line feed.
    expect(r.stdout).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
    if (shown) expect(r.stdout).toContain(shown);
  });

  // The 2xx answer can carry any id. Only a UUID reaches the output and the
  // log; anything else ends the step with one fixed message that says the
  // deploy may be running, without the value and without a second POST.
  const deployError = "::error::The panel accepted the deploy request but returned no valid deploy id; the deploy may be running. Check the panel before re-running.";
  it.each([
    { name: "an id with a line break and a second output", id: `${DEPLOY_ID}\ndeploy_id=evil` },
    { name: "an id with text and a line break before a valid UUID", id: `evil\ndeploy_id=x\n${DEPLOY_ID}` },
    { name: "an id with a valid UUID before text and a line break", id: `${DEPLOY_ID}\nevil` },
    { name: "an id with a workflow command line", id: "x\n::error::INJECTED" },
    { name: "a path-like id", id: "../../admin" },
    { name: "a non-UUID id", id: "d9" },
    { name: "an id with trailing text", id: `${DEPLOY_ID}-x` },
    { name: "a numeric id", id: 7 },
    { name: "a null id", id: null },
    { name: "an empty id", id: "" },
  ])("$name ends the step with the fixed message and no output", ({ id }) => {
    const r = runStep(dir, "deploy", deployScript, [`202 ${jsonBody({ deploy: { id } })}`, DEPLOY_OK]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.outputLines).toEqual([]);
    expect(r.stdout.split(/\r\n|\r|\n/).filter((l) => l.length > 0)).toEqual([deployError]);
    expect(r.stdout).not.toContain("INJECTED");
  });

  it("a 2xx body that is not JSON ends the step with the same fixed message", () => {
    const r = runStep(dir, "deploy", deployScript, ["202 <html>\\n::error::INJECTED"]);
    expect(r.status).toBe(1);
    expect(r.calls).toBe(1);
    expect(r.outputLines).toEqual([]);
    expect(r.stdout.split(/\r\n|\r|\n/).filter((l) => l.length > 0)).toEqual([deployError]);
  });

  it("an upper-case UUID is accepted and written as the only output line", () => {
    const r = runStep(dir, "deploy", deployScript, [`202 {"deploy": {"id": "${DEPLOY_ID.toUpperCase()}"}}`]);
    expect(r.status).toBe(0);
    expect(r.outputLines).toEqual([`deploy_id=${DEPLOY_ID.toUpperCase()}`]);
  });

  it("response body lines never start a workflow command and a long body is cut", () => {
    const hostile = `422 ::error::injected\\n::add-mask::x\\n${"A".repeat(3000)}END`;
    const r = runStep(dir, "deploy", deployScript, [hostile]);
    expect(r.status).toBe(1);
    const commandLines = r.stdout.split("\n").filter((l) => l.startsWith("::"));
    expect(commandLines).toEqual(["::error::Deploy request failed with HTTP 422"]);
    expect(r.stdout).toContain("| ::error::injected");
    expect(r.stdout).not.toContain("END");
  });
});

if (!hasJq) {
  it("action retry steps SKIPPED: jq is not on PATH, so the steps cannot be exercised", () => {
    // Intentionally empty: the describe blocks above are skipped when jq is
    // absent.
  });
}
