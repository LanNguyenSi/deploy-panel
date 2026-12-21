import { describe, expect, it, vi, beforeEach } from "vitest";

// A stream that closes cleanly without a `done` event: streamDeploy infers the
// outcome from the accumulated steps. The relay's best-effort `build cache
// prune` step must not decide that inference (any status), mirroring
// recoverBrokenDeploy. Rule under test, stated once:
//  - prune step ignored (any status);
//  - at least one non-prune step must exist (a prune-only list is NOT success);
//  - a failed step or a rollback* step vetoes success;
//  - every remaining step must be success or skipped.

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    app: { findUnique: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    deploy: { findUnique: vi.fn(), update: vi.fn().mockResolvedValue({}) },
  },
}));

vi.mock("../src/lib/provision-secrets.js", () => ({
  provisionAndCheckAppSecrets: vi.fn().mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] }),
}));

vi.mock("../src/lib/deploy-recovery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/deploy-recovery.js")>();
  return { ...actual, recoverBrokenDeploy: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../src/lib/post-deploy-gate.js", () => ({
  verifyDeployHealth: vi.fn().mockResolvedValue({ healthy: true }),
}));

import { prisma } from "../src/lib/prisma.js";
import { BUILD_CACHE_PRUNE_STEP_NAME, hasRollbackOrFailedStep, isBuildCachePruneStep } from "../src/lib/deploy-recovery.js";
import { ROLLBACK_HEALTH_STEP_NAME, classifyDeployLogOutcome, classifyDeployOutcome } from "../src/lib/deploy-log.js";
import { streamDeploy } from "../src/lib/stream-deploy.js";

const mAppFindUnique = (prisma.app as any).findUnique as ReturnType<typeof vi.fn>;
const mDeployFindUnique = (prisma.deploy as any).findUnique as ReturnType<typeof vi.fn>;
const mDeployUpdate = (prisma.deploy as any).update as ReturnType<typeof vi.fn>;
const mAppUpdate = (prisma.app as any).update as ReturnType<typeof vi.fn>;

const opts = {
  serverId: "srv-a",
  deployId: "d1",
  appId: "app-1",
  appName: "my-app",
  relayUrl: "http://relay.example",
  relayToken: null,
  body: {},
};

type Step = { name: string; status: string; durationMs: number };
const step = (name: string, status: string): Step => ({ name, status, durationMs: 1 });

function closedWithoutDone(steps: Step[]): Response {
  const encoder = new TextEncoder();
  const text = steps.map((s) => `event: step\ndata: ${JSON.stringify(s)}\n\n`).join("");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return { ok: true, status: 200, body, headers: new Headers({ "content-type": "text/event-stream" }) } as unknown as Response;
}

async function finalStatus(steps: Step[]): Promise<string> {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(closedWithoutDone(steps));
  await streamDeploy(opts);
  fetchSpy.mockRestore();
  return mDeployUpdate.mock.calls[mDeployUpdate.mock.calls.length - 1][0].data.status;
}

describe("streamDeploy: stream ended without done ignores the best-effort prune step", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppFindUnique.mockResolvedValue({ requiredEnvKeys: [] });
    let currentStatus = "running";
    mDeployUpdate.mockImplementation(async (args: any) => {
      if (args?.data?.status) currentStatus = args.data.status;
      return {};
    });
    mDeployFindUnique.mockImplementation(async () => ({ status: currentStatus }));
  });

  it("(a) all other steps success + failed prune -> success", async () => {
    expect(await finalStatus([step("compose up", "success"), step("health check", "success"), step(BUILD_CACHE_PRUNE_STEP_NAME, "failure")])).toBe("success");
  });

  it("(b) a real failed step + failed prune -> failed", async () => {
    expect(await finalStatus([step("compose up", "failure"), step(BUILD_CACHE_PRUNE_STEP_NAME, "failure")])).toBe("failed");
  });

  it("(c) skipped prune -> success", async () => {
    expect(await finalStatus([step("compose up", "success"), step(BUILD_CACHE_PRUNE_STEP_NAME, "skipped")])).toBe("success");
  });

  it("(d) a list holding only the prune step is not success", async () => {
    expect(await finalStatus([step(BUILD_CACHE_PRUNE_STEP_NAME, "success")])).toBe("failed");
  });

  it("(d2) an empty step list is still not success", async () => {
    expect(await finalStatus([])).toBe("failed");
  });

  it("(e) a rollback step vetoes success even when it reports success", async () => {
    expect(await finalStatus([step("compose up", "success"), step("rollback: compose up", "success"), step(BUILD_CACHE_PRUNE_STEP_NAME, "success")])).toBe("failed");
  });

  it("(f) a non-prune step with an unknown status is not success", async () => {
    expect(await finalStatus([step("compose up", "success"), step("health check", "running")])).toBe("failed");
  });
});

// The list the stream accumulates is written to the database after every step
// event, so it is bounded (200 entries, a name cut at 200 characters, a status
// cut at 32). Bounding must not move any verdict read from the list: a failed
// or rollback step anywhere vetoes success, the end of a stream without `done`
// needs every deploy step to be success or skipped, and the last
// `rollback: health check` decides a rolled-back deploy. The stream is closed
// without `done` here, so the verdict is the stream-end inference; the log
// written during the stream is what connection-lost recovery re-reads later.

const MAX_ENTRIES = 200;
const MAX_NAME = 200;
const MAX_STATUS = 32;
const HEALTH = ROLLBACK_HEALTH_STEP_NAME;

type Verdict = { deploy: string; app: string };

/** The verdict of the full list: the same rule, read from every step. */
function fullListVerdict(steps: Step[]): Verdict {
  const deploySteps = steps.filter((s) => !isBuildCachePruneStep(s));
  const allSuccess =
    deploySteps.length > 0 &&
    !hasRollbackOrFailedStep(deploySteps) &&
    deploySteps.every((s) => s.status === "success" || s.status === "skipped");
  if (allSuccess) return { deploy: "success", app: "healthy" };
  return { deploy: "failed", app: classifyDeployOutcome("failed", steps) === "rolled_back_healthy" ? "healthy" : "unhealthy" };
}

// The deploy row's status as the mocked database holds it; a new stream starts at `running`.
let rowStatus = "running";

/** Streams the steps and reads back the verdict and the last log written before the stream closed. */
async function streamed(steps: Step[]) {
  mDeployUpdate.mockClear();
  mAppUpdate.mockClear();
  rowStatus = "running";
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(closedWithoutDone(steps));
  await streamDeploy(opts);
  fetchSpy.mockRestore();
  const writes = mDeployUpdate.mock.calls.map((c) => c[0].data);
  const progress = writes.filter((d) => d.status === undefined && typeof d.log === "string");
  const finalWrite = writes[writes.length - 1];
  const verdict: Verdict = { deploy: finalWrite.status, app: mAppUpdate.mock.calls[mAppUpdate.mock.calls.length - 1][0].data.status };
  return {
    verdict,
    progressLogs: progress.map((d) => d.log as string),
    lastProgressLog: progress[progress.length - 1]?.log as string,
  };
}

const named = (prefix: string, n: number, status = "success"): Step[] => Array.from({ length: n }, (_, i) => step(`${prefix}-${i}`, status));

describe("streamDeploy: the streamed step list is bounded without moving a verdict", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppFindUnique.mockResolvedValue({ requiredEnvKeys: [] });
    mDeployUpdate.mockImplementation(async (args: any) => {
      if (args?.data?.status) rowStatus = args.data.status;
      return {};
    });
    mDeployFindUnique.mockImplementation(async () => ({ status: rowStatus }));
  });

  it("stores a deploy under the limits exactly as before", async () => {
    const steps = [{ ...step("compose up", "success"), output: "ok" }, step("health check", "skipped")];
    const { lastProgressLog } = await streamed(steps);
    expect(JSON.parse(lastProgressLog)).toEqual(steps);
  });

  it("keeps a flood within the entry limit in every write, keeps the newest steps and says how many were left out", async () => {
    const flood = named("step", 500);
    const { progressLogs, lastProgressLog, verdict } = await streamed(flood);

    for (const log of progressLogs) expect(JSON.parse(log).length).toBeLessThanOrEqual(MAX_ENTRIES);
    const stored: Array<{ name: string; kind?: string; omitted?: { steps: number } }> = JSON.parse(lastProgressLog);
    expect(stored).toHaveLength(MAX_ENTRIES);
    const omitted = stored.filter((s) => s.kind === "steps-omitted");
    expect(omitted).toHaveLength(1);
    // 500 steps, 199 of them kept next to the one entry for the rest; the entry itself is pinned in the table below.
    expect(omitted[0].omitted?.steps).toBe(301);
    expect(stored.slice(1).map((s) => s.name)).toEqual(flood.slice(301).map((s) => s.name));
    // The entry is not a rollback, a preflight block or a conflict: a clean flood stays a success.
    expect(verdict).toEqual({ deploy: "success", app: "healthy" });
    expect(classifyDeployLogOutcome("failed", lastProgressLog)).toBe("outage");
  });

  it("keeps the newest step when a flood holds only failed steps", async () => {
    const flood = named("failed", 250, "failure");
    const { lastProgressLog } = await streamed(flood);
    const stored: Array<{ name: string }> = JSON.parse(lastProgressLog);
    expect(stored).toHaveLength(MAX_ENTRIES);
    expect(stored[stored.length - 1].name).toBe("failed-249");
  });

  // The omission entry has four shapes, by what the omitted steps contained: a step with a string name
  // and status (a relay step) or not, and a step other than the prune step or not. 250 steps leave 199
  // next to the entry, so 51 are omitted. The whole stored entry is compared, field by field.
  const noNameSteps = Array.from({ length: 250 }, () => ({ name: null as unknown as string, status: "success", durationMs: 1 }));
  const pruneSteps = Array.from({ length: 250 }, () => step(BUILD_CACHE_PRUNE_STEP_NAME, "success"));
  const pruneNoStatus = Array.from({ length: 250 }, () => ({ name: BUILD_CACHE_PRUNE_STEP_NAME, status: null as unknown as string, durationMs: 1 }));
  const countOutput = "51 steps left out: the list keeps at most 200 entries";
  it.each([
    [
      "a relay step and a non-prune step omitted",
      named("deploy", 250),
      { name: "51 steps left out", status: "skipped", durationMs: 0, kind: "steps-omitted", omitted: { steps: 51, relay: true, nonPrune: true } },
    ],
    [
      "a relay step omitted, only prune steps",
      pruneSteps,
      { name: BUILD_CACHE_PRUNE_STEP_NAME, status: "skipped", durationMs: 0, kind: "steps-omitted", output: countOutput, omitted: { steps: 51, relay: true, nonPrune: false } },
    ],
    [
      "no relay step omitted, a non-prune step",
      noNameSteps,
      { name: null, status: "skipped", durationMs: 0, kind: "steps-omitted", output: countOutput, omitted: { steps: 51, relay: false, nonPrune: true } },
    ],
    [
      "no relay step omitted, only prune steps",
      pruneNoStatus,
      { name: BUILD_CACHE_PRUNE_STEP_NAME, status: null, durationMs: 0, kind: "steps-omitted", output: countOutput, omitted: { steps: 51, relay: false, nonPrune: false } },
    ],
  ])("stores the omission entry for %s exactly", async (_label, steps, expected) => {
    const { lastProgressLog } = await streamed(steps);
    const stored: Array<{ kind?: string }> = JSON.parse(lastProgressLog);
    expect(stored.filter((s) => s.kind === "steps-omitted")).toEqual([expected]);
  });

  it.each([
    ["a number", 7.5, 7.5],
    ["a numeric string", "9", 0],
    ["an object", { ms: 1 }, 0],
    ["null", null, 0],
    ["missing", undefined, 0],
  ])("stores durationMs only when it is a finite number: %s", async (_label, sent, stored) => {
    const { lastProgressLog } = await streamed([{ name: "compose up", status: "success", durationMs: sent as number }]);
    expect(JSON.parse(lastProgressLog)[0].durationMs).toBe(stored);
  });

  it("cuts a long name and status, keeps the output cap, and does not turn a cut value into a known one", async () => {
    const longName = `rollback: ${"x".repeat(5000)}`;
    const { lastProgressLog, verdict } = await streamed([
      { ...step(longName, "success"), output: "o".repeat(9000) } as Step,
      step("compose up", `success${"!".repeat(100)}`),
    ]);
    const stored = JSON.parse(lastProgressLog);
    expect(stored[0].name).toHaveLength(MAX_NAME);
    expect(stored[0].name.startsWith("rollback")).toBe(true);
    expect(stored[0].output).toHaveLength(8000);
    expect(stored[1].status).toHaveLength(MAX_STATUS);
    expect(stored[1].status).not.toBe("success");
    // The rollback prefix survives the cut, so it still vetoes; the cut status is not success.
    expect(verdict.deploy).toBe("failed");
  });

  it("does not store an object sent as a name or status", async () => {
    const big = { text: "x".repeat(5000) } as unknown as string;
    const { lastProgressLog } = await streamed([{ name: big, status: "success", durationMs: 1 }, { name: "compose up", status: big, durationMs: 1 }]);
    const stored = JSON.parse(lastProgressLog);
    expect(stored[0].name).toBeNull();
    expect(stored[1].status).toBeNull();
  });

  const flood = (n: number, status = "success") => named("deploy", n, status);
  const rows: Array<[string, Step[], Verdict]> = [
    ["a failed step first, then a flood of successes", [step("compose up", "failure"), ...flood(250)], { deploy: "failed", app: "unhealthy" }],
    ["a rollback step reporting success first, then a flood", [step("rollback: compose up", "success"), ...flood(250)], { deploy: "failed", app: "unhealthy" }],
    ["an unknown status first, then a flood", [step("compose up", "running"), ...flood(250)], { deploy: "failed", app: "unhealthy" }],
    ["a flood of failed steps", flood(250, "failure"), { deploy: "failed", app: "unhealthy" }],
    [
      "an unknown status first, then a flood of failed prune steps",
      [step("compose up", "running"), ...Array.from({ length: 250 }, () => step(BUILD_CACHE_PRUNE_STEP_NAME, "failure"))],
      { deploy: "failed", app: "unhealthy" },
    ],
    [
      "an unhealthy health check, a healthy one, then a flood of failed rollback steps: the last health check counts",
      [step(HEALTH, "failure"), step(HEALTH, "success"), ...named("rollback: step", 250, "failure")],
      { deploy: "failed", app: "healthy" },
    ],
    ["more rollback steps than the limit allows, no health check", [...named("rollback: step", 250)], { deploy: "failed", app: "unhealthy" }],
    [
      "a healthy rollback health check first, then a flood of failed steps",
      [step("compose up", "failure"), step(HEALTH, "success"), ...flood(250, "failure")],
      { deploy: "failed", app: "healthy" },
    ],
    [
      "an unhealthy rollback health check first, then a flood",
      [step("compose up", "failure"), step(HEALTH, "failure"), ...flood(250)],
      { deploy: "failed", app: "unhealthy" },
    ],
    [
      "a healthy rollback health check after a flood of rollback steps",
      [...named("rollback: step", 250), step(HEALTH, "success")],
      { deploy: "failed", app: "healthy" },
    ],
    [
      "only the last of several health checks counts, across a flood",
      [step(HEALTH, "success"), ...named("rollback: step", 250, "failure"), step(HEALTH, "failure")],
      { deploy: "failed", app: "unhealthy" },
    ],
    [
      "an old unhealthy health check, then a later healthy one, across a flood",
      [step(HEALTH, "failure"), ...flood(250, "failure"), step(HEALTH, "success")],
      { deploy: "failed", app: "healthy" },
    ],
    ["a flood of prune steps is not a success", Array.from({ length: 250 }, () => step(BUILD_CACHE_PRUNE_STEP_NAME, "success")), { deploy: "failed", app: "unhealthy" }],
    [
      "one deploy step, then a flood of failed prune steps, is a success",
      [step("compose up", "success"), ...Array.from({ length: 250 }, () => step(BUILD_CACHE_PRUNE_STEP_NAME, "failure"))],
      { deploy: "success", app: "healthy" },
    ],
    ["a clean flood with skipped steps is a success", [...flood(150), ...flood(150, "skipped")], { deploy: "success", app: "healthy" }],
  ];

  const noName = (n: number, status = "success") => Array.from({ length: n }, () => ({ name: null as unknown as string, status, durationMs: 1 }));
  const noStatus = (n: number) => Array.from({ length: n }, () => ({ name: "compose up", status: null as unknown as string, durationMs: 1 }));
  const shapeRows: Array<[string, Step[], Verdict]> = [
    ["steps without a string name only, after a relay step", [step("compose up", "success"), ...noName(250)], { deploy: "success", app: "healthy" }],
    ["steps without a string name only, none of them a relay step", noName(250), { deploy: "success", app: "healthy" }],
    ["a failed step without a string name first, then a flood", [{ ...noName(1, "failure")[0] }, ...flood(250)], { deploy: "failed", app: "unhealthy" }],
    ["steps without a string status after a relay step", [step("compose up", "success"), ...noStatus(250)], { deploy: "failed", app: "unhealthy" }],
    ["steps without a string status only", noStatus(250), { deploy: "failed", app: "unhealthy" }],
    [
      "prune steps without a string status only",
      Array.from({ length: 250 }, () => ({ name: BUILD_CACHE_PRUNE_STEP_NAME, status: null as unknown as string, durationMs: 1 })),
      { deploy: "failed", app: "unhealthy" },
    ],
  ];

  it.each([...rows, ...shapeRows])("%s gives the verdict of the full list", async (_label, steps, expected) => {
    const { verdict, lastProgressLog } = await streamed(steps);
    expect(fullListVerdict(steps)).toEqual(expected);
    expect(verdict).toEqual(expected);
    // What connection-lost recovery and the later classification re-read from the stored list.
    expect(hasRollbackOrFailedStep(JSON.parse(lastProgressLog))).toBe(hasRollbackOrFailedStep(steps));
    expect(classifyDeployLogOutcome("failed", lastProgressLog)).toBe(classifyDeployOutcome("failed", steps));
  });

  it("gives the verdict of the full list for generated step orders, also from the log recovery re-reads", async () => {
    const kinds: Array<[string, string]> = [
      ["compose up", "success"],
      ["build", "skipped"],
      ["compose up", "failure"],
      ["health check", "running"],
      ["rollback: compose up", "success"],
      ["rollback: compose up", "failure"],
      [HEALTH, "success"],
      [HEALTH, "failure"],
      [BUILD_CACHE_PRUNE_STEP_NAME, "success"],
      [BUILD_CACHE_PRUNE_STEP_NAME, "failure"],
      [null as unknown as string, "success"],
      ["compose up", null as unknown as string],
    ];
    let seed = 20260101;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
    const seen = new Set<string>();
    for (let i = 0; i < 120; i++) {
      const head = Array.from({ length: Math.floor(rnd() * 4) }, () => pick(kinds));
      const bodyKinds = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(kinds));
      const body = Array.from({ length: 200 + Math.floor(rnd() * 60) }, () => pick(bodyKinds));
      const tail = Array.from({ length: Math.floor(rnd() * 3) }, () => pick(kinds));
      const steps = [...head, ...body, ...tail].map(([n, st]) => step(n, st));

      const full = fullListVerdict(steps);
      seen.add(`${full.deploy}/${full.app}`);
      const { verdict, lastProgressLog } = await streamed(steps);
      expect(verdict, `sequence ${i}`).toEqual(full);

      const stored = JSON.parse(lastProgressLog) as Step[];
      expect(stored.length).toBeLessThanOrEqual(MAX_ENTRIES);
      expect(hasRollbackOrFailedStep(stored), `sequence ${i}: recovery veto`).toBe(hasRollbackOrFailedStep(steps));
      expect(classifyDeployLogOutcome("failed", lastProgressLog), `sequence ${i}: classification`).toBe(classifyDeployOutcome("failed", steps));
    }
    // The generator reaches all three verdicts, not only one.
    expect(seen).toContain("success/healthy");
    expect(seen).toContain("failed/healthy");
    expect(seen).toContain("failed/unhealthy");
  }, 30_000);

  it("stores the list of a done event as sent, not bounded", async () => {
    const doneSteps = named("deploy", 250);
    const done = `event: done\ndata: ${JSON.stringify({ success: false, steps: doneSteps, durationMs: 5 })}\n\n`;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(done));
        controller.close();
      },
    });
    const res = { ok: true, status: 200, body, headers: new Headers({ "content-type": "text/event-stream" }) } as unknown as Response;
    rowStatus = "running";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(res);
    await streamDeploy(opts);
    fetchSpy.mockRestore();
    const last = mDeployUpdate.mock.calls[mDeployUpdate.mock.calls.length - 1][0].data;
    expect(last.status).toBe("failed");
    expect(JSON.parse(last.log)).toEqual(doneSteps);
  });
});
