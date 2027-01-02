import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    app: {
      findUnique: vi.fn().mockResolvedValue({ liveUrl: "https://status.opentriologue.ai/" }),
      update: vi.fn().mockResolvedValue({}),
      // Recovery's App-card write is guarded (see settleRecoveredAppCard in
      // deploy-recovery.ts): an updateMany whose where clause rejects the
      // write when a newer deploy of the app exists. count 1 = no newer
      // deploy, which is the state every card-writing test below runs in; the
      // newer-deploy tests override this with count 0.
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    deploy: {
      findUnique: vi.fn().mockResolvedValue({ log: null }),
      findFirst: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({}),
      // Recovery finalizes with a compare-and-set (updateMany scoped to
      // status "running"); count 1 = the row was still running, which is the
      // state every verdict-writing test below runs in. The finalized-row
      // tests override this with count 0.
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  },
}));

vi.mock("../src/lib/relay.js", () => ({
  relayRequest: vi.fn(),
}));

vi.mock("../src/lib/post-deploy-gate.js", () => ({
  verifyDeployHealth: vi.fn(),
}));

import { prisma } from "../src/lib/prisma.js";
import { verifyDeployHealth } from "../src/lib/post-deploy-gate.js";
import { relayRequest } from "../src/lib/relay.js";
import {
  recoverBrokenDeploy,
  isActiveDeploy,
  clearActiveDeploys,
  getActiveDeployRefCount,
  registerActiveDeploy,
  releaseActiveDeploy,
} from "../src/lib/deploy-recovery.js";

const mDeployFindUnique = (prisma.deploy as any).findUnique as ReturnType<typeof vi.fn>;
// Recovery writes every verdict through the compare-and-set updateMany (see
// settleRecoveredDeploy in deploy-recovery.ts), so this handle (which every
// "what did the verdict say" assertion below reads) is the updateMany mock.
// `deploy.update` stays mocked but unused by recovery: it is what
// streamDeploy/finalizeDeploy use, not this function.
const mDeployUpdate = (prisma.deploy as any).updateMany as ReturnType<typeof vi.fn>;
// Same shape for the App card: recovery writes it through the guarded
// updateMany (settleRecoveredAppCard), so this handle (which every "what did
// the card say" assertion below reads) is the app.updateMany mock.
// `app.update` stays mocked but is what the deploy/rollback paths use, never
// recovery: mAppUpdatePlain below pins that recovery never reaches for it.
const mAppUpdate = (prisma.app as any).updateMany as ReturnType<typeof vi.fn>;
const mAppUpdatePlain = (prisma.app as any).update as ReturnType<typeof vi.fn>;
const mDeployFindFirst = (prisma.deploy as any).findFirst as ReturnType<typeof vi.fn>;
const mGate = verifyDeployHealth as unknown as ReturnType<typeof vi.fn>;
const mRelay = relayRequest as unknown as ReturnType<typeof vi.fn>;

// The panel stamps the Deploy row before it calls the relay; the relay's own
// history entry for that deploy ends later and carries a positive duration.
const DEPLOY_START = new Date("2026-10-06T10:00:00.000Z");
const HEAD = "abc1234";

const relayEntry = (over: Record<string, unknown> = {}) => ({
  status: "success",
  commitAfter: HEAD,
  createdAt: new Date(DEPLOY_START.getTime() + 150_000).toISOString(),
  durationMs: 140_000,
  triggeredBy: "api",
  ...over,
});

const mockRelayDetail = (detail: { commit?: string; recentDeploys?: Array<Record<string, unknown>> }) => {
  mRelay.mockResolvedValue({ app: { name: "thd", containers: "[]", ...detail } });
};

/** The relay proves this deploy ran: one matching success entry whose commitAfter is HEAD. */
const mockTargetReached = () => mockRelayDetail({ commit: HEAD, recentDeploys: [relayEntry()] });

const lastCall = (m: ReturnType<typeof vi.fn>) => m.mock.calls[m.mock.calls.length - 1][0];

describe("recoverBrokenDeploy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mDeployFindUnique.mockResolvedValue({ log: null, createdAt: DEPLOY_START });
    mDeployFindFirst.mockResolvedValue(null);
    mockTargetReached();
  });

  it("marks the recovered deploy success/healthy when the gate confirms health and the relay proves the target was reached", async () => {
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
  });

  it("a recovered success carries the relay entry's commits and duration, like a streamed done event", async () => {
    mGate.mockResolvedValue({ healthy: true });
    mockRelayDetail({
      commit: HEAD,
      recentDeploys: [relayEntry({ commitBefore: "old9999", commitAfter: "abc1234ffff", durationMs: 140_000 })],
    });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data).toMatchObject({
      status: "success",
      commitBefore: "old9999",
      commitAfter: "abc1234ffff",
      duration: 140_000,
    });
  });

  // The relay entry is matched by id, so its duration does not decide which entry it is.
  it.each<[string, Record<string, unknown>, string | undefined, number | undefined]>([
    ["a commitBefore with a NUL character", { commitBefore: "old\u00009999" }, undefined, 140_000],
    ["a commitBefore with an unpaired surrogate", { commitBefore: "old\uD8009999" }, undefined, 140_000],
    ["a commitBefore that is a number", { commitBefore: 9999999 }, undefined, 140_000],
    ["a commitBefore with a surrogate pair", { commitBefore: "old \u{1F600}" }, "old \u{1F600}", 140_000],
    ["an unread commitBefore", { commitBefore: "unknown" }, "unknown", 140_000],
    ["the largest duration", { durationMs: 2_147_483_647 }, undefined, 2_147_483_647],
    ["a duration one over the largest", { durationMs: 2_147_483_648 }, undefined, undefined],
    ["a negative duration", { durationMs: -1 }, undefined, undefined],
    ["a duration that is a string", { durationMs: "140000" }, undefined, undefined],
    ["a blank commitBefore", { commitBefore: "  " }, undefined, 140_000],
  ])("a recovered success with %s stores only what the database can take", async (_label, over, commitBefore, duration) => {
    mGate.mockResolvedValue({ healthy: true });
    mockRelayDetail({ commit: HEAD, recentDeploys: [relayEntry({ deployId: "d1", ...over })] });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    const { data } = lastCall(mDeployUpdate);
    expect(data.status).toBe("success");
    expect(data.commitBefore).toBe(commitBefore);
    expect(data.duration).toBe(duration);
  });

  it("a recovered success whose relay entry has no commitBefore leaves that column alone", async () => {
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    const data = lastCall(mDeployUpdate).data;
    expect(data.commitAfter).toBe(HEAD);
    expect(data.commitBefore).toBeUndefined();
  });

  it("an interrupted or failed recovery writes no commit or duration fields", async () => {
    mGate.mockResolvedValue({ healthy: false, reason: "container crashlooping" });
    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");
    expect(lastCall(mDeployUpdate).data.commitAfter).toBeUndefined();
    expect(lastCall(mDeployUpdate).data.duration).toBeUndefined();

    mGate.mockResolvedValue({ healthy: true });
    mockRelayDetail({ commit: HEAD, recentDeploys: [] });
    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");
    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastCall(mDeployUpdate).data.commitAfter).toBeUndefined();
  });

  it("appends to the deploy's existing log instead of replacing it", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([{ name: "provision-secrets", status: "success", durationMs: 0 }]),
      createdAt: DEPLOY_START,
    });
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps[0]).toMatchObject({ name: "provision-secrets", status: "success" });
    expect(steps.at(-1)).toMatchObject({ name: "recovery", status: "success" });
  });

  it("falls back to an empty accumulated-steps array when the existing log is unparseable, instead of throwing", async () => {
    mDeployFindUnique.mockResolvedValue({ log: "not json", createdAt: DEPLOY_START });
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps).toEqual([expect.objectContaining({ name: "recovery", status: "success" })]);
  });

  it("refuses the optimistic success verdict and records the deploy failed when the accumulated log already contains a rollback step, even though the gate confirms health", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([
        { name: "health check", status: "failure", durationMs: 0, output: "HTTP_STATUS=500" },
        { name: "rollback: compose up", status: "success", durationMs: 300 },
      ]),
    });
    // The probe genuinely finds the app healthy — it's the OLD version,
    // restored by rollback, that's answering.
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    // The app itself really is up — just not because THIS deploy succeeded.
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.some((s: any) => s.name === "rollback: compose up")).toBe(true);
    expect(steps.at(-1).output).toContain("rollback");
  });

  it("refuses the optimistic success verdict when the accumulated log already contains any failed step, even without a rollback step", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([{ name: "compose up", status: "failure", durationMs: 0, output: "exit 1" }]),
    });
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
  });

  it("marks the recovered deploy failed/unhealthy when a container is crashlooping, recording the reason", async () => {
    mGate.mockResolvedValue({ healthy: false, reason: 'service "frontend" is restarting (Restarting (1) 3s ago)' });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mAppUpdate).data.status).toBe("unhealthy");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1).output).toContain('service "frontend" is restarting');
  });

  it("surfaces gate notes (e.g. an SSRF-refused route probe) in the recovery step output", async () => {
    mGate.mockResolvedValue({ healthy: true, notes: ["route probe skipped: 10.0.0.5 is a non-public address"] });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1).output).toContain("route probe skipped");
  });

  it("runs the gate fail-closed (requireHealthyEvidence) and passes the app's liveUrl", async () => {
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(mGate).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "srv-a",
        appName: "thd",
        liveUrl: "https://status.opentriologue.ai/",
        requireHealthyEvidence: true,
      }),
    );
  });
});

// The deploy relay (agent-relay) runs a best-effort `build cache prune` step
// AFTER the deploy already reached its terminal result, and its failure or skip
// never changes that result. Connection-lost recovery must therefore ignore a
// step with that name when deciding success: a real failed step (or a rollback
// step) still vetoes the optimistic success verdict, but a failed or skipped
// prune step does not. A real failure always wins over a co-present prune step.
describe("recoverBrokenDeploy: the best-effort build cache prune step never decides the outcome", () => {
  const PRUNE_FAILED = { name: "build cache prune", status: "failure", durationMs: 1200, output: "docker builder prune failed" };
  const PRUNE_SKIPPED = { name: "build cache prune", status: "skipped", durationMs: 0 };
  const OK_STEP = { name: "compose up", status: "success", durationMs: 800 };

  beforeEach(() => {
    vi.clearAllMocks();
    mDeployFindFirst.mockResolvedValue(null);
    mockTargetReached();
  });

  it("(a) a lost stream after a healthy deploy whose prune step failed recovers as success", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([OK_STEP, PRUNE_FAILED]),
      createdAt: DEPLOY_START,
    });
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
  });

  it("(d) a lost stream where ONLY the prune step failed (nothing else) recovers as success", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([PRUNE_FAILED]),
      createdAt: DEPLOY_START,
    });
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
  });

  it("(c) a lost stream whose prune step was skipped is unaffected and recovers as success", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([OK_STEP, PRUNE_SKIPPED]),
      createdAt: DEPLOY_START,
    });
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
  });

  it("(b) a real failed step still wins over a co-present prune step and records the deploy failed", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([{ name: "compose up", status: "failure", durationMs: 0, output: "exit 1" }, PRUNE_FAILED]),
      createdAt: DEPLOY_START,
    });
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1).output).toContain("rollback");
  });
});

// A healthy probe is also true when the relay was cut off before the git
// pull: the old containers keep running, so the deploy never happened. The
// connection-lost recovery therefore applies the same target check as the
// stuck sweep (see startup-recovery.test.ts for the check's own cases): no
// later panel row for the app, and exactly one matching relay success entry
// whose commitAfter is the repo HEAD. These tests pin that wiring.
describe("recoverBrokenDeploy: a healthy probe needs proof the target was reached", () => {
  const OLD_HEAD = "0123456";

  beforeEach(() => {
    vi.clearAllMocks();
    mDeployFindUnique.mockResolvedValue({ log: null, createdAt: DEPLOY_START });
    mDeployFindFirst.mockResolvedValue(null);
    mGate.mockResolvedValue({ healthy: true });
  });

  it("incident shape: relay stopped before git pull, old containers healthy, no relay entry since the start -> interrupted with a named failed check", async () => {
    // The relay's only history entry predates the deploy: the old commit still runs.
    mockRelayDetail({
      commit: OLD_HEAD,
      recentDeploys: [relayEntry({ createdAt: new Date(DEPLOY_START.getTime() - 3_600_000).toISOString(), commitAfter: OLD_HEAD })],
    });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1)).toMatchObject({ name: "recovery", status: "failure" });
    expect(steps.at(-1).output).toContain("check failed: target not reached: the relay recorded no deploy since");
    expect(steps.at(-1).output).toContain("socket hang up");
    // The old version really is up: app card healthy, but no deploy happened.
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
    expect(mRelay).toHaveBeenCalledWith(expect.objectContaining({ serverId: "srv-a", path: "/api/apps/thd" }));
  });

  it("real success path: one matching relay success entry whose commitAfter is HEAD -> success, lastDeployAt moves", async () => {
    mockTargetReached();

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
    expect(lastCall(mAppUpdate).data.lastDeployAt).toBeInstanceOf(Date);
  });

  it("a relay success entry whose commitAfter is not the repo HEAD -> interrupted", async () => {
    mockRelayDetail({ commit: OLD_HEAD, recentDeploys: [relayEntry({ commitAfter: HEAD })] });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1).output).toContain("does not match the target commit");
  });

  it("a relay entry that ended failed -> interrupted", async () => {
    mockRelayDetail({ commit: HEAD, recentDeploys: [relayEntry({ status: "failed" })] });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
  });

  it("another panel deploy row of the app created after this one -> interrupted, naming that row, and the relay is not asked", async () => {
    mockTargetReached();
    mDeployFindFirst.mockResolvedValue({ id: "later-deploy" });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1).output).toContain("later-deploy");
    expect(mRelay).not.toHaveBeenCalled();
    expect(mDeployFindFirst).toHaveBeenCalledWith({
      where: { appId: "a1", id: { not: "d1" }, createdAt: { gt: DEPLOY_START }, kind: { not: "refused" } },
      select: { id: true },
    });
  });

  it("relay unreachable for the history lookup -> interrupted, not success", async () => {
    mRelay.mockRejectedValue(new Error("ECONNREFUSED"));

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1).output).toContain("check failed: relay unreachable or app lookup failed");
  });

  it("a deploy row whose start time cannot be read -> interrupted (the check cannot run), the relay is not asked", async () => {
    mockTargetReached();
    mDeployFindUnique.mockResolvedValue({ log: null });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1).output).toContain("start time could not be read");
    expect(mRelay).not.toHaveBeenCalled();
  });

  it("an unhealthy verdict stays failed and never reaches the target check", async () => {
    mGate.mockResolvedValue({ healthy: false, reason: "service web is restarting" });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(mRelay).not.toHaveBeenCalled();
    expect(mDeployFindFirst).not.toHaveBeenCalled();
  });

  it("a healthy probe over a log that already shows a rollback stays failed and never reaches the target check", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([{ name: "rollback: compose up", status: "success", durationMs: 300 }]),
      createdAt: DEPLOY_START,
    });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(mRelay).not.toHaveBeenCalled();
  });

  // Answers /api/health with `health` and every other path with the app detail.
  const mockRelayWithHealth = (
    health: Record<string, unknown>,
    detail: { commit?: string; recentDeploys?: Array<Record<string, unknown>> },
  ) => {
    mRelay.mockImplementation(async ({ path }: { path: string }) =>
      path === "/api/health" ? health : { app: { name: "thd", containers: "[]", ...detail } },
    );
  };

  // A connection-lost rollback is judged by a rollback-specific proof: exactly
  // one relay entry since the start, shaped like a rollback, carrying the
  // row's id on an id-capable relay, a success whose commitAfter equals both
  // the repo HEAD and the commit the request named.
  const REQUESTED = "abc1234";
  const rollbackEntry = (over: Record<string, unknown> = {}) =>
    relayEntry({ durationMs: 0, commitAfter: HEAD, ...over });
  const recoverRollback = (...args: [] | [string | null | undefined]) =>
    recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up", "rollback", args.length ? args[0] : REQUESTED);
  const lastOutput = () => JSON.parse(lastCall(mDeployUpdate).data.log).at(-1).output as string;

  it.each<[string, string, Record<string, unknown>, string]>([
    ["a deploy commitAfter that is a number", "deploy", { commitAfter: 1234567 }, "records no target commit"],
    ["a rollback commitAfter that is an object", "rollback", { commitAfter: { sha: HEAD } }, "records no target commit"],
    ["a rollback commitBefore that is a number", "rollback", { commitBefore: 1234567 }, "records no commit before"],
    ["a blank deploy commitAfter", "deploy", { commitAfter: "  " }, "records no target commit"],
    ["a blank rollback commitBefore", "rollback", { commitBefore: "  " }, "records no commit before"],
  ])("%s in the relay history reads like a missing one", async (_label, kind, over, reason) => {
    const entry = (kind === "deploy" ? relayEntry : rollbackEntry)({ deployId: "d1", ...over });
    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: HEAD, recentDeploys: [entry] });

    // No commit is named for the rollback, so its proof needs both commits of the entry.
    await (kind === "deploy" ? recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up") : recoverRollback(null));

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain(reason);
  });

  it("real rollback success on a relay that is not id-capable: one rollback entry on HEAD == requested commit -> success, lastDeployAt moves", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: HEAD, recentDeploys: [rollbackEntry()] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
    expect(lastCall(mAppUpdate).data.lastDeployAt).toBeInstanceOf(Date);
    // A rollback entry is not a deploy's evidence: no commits or duration are copied.
    expect(lastCall(mDeployUpdate).data.commitAfter).toBeUndefined();
    expect(lastCall(mDeployUpdate).data.duration).toBeUndefined();
  });

  it("real rollback success on an id-capable relay: the rollback's own id-matched entry on HEAD == requested commit -> success", async () => {
    mockRelayWithHealth(
      { status: "ok", version: "0.6.0" },
      { commit: HEAD, recentDeploys: [rollbackEntry({ deployId: "d1" })] },
    );

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
  });

  it("incident shape: connection lost, the rollback never ran, no relay entry since the start -> interrupted, app healthy, lastDeployAt unchanged", async () => {
    mockRelayWithHealth(
      { status: "ok", version: "0.5.0" },
      { commit: "0123456", recentDeploys: [rollbackEntry({ createdAt: new Date(DEPLOY_START.getTime() - 3_600_000).toISOString() })] },
    );

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("check failed: target not reached: the relay recorded no rollback since");
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
  });

  it("a deploy entry instead of a rollback entry since the start -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: HEAD, recentDeploys: [relayEntry()] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("is a deploy");
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
  });

  it("two relay entries since the start -> interrupted as ambiguous, even if one is the rollback", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: HEAD, recentDeploys: [rollbackEntry(), relayEntry()] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("2 deploys or rollbacks since");
  });

  it("a rollback entry whose commitAfter is not the requested commit -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: HEAD, recentDeploys: [rollbackEntry()] });

    await recoverRollback("def5678");

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("not on the requested commit def5678");
  });

  it("a rollback entry whose commitAfter is not the repo HEAD -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: "0123456", recentDeploys: [rollbackEntry()] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("does not match the target commit");
  });

  it("a failed rollback entry -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: HEAD, recentDeploys: [rollbackEntry({ status: "failed" })] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
  });

  it("a request that named no commit sha (none, or a symbolic ref) -> interrupted, never proof", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: HEAD, recentDeploys: [rollbackEntry()] });

    await recoverRollback(undefined);
    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("not a commit sha");

    await recoverRollback("HEAD~1");
    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain('"HEAD~1" is not a commit sha');
  });

  it("an entry triggered by something other than the panel's api call -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: HEAD, recentDeploys: [rollbackEntry({ triggeredBy: "mcp" })] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("triggered by");
  });

  it("id-capable relay: a lone rollback-shaped entry carrying someone else's id -> interrupted", async () => {
    mockRelayWithHealth(
      { status: "ok", version: "0.6.0" },
      { commit: HEAD, recentDeploys: [rollbackEntry({ deployId: "someone-else" })] },
    );

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("none of its recent entries carries this rollback's id");
  });

  it("version-capable relay (/api/health 0.6.0), lone rollback-shaped entry without a deployId, no ids in history -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: HEAD, recentDeploys: [rollbackEntry()] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("none of its recent entries carries this rollback's id");
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
  });

  it("id-capable relay: the id-matched entry is chosen without the since-start window or the exactly-one rule", async () => {
    mockRelayWithHealth(
      { status: "ok", version: "0.6.0" },
      {
        commit: HEAD,
        recentDeploys: [
          rollbackEntry({ deployId: "d1", createdAt: new Date(DEPLOY_START.getTime() - 1_000).toISOString() }),
          relayEntry({ deployId: "other" }),
        ],
      },
    );

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
  });

  it("id-capable relay: a later entry that moved HEAD away from the id-matched rollback's commit -> interrupted", async () => {
    mockRelayWithHealth(
      { status: "ok", version: "0.6.0" },
      { commit: "fed9876", recentDeploys: [relayEntry({ deployId: "later" }), rollbackEntry({ deployId: "d1" })] },
    );

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("does not match the target commit");
  });

  it("id-capable relay: a deploy-shaped entry carrying this id -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: HEAD, recentDeploys: [relayEntry({ deployId: "d1" })] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("is a deploy");
  });

  // The UI button and the MCP client send no to_commit, so an omitted target is
  // the main path: provable only by an id-matched entry that moved the repo.
  const MOVED = { commitBefore: "f".repeat(40), commitAfter: HEAD };

  it("omitted to_commit on an id-capable relay: id-matched success entry on HEAD that moved the repo -> success", async () => {
    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: HEAD, recentDeploys: [rollbackEntry({ ...MOVED, deployId: "d1" })] });

    await recoverRollback(undefined);

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    expect(lastCall(mAppUpdate).data.lastDeployAt).toBeInstanceOf(Date);
  });

  it("symbolic to_commit (HEAD~1) on an id-capable relay: the same moved-the-repo proof -> success", async () => {
    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: HEAD, recentDeploys: [rollbackEntry({ ...MOVED, deployId: "d1" })] });

    await recoverRollback("HEAD~1");

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
  });

  it("omitted to_commit on an id-capable relay: an id-matched deploy-shaped entry that moved the repo -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: HEAD, recentDeploys: [relayEntry({ ...MOVED, deployId: "d1" })] });

    await recoverRollback(undefined);

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("is a deploy");
  });

  it("omitted to_commit on an id-capable relay: an id-matched entry not triggered by the panel -> interrupted", async () => {
    mockRelayWithHealth(
      { status: "ok", version: "0.6.0" },
      { commit: HEAD, recentDeploys: [rollbackEntry({ ...MOVED, deployId: "d1", triggeredBy: "mcp" })] },
    );

    await recoverRollback(undefined);

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("not by the panel");
  });

  it("omitted to_commit on an id-capable relay, commitAfter equals commitBefore (the repo did not move) -> interrupted", async () => {
    mockRelayWithHealth(
      { status: "ok", version: "0.6.0" },
      { commit: HEAD, recentDeploys: [rollbackEntry({ commitBefore: HEAD, commitAfter: HEAD, deployId: "d1" })] },
    );

    await recoverRollback(undefined);

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("the repo did not move");
  });

  it("omitted to_commit on an id-capable relay, entry records no commitBefore -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: HEAD, recentDeploys: [rollbackEntry({ commitAfter: HEAD, deployId: "d1" })] });

    await recoverRollback(undefined);

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("records no commit before");
  });

  it("omitted to_commit on an id-capable relay, id-matched entry failed or off HEAD -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: HEAD, recentDeploys: [rollbackEntry({ ...MOVED, deployId: "d1", status: "failed" })] });
    await recoverRollback(undefined);
    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");

    mockRelayWithHealth({ status: "ok", version: "0.6.0" }, { commit: "0123456", recentDeploys: [rollbackEntry({ ...MOVED, deployId: "d1" })] });
    await recoverRollback(undefined);
    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
  });

  it("omitted to_commit on a relay that is NOT id-capable stays unprovable, even with a lone rollback entry that moved the repo", async () => {
    mockRelayWithHealth({ status: "ok", version: "0.5.0" }, { commit: HEAD, recentDeploys: [rollbackEntry(MOVED)] });

    await recoverRollback(undefined);

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("does not record deploy ids");
  });

  // Realistic sha shapes: the relay records `git rev-parse HEAD` (40 chars) as
  // commitAfter, app.commit is the short HEAD, the request may carry either.
  const FULL = "abc1234" + "d".repeat(33);
  it("realistic sha shapes: relay commitAfter full, app.commit short, requested short or full -> success", async () => {
    for (const requested of ["abc1234", FULL, "ABC1234D"]) {
      mDeployUpdate.mockClear();
      mockRelayWithHealth({ status: "ok" }, { commit: "abc1234", recentDeploys: [rollbackEntry({ commitAfter: FULL })] });

      await recoverRollback(requested);

      expect(lastCall(mDeployUpdate).data.status).toBe("success");
    }
  });

  it("realistic sha shapes: a requested sha that differs after the shared prefix is not a match -> interrupted", async () => {
    mockRelayWithHealth({ status: "ok" }, { commit: "abc1234", recentDeploys: [rollbackEntry({ commitAfter: FULL })] });

    await recoverRollback("abc1234" + "e".repeat(33));

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("not on the requested commit");
  });

  it("id-capable relay (ids in history only): a lone entry with no id -> interrupted", async () => {
    mockRelayWithHealth(
      { status: "ok" },
      { commit: HEAD, recentDeploys: [rollbackEntry(), rollbackEntry({ deployId: "old", createdAt: new Date(DEPLOY_START.getTime() - 60_000).toISOString() })] },
    );

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
  });

  it("a later panel row of the app -> interrupted, naming that row, on any relay", async () => {
    mDeployFindFirst.mockResolvedValue({ id: "later" });
    mockRelayWithHealth({ status: "ok", version: "0.5.0" }, { commit: HEAD, recentDeploys: [rollbackEntry()] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("later");
  });

  it("kind rollback whose start time cannot be read -> interrupted (fail closed)", async () => {
    mDeployFindUnique.mockResolvedValue({ log: "[]", createdAt: null });
    mockRelayWithHealth({ status: "ok", version: "0.5.0" }, { commit: HEAD, recentDeploys: [rollbackEntry()] });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("start time could not be read");
  });

  it("kind rollback ends interrupted (fail closed) when the app lookup at the relay throws", async () => {
    mRelay.mockImplementation(async ({ path }: { path: string }) => {
      if (path === "/api/health") return { status: "ok", version: "0.6.0" };
      throw new Error("relay down");
    });

    await recoverRollback();

    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(lastOutput()).toContain("relay unreachable or app lookup failed");
  });
});

// A finalize and a recovery can land on the same row at once: in-process the
// streamed done/finalize path (a stream `done` event that races a read
// error) can settle the row while recovery's health gate polls for up to
// ~60s; a rollback route or the periodic stuck-sweep can too, but only as
// defence in depth (another process, or a registry gap). Every verdict is
// therefore written with `updateMany` scoped to `status: "running"`; when
// the row is no longer running the count is 0 and NOTHING else may be
// written: neither the Deploy row (no plain `update` fallback) nor the App
// row. The health probe still runs (it only reads); the guard is at write
// time.
describe("recoverBrokenDeploy: a row settled by another writer is never rewritten", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the compare-and-set default per test (the count-0 overrides below
    // would otherwise leak past vi.clearAllMocks, which clears calls but not
    // the implementation).
    mDeployUpdate.mockResolvedValue({ count: 1 });
    mDeployFindUnique.mockResolvedValue({ log: null, createdAt: DEPLOY_START });
    mDeployFindFirst.mockResolvedValue(null);
    mockTargetReached();
  });

  it("writes the verdict with updateMany scoped to status=running, and touches the App row when the row was still running", async () => {
    mGate.mockResolvedValue({ healthy: true });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(mDeployUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "d1", status: "running" } }),
    );
    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    expect(mAppUpdate).toHaveBeenCalledOnce();
  });

  it("a compare-and-set write that itself rejects is still treated as settled: the App row update runs and no plain deploy.update fallback does", async () => {
    mGate.mockResolvedValue({ healthy: true });
    mockTargetReached(); // healthy verdict with the target proven -> success branch
    // A DB error ON the conditional write: no count is known, so the catch
    // assumes the write went through and recovery proceeds with its side
    // effects. Falling back to count 0 here would silently skip the App row
    // update even though nothing proved the row was settled by someone else.
    mDeployUpdate.mockRejectedValue(new Error("db hiccup"));

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(mDeployUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "d1", status: "running" } }),
    );
    // The healthy verdict still reaches the App card...
    expect(mAppUpdate).toHaveBeenCalledOnce();
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
    // ...and the rejected compare-and-set never becomes an unconditional
    // second write on the Deploy row.
    expect((prisma.deploy as any).update).not.toHaveBeenCalled();
  });

  it("a Deploy row already settled success: recovery writes neither the Deploy row nor the App row", async () => {
    mGate.mockResolvedValue({ healthy: true });
    // The compare-and-set misses: another writer settled the row while the
    // gate was polling, so the where-clause (status running) matches nothing.
    mDeployUpdate.mockResolvedValue({ count: 0 });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    // The conditional write was attempted (that is the guard)...
    expect(mDeployUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "d1", status: "running" } }),
    );
    // ...and once it came back 0, nothing else was written.
    expect((prisma.deploy as any).update).not.toHaveBeenCalled();
    expect(mAppUpdate).not.toHaveBeenCalled();
    expect(mAppUpdatePlain).not.toHaveBeenCalled();
  });

  it("a Deploy row already settled failed (unhealthy verdict): neither the Deploy row nor the App row is written", async () => {
    mGate.mockResolvedValue({ healthy: false, reason: "service web is restarting" });
    mDeployUpdate.mockResolvedValue({ count: 0 });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(mDeployUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "d1", status: "running" } }),
    );
    expect((prisma.deploy as any).update).not.toHaveBeenCalled();
    // The tempting side effect here is flipping the App card `unhealthy` for
    // a row that another writer had already settled, that must not happen.
    expect(mAppUpdate).not.toHaveBeenCalled();
    expect(mAppUpdatePlain).not.toHaveBeenCalled();
  });

  it("the skip is named in a log line", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mGate.mockResolvedValue({ healthy: true });
    mDeployUpdate.mockResolvedValue({ count: 0 });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(logSpy.mock.calls.map((c) => String(c[0])).some((s) => s.includes("d1") && s.includes("no longer running"))).toBe(true);
    logSpy.mockRestore();
  });

  it("an interrupted verdict on an already-settled row is skipped the same way", async () => {
    mGate.mockResolvedValue({ healthy: true });
    mockRelayDetail({ commit: HEAD, recentDeploys: [] }); // no proof -> interrupted branch
    mDeployUpdate.mockResolvedValue({ count: 0 });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(mDeployUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "d1", status: "running" } }),
    );
    expect(mAppUpdate).not.toHaveBeenCalled();
    expect(mAppUpdatePlain).not.toHaveBeenCalled();
  });

  it("a healthy-probe-but-rollback-verdict (failed write) on an already-settled row is skipped the same way", async () => {
    mDeployFindUnique.mockResolvedValue({
      log: JSON.stringify([{ name: "rollback: compose up", status: "success", durationMs: 300 }]),
      createdAt: DEPLOY_START,
    });
    mGate.mockResolvedValue({ healthy: true });
    mDeployUpdate.mockResolvedValue({ count: 0 });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(mDeployUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "d1", status: "running" } }),
    );
    expect(mAppUpdate).not.toHaveBeenCalled();
    expect(mAppUpdatePlain).not.toHaveBeenCalled();
  });
});

// recoverBrokenDeploy self-registers in the active-deploy registry
// (try/finally around its own body) independently of whatever the caller
// already did, so ANY caller gets the stuck-sweep exclusion for the full
// duration of its own health-check polling, not just callers that
// remembered to register beforehand. This is the REAL recoverBrokenDeploy
// (not a mock, unlike the route-level "active-deploy registration" tests
// in apps-rollback-route.test.ts / v1-api.test.ts, which stub
// recoverBrokenDeploy entirely and so cannot exercise this self-registration
// at all): it pins the register/finally-release pair directly against a
// controllable verifyDeployHealth, on both the resolve and the reject path.
// Deleting the try/finally around recoverBrokenDeployBody entirely (a
// mutant that survived the round-2 suite) would make the id vanish from the
// registry the instant recoverBrokenDeploy is called, defeating the
// stuck-sweep exclusion for its whole ~60s polling window; this test fails
// immediately on that mutant since the id would never be present at all.
describe("recoverBrokenDeploy: self-registration in the active-deploy registry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveDeploys();
    mDeployFindUnique.mockResolvedValue({ log: null });
  });

  it("is present while the health check is pending and absent after it resolves", async () => {
    let settleGate!: (v: { healthy: boolean }) => void;
    mGate.mockReturnValue(
      new Promise((resolve) => {
        settleGate = resolve;
      }),
    );

    const recoverPromise = recoverBrokenDeploy("d-resolve", "a1", "srv-a", "thd", "socket hang up");

    await vi.waitFor(() => expect(mGate).toHaveBeenCalledOnce());
    expect(isActiveDeploy("d-resolve")).toBe(true);

    settleGate({ healthy: true });
    await recoverPromise;

    expect(isActiveDeploy("d-resolve")).toBe(false);
  });

  it("is present while the health check is pending and absent after it rejects (the finally still runs)", async () => {
    let settleGate!: () => void;
    mGate.mockReturnValue(
      new Promise((_resolve, reject) => {
        settleGate = () => reject(new Error("relay unreachable"));
      }),
    );

    const recoverPromise = recoverBrokenDeploy("d-reject", "a1", "srv-a", "thd", "socket hang up");
    // deploy-recovery.ts's own async body doesn't catch a verifyDeployHealth
    // rejection, so recoverPromise itself rejects too; observe it here so
    // that isn't a test artifact (the ordering assertions below are what
    // this test actually pins).
    recoverPromise.catch(() => {});

    await vi.waitFor(() => expect(mGate).toHaveBeenCalledOnce());
    expect(isActiveDeploy("d-reject")).toBe(true);

    settleGate();
    await expect(recoverPromise).rejects.toThrow("relay unreachable");

    expect(isActiveDeploy("d-reject")).toBe(false);
  });
});

// AC2: a caller (e.g. one of the rollback routes) registers a deployId
// before handing it to recoverBrokenDeploy, which registers the SAME id
// again on its own. The refcount must keep the id active until BOTH
// registrations have released, in either release order — this is what
// makes the routes' plain unconditional try/finally safe without a
// `recovering` flag: the caller's own release (its finally running once
// the handoff is dispatched) must not remove recoverBrokenDeploy's still-
// pending hold on the same id.
describe("nested register/release: a caller's own hold and recoverBrokenDeploy's self-registration are independent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveDeploys();
    mDeployFindUnique.mockResolvedValue({ log: null });
  });

  it("keeps the id active after the caller releases its own hold, until recoverBrokenDeploy releases its own", async () => {
    let settleGate!: (v: { healthy: boolean }) => void;
    mGate.mockReturnValue(
      new Promise((resolve) => {
        settleGate = resolve;
      }),
    );

    // Simulates a route registering before the handoff (apps.ts/v1.ts).
    registerActiveDeploy("nested-1");
    expect(isActiveDeploy("nested-1")).toBe(true);

    // Fire-and-forget, exactly like apps.ts/v1.ts: the caller does not
    // await recoverBrokenDeploy before releasing its own hold, it releases
    // in the SAME synchronous turn as the hand-off (its own finally running
    // right after the call, not after any await). Asserting and releasing
    // here — immediately after the call, before the vi.waitFor below —
    // pins that real ordering. Moving this block after vi.waitFor would
    // hide a regression where recoverBrokenDeploy's own registerActiveDeploy
    // call stops being the first (synchronous) statement in its body: an
    // await inserted ahead of it lets the caller's release run before
    // recoverBrokenDeploy's own registration ever lands, so the id would
    // briefly carry ZERO holds while recovery is still genuinely in flight
    // — a window vi.waitFor's own awaiting would paper over.
    const recoverPromise = recoverBrokenDeploy("nested-1", "a1", "srv-a", "thd", "socket hang up");
    // Both the caller's own registration and recoverBrokenDeploy's own are
    // held at this point.
    expect(getActiveDeployRefCount("nested-1")).toBe(2);

    // The caller's own finally runs (route handler returning its HTTP
    // response) while recoverBrokenDeploy is still polling health.
    releaseActiveDeploy("nested-1");
    expect(isActiveDeploy("nested-1")).toBe(true); // recoverBrokenDeploy's own hold keeps it registered

    await vi.waitFor(() => expect(mGate).toHaveBeenCalledOnce());

    settleGate({ healthy: true });
    await recoverPromise;

    expect(isActiveDeploy("nested-1")).toBe(false);
  });
});

// AC4: releaseActiveDeploy must never push a refcount negative (a stray
// double release must not corrupt bookkeeping for some OTHER, unrelated
// registration that happens to reuse the same id later), and a forgotten
// release must be visible as a nonzero refcount rather than silently
// vanishing.
describe("releaseActiveDeploy: double release and a missing release", () => {
  beforeEach(() => {
    clearActiveDeploys();
  });

  it("a double release does not go negative, and a later unrelated registration for the same id is unaffected", () => {
    registerActiveDeploy("leak-1");
    registerActiveDeploy("leak-1"); // a second, independent hold
    expect(getActiveDeployRefCount("leak-1")).toBe(2);

    releaseActiveDeploy("leak-1");
    releaseActiveDeploy("leak-1");
    releaseActiveDeploy("leak-1"); // one release beyond what was ever registered
    expect(getActiveDeployRefCount("leak-1")).toBe(0);
    expect(isActiveDeploy("leak-1")).toBe(false);

    registerActiveDeploy("leak-1");
    expect(getActiveDeployRefCount("leak-1")).toBe(1);
  });

  it("a missing release is visible as a nonzero refcount instead of silently disappearing", () => {
    registerActiveDeploy("leak-2");
    registerActiveDeploy("leak-2");
    releaseActiveDeploy("leak-2"); // only one of the two holds is ever released

    expect(getActiveDeployRefCount("leak-2")).toBe(1);
    expect(isActiveDeploy("leak-2")).toBe(true);
  });
});

// The App-card write that follows a settled verdict must not clobber the card
// of a NEWER deploy of the same app: recovery polls health for up to ~60s, and
// a deploy dispatched inside that window (routes/apps.ts, routes/v1.ts or the
// scheduler, which write `deploying` on the App row at dispatch) owns the card
// by the time recovery gets there. All four card-writing branches therefore go
// through one guarded updateMany (settleRecoveredAppCard in deploy-recovery.ts)
// whose where clause carries a `deploys: { none: ... }` relation filter, so the
// check and the write are the same statement and a dispatch landing in between
// still wins (count 0).
//
// Guard rule, per input combination:
// - start time readable: none of the app's OTHER Deploy rows has `createdAt`
//   after this row's start and counts by its `kind`: a `deploy` row keeps the
//   card in any status (one that already FINISHED included), a `rollback` row
//   keeps it once it is no longer `running` (it has written, or is about to
//   write, the card itself; a running one overwrites the card when it finalizes), a `refused` row (a
//   scheduled deploy refused before dispatch) never does;
//   `id: { not: deployId }` excludes this row itself, so the bound is
//   about "newer", not about "exists".
// - start time unreadable (the deploy read failed, the column is null, or the
//   row came back without the field): the weaker fallback, no OTHER Deploy row
//   of this app is `running`. An older still-running sibling blocks the write;
//   an older finished one does not, because nothing proves it is not this
//   deploy's own verdict that belongs on the card.
// Precedence: a settled-row skip (settleRecoveredDeploy) comes first and writes
// no card at all, so every case here runs with the compare-and-set returning
// count 1. Within the card write, the guard is the only condition: count 0 logs
// the rule and writes nothing else (no plain App write, no second Deploy
// write). An unreadable start time also fails the target check, which is why
// the fallback guard appears on the healthy-after-rollback, target-not-reached
// and unhealthy branches: the success branch is unreachable in that shape.
describe("recoverBrokenDeploy: the App card write is guarded against a newer deploy of the app", () => {
  const ROLLBACK_STEP = [{ name: "rollback: compose up", status: "success", durationMs: 300 }];

  const guardedWhere = {
    id: "a1",
    deploys: {
      none: {
        id: { not: "d1" },
        createdAt: { gt: DEPLOY_START },
        kind: { not: "refused" },
        NOT: { kind: "rollback", status: "running" },
      },
    },
  };
  const fallbackWhere = {
    id: "a1",
    deploys: { none: { id: { not: "d1" }, status: "running" } },
  };

  type CardBranch = {
    name: string;
    /** The verdict this branch writes to the Deploy row. */
    deployStatus: string;
    /** The card data the branch must hand to the guarded write (unchanged by the guard). */
    cardData: Record<string, unknown>;
    hasLastDeployAt: boolean;
    /** startedAt null = the row's start time could not be read. */
    setup: (startedAt: Date | null) => void;
    /** Reachable with an unreadable start time (see the precedence note above). */
    fallback: boolean;
  };

  const withStart = <T extends object>(row: T, startedAt: Date | null) =>
    startedAt === null ? row : { ...row, createdAt: startedAt };

  const BRANCHES: CardBranch[] = [
    {
      name: "healthy probe over a log that already shows a rollback",
      deployStatus: "failed",
      cardData: { status: "healthy", lastDeployAt: expect.any(Date) },
      hasLastDeployAt: true,
      fallback: true,
      setup: (startedAt) => {
        mDeployFindUnique.mockResolvedValue(withStart({ log: JSON.stringify(ROLLBACK_STEP) }, startedAt));
        mGate.mockResolvedValue({ healthy: true });
      },
    },
    {
      name: "healthy probe whose target was not reached",
      deployStatus: "interrupted",
      cardData: { status: "healthy" },
      hasLastDeployAt: false,
      fallback: true,
      setup: (startedAt) => {
        mDeployFindUnique.mockResolvedValue(withStart({ log: null }, startedAt));
        mGate.mockResolvedValue({ healthy: true });
        mockRelayDetail({ commit: HEAD, recentDeploys: [] }); // healthy, no proof -> interrupted
      },
    },
    {
      name: "verified healthy with the relay's proof (success)",
      deployStatus: "success",
      cardData: { status: "healthy", lastDeployAt: expect.any(Date) },
      hasLastDeployAt: true,
      fallback: false,
      setup: (startedAt) => {
        mDeployFindUnique.mockResolvedValue(withStart({ log: null }, startedAt));
        mGate.mockResolvedValue({ healthy: true });
        mockTargetReached();
      },
    },
    {
      name: "unhealthy probe",
      deployStatus: "failed",
      cardData: { status: "unhealthy" },
      hasLastDeployAt: false,
      fallback: true,
      setup: (startedAt) => {
        mDeployFindUnique.mockResolvedValue(withStart({ log: null }, startedAt));
        mGate.mockResolvedValue({ healthy: false, reason: "service web is restarting" });
      },
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    // Pin both conditional writes per test: a count-0 or rejecting override
    // below would otherwise leak past vi.clearAllMocks, which clears calls but
    // not implementations.
    mDeployUpdate.mockResolvedValue({ count: 1 });
    mAppUpdate.mockResolvedValue({ count: 1 });
    mDeployFindFirst.mockResolvedValue(null);
    mockTargetReached();
  });

  for (const branch of BRANCHES) {
    it(`${branch.name}: the card write is an updateMany whose where carries this deploy's id and start time as the newer-deploy guard, with the branch's data unchanged`, async () => {
      branch.setup(DEPLOY_START);

      await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

      // The verdict landed (count 1 = this row was still running), so the card
      // write was reached.
      expect(lastCall(mDeployUpdate).data.status).toBe(branch.deployStatus);
      expect(mAppUpdate).toHaveBeenCalledOnce();
      expect(lastCall(mAppUpdate).where).toEqual(guardedWhere);
      expect(lastCall(mAppUpdate).data).toEqual(branch.cardData);
      expect(lastCall(mAppUpdate).data.lastDeployAt instanceof Date).toBe(branch.hasLastDeployAt);
      // The unguarded plain App write is gone from this branch.
      expect(mAppUpdatePlain).not.toHaveBeenCalled();
    });

    it(`${branch.name}: count 0 (the app has a newer deploy) leaves the card alone, logs the rule, and writes nothing else`, async () => {
      branch.setup(DEPLOY_START);
      mAppUpdate.mockResolvedValue({ count: 0 });
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

      const logged = logSpy.mock.calls.map((c) => String(c[0]));
      logSpy.mockRestore();

      expect(mAppUpdate).toHaveBeenCalledOnce();
      expect(logged.some((s) => s.includes("newer-deploy rule") && s.includes("d1") && s.includes(DEPLOY_START.toISOString()))).toBe(
        true,
      );
      // Nothing else is written: no unguarded App write, no fallback Deploy
      // write, and the verdict compare-and-set is still the only Deploy write.
      expect(mAppUpdatePlain).not.toHaveBeenCalled();
      expect((prisma.deploy as any).update).not.toHaveBeenCalled();
      expect(mDeployUpdate).toHaveBeenCalledOnce();
    });
  }

  for (const branch of BRANCHES.filter((b) => b.fallback)) {
    it(`${branch.name}: an unreadable start time switches the guard to "no other running deploy" of the app`, async () => {
      branch.setup(null);

      await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

      expect(mAppUpdate).toHaveBeenCalledOnce();
      expect(lastCall(mAppUpdate).where).toEqual(fallbackWhere);
      expect(lastCall(mAppUpdate).data).toEqual(branch.cardData);
      expect(lastCall(mAppUpdate).data.lastDeployAt instanceof Date).toBe(branch.hasLastDeployAt);
      expect(mAppUpdatePlain).not.toHaveBeenCalled();
    });
  }

  it("a Deploy row whose createdAt comes back null is unreadable too, and an unreadable start time never reaches the success branch", async () => {
    mDeployFindUnique.mockResolvedValue({ log: null, createdAt: null });
    mGate.mockResolvedValue({ healthy: true });
    mockTargetReached(); // the relay would prove the target, but the check cannot run without a start time

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    // Fail closed on the verdict: interrupted, not success...
    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    // ...so the card write is the interrupted branch's, with no lastDeployAt,
    // under the fallback guard.
    expect(lastCall(mAppUpdate).where).toEqual(fallbackWhere);
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
  });

  it("the fallback guard also skips the card when the app has another deploy still running, and logs that rule", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mDeployFindUnique.mockResolvedValue({ log: null });
    mGate.mockResolvedValue({ healthy: false, reason: "service web is restarting" });
    mAppUpdate.mockResolvedValue({ count: 0 });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    const logged = logSpy.mock.calls.map((c) => String(c[0]));
    logSpy.mockRestore();

    expect(lastCall(mAppUpdate).where).toEqual(fallbackWhere);
    expect(logged.some((s) => s.includes("newer-deploy rule") && s.includes("still running"))).toBe(true);
    expect(mAppUpdatePlain).not.toHaveBeenCalled();
    expect(mDeployUpdate).toHaveBeenCalledOnce();
  });

  // A fake App write that reads the guard's relation filter the way the DB
  // does: the write lands only when no OTHER Deploy row of the app satisfies
  // the filter's inner predicate. This turns the guard's boundaries (a newer
  // row that already finished, a row in the same millisecond, the fallback's
  // status) into behaviour under test rather than only a query shape.
  // Rows without a `kind` are `deploy` rows, the column's default.
  const fakeGuardedCardWrite = (deployRows: Array<{ id: string; status: string; createdAt: Date; kind?: string }>) => {
    const applied: Array<Record<string, unknown>> = [];
    const impl = vi.fn(async (args: any) => {
      const none = args.where.deploys.none as {
        id?: { not?: string };
        status?: string;
        kind?: { not?: string };
        NOT?: { kind?: string; status?: string };
        createdAt?: { gt?: Date };
      };
      const blocks = deployRows.some((d) => {
        const kind = d.kind ?? "deploy";
        return (
          d.id !== none.id?.not &&
          (none.createdAt?.gt === undefined || d.createdAt.getTime() > none.createdAt.gt.getTime()) &&
          (none.status === undefined || d.status === none.status) &&
          (none.kind?.not === undefined || kind !== none.kind.not) &&
          // Prisma's NOT with several fields negates their conjunction.
          (none.NOT === undefined ||
            !((none.NOT.kind === undefined || kind === none.NOT.kind) &&
              (none.NOT.status === undefined || d.status === none.NOT.status)))
        );
      });
      if (!blocks) applied.push(args.data);
      return { count: blocks ? 0 : 1 };
    });
    return { impl, applied };
  };

  const LATER = new Date(DEPLOY_START.getTime() + 90_000);
  const EARLIER = new Date(DEPLOY_START.getTime() - 90_000);

  it("a newer deploy of the app that FINISHED before recovery wrote its verdict keeps the card (the guard carries no status)", async () => {
    const fake = fakeGuardedCardWrite([
      { id: "d1", status: "running", createdAt: DEPLOY_START },
      { id: "d-newer", status: "success", createdAt: LATER },
    ]);
    mAppUpdate.mockImplementation(fake.impl);
    mDeployFindUnique.mockResolvedValue({ log: null, createdAt: DEPLOY_START });
    mGate.mockResolvedValue({ healthy: true });
    mockTargetReached();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");
    const logged = logSpy.mock.calls.map((c) => String(c[0]));
    logSpy.mockRestore();

    expect(mAppUpdate).toHaveBeenCalledOnce();
    expect(fake.applied).toEqual([]);
    expect(logged.some((s) => s.includes("newer-deploy rule") && s.includes(DEPLOY_START.toISOString()))).toBe(true);
    expect(mAppUpdatePlain).not.toHaveBeenCalled();
    // The Deploy row still gets this deploy's verdict; only the card is spared.
    expect(lastCall(mDeployUpdate).data.status).toBe("success");
  });

  it("only older finished rows of the app: no newer deploy, the card write lands", async () => {
    const fake = fakeGuardedCardWrite([
      { id: "d1", status: "running", createdAt: DEPLOY_START },
      { id: "d-older", status: "failed", createdAt: EARLIER },
    ]);
    mAppUpdate.mockImplementation(fake.impl);
    mDeployFindUnique.mockResolvedValue({ log: null, createdAt: DEPLOY_START });
    mGate.mockResolvedValue({ healthy: true });
    mockTargetReached();

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(fake.applied).toEqual([{ status: "healthy", lastDeployAt: expect.any(Date) }]);
    expect(mAppUpdatePlain).not.toHaveBeenCalled();
  });

  it("a Deploy row of the app created in the SAME millisecond as this one is not a newer deploy", async () => {
    // The bound is strict: a row created at the same instant as this one is
    // not created after it, so it is not a newer deploy and the card still
    // gets this deploy's verdict. `id: { not: deployId }` keeps this row
    // itself out of the filter, so widening `gt` to `gte` cannot silently turn
    // "this deploy exists" into "a newer deploy exists".
    const fake = fakeGuardedCardWrite([
      { id: "d1", status: "running", createdAt: DEPLOY_START },
      { id: "d-tie", status: "running", createdAt: new Date(DEPLOY_START.getTime()) },
    ]);
    mAppUpdate.mockImplementation(fake.impl);
    mDeployFindUnique.mockResolvedValue({ log: null, createdAt: DEPLOY_START });
    mGate.mockResolvedValue({ healthy: true });
    mockTargetReached();

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(fake.applied).toEqual([{ status: "healthy", lastDeployAt: expect.any(Date) }]);
  });

  it("fallback rule over real rows: an older sibling deploy that is STILL RUNNING blocks the card", async () => {
    const fake = fakeGuardedCardWrite([
      { id: "d1", status: "running", createdAt: DEPLOY_START },
      { id: "d-sibling", status: "running", createdAt: EARLIER },
    ]);
    mAppUpdate.mockImplementation(fake.impl);
    mDeployFindUnique.mockResolvedValue({ log: null }); // start time unreadable -> fallback guard
    mGate.mockResolvedValue({ healthy: false, reason: "service web is restarting" });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");
    const logged = logSpy.mock.calls.map((c) => String(c[0]));
    logSpy.mockRestore();

    expect(lastCall(mAppUpdate).where).toEqual(fallbackWhere);
    expect(fake.applied).toEqual([]);
    expect(logged.some((s) => s.includes("newer-deploy rule") && s.includes("still running"))).toBe(true);
  });

  it("fallback rule over real rows: an older sibling deploy that already finished does not block it", async () => {
    const fake = fakeGuardedCardWrite([
      { id: "d1", status: "running", createdAt: DEPLOY_START },
      { id: "d-sibling", status: "success", createdAt: EARLIER },
    ]);
    mAppUpdate.mockImplementation(fake.impl);
    mDeployFindUnique.mockResolvedValue({ log: null }); // start time unreadable -> fallback guard
    mGate.mockResolvedValue({ healthy: false, reason: "service web is restarting" });

    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

    expect(fake.applied).toEqual([{ status: "unhealthy" }]);
  });

  // A finished rollback row has written, or is about to write, the card itself (rollback-app-status.ts),
  // so a deploy that recovery settles AFTER it must not overwrite that card. A
  // rollback row that is still `running` has not, and writes the card when it
  // finalizes, so it does not protect anything and the dropped deploy's card is
  // corrected now. Refused scheduler rows never dispatched.
  it("a newer FINISHED ROLLBACK row of the app keeps the card: recovery writes no App card at all and logs the rule", async () => {
    const fake = fakeGuardedCardWrite([
      { id: "d1", status: "running", createdAt: DEPLOY_START },
      // A rollback row, finished before recovery got here (the rollback has
      // written, or is about to write, the card itself).
      { id: "d-rollback", status: "rolled_back", createdAt: LATER, kind: "rollback" },
    ]);
    mAppUpdate.mockImplementation(fake.impl);
    mDeployFindUnique.mockResolvedValue({ log: null, createdAt: DEPLOY_START });
    mGate.mockResolvedValue({ healthy: true });
    mockRelayDetail({ commit: HEAD, recentDeploys: [] }); // healthy, no proof -> interrupted

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");
    const logged = logSpy.mock.calls.map((c) => String(c[0]));
    logSpy.mockRestore();

    // The guarded write was attempted once, with the start-time filter (the
    // row's start time was readable), and the guard returned count 0 because
    // the rollback row is newer.
    expect(mAppUpdate).toHaveBeenCalledOnce();
    expect(lastCall(mAppUpdate).where).toEqual(guardedWhere);
    // No App card at all: nothing applied beyond the guarded call, and no
    // unguarded `app.update` behind it.
    expect(fake.applied).toEqual([]);
    expect(mAppUpdatePlain).not.toHaveBeenCalled();
    // No second Deploy write either: the verdict lands on its own row only.
    expect((prisma.deploy as any).update).not.toHaveBeenCalled();
    expect(mDeployUpdate).toHaveBeenCalledOnce();
    expect(lastCall(mDeployUpdate).data.status).toBe("interrupted");
    expect(
      logged.some((s) => s.includes("newer-deploy rule") && s.includes("d1") && s.includes(DEPLOY_START.toISOString())),
    ).toBe(true);
  });

  // The newer row's kind and state against each of the four card-writing call
  // sites (the branches above): the same table drives every site, so a site
  // that stopped going through the kind-aware guard fails in its own row.
  type NewerRow = { name: string; row: { id: string; status: string; createdAt: Date; kind?: string }; blocks: boolean };
  const NEWER_ROWS: NewerRow[] = [
    { name: "a newer real deploy that is still running", row: { id: "n", status: "running", createdAt: LATER, kind: "deploy" }, blocks: true },
    { name: "a newer real deploy that finished (success)", row: { id: "n", status: "success", createdAt: LATER, kind: "deploy" }, blocks: true },
    { name: "a newer real deploy that finished (failed)", row: { id: "n", status: "failed", createdAt: LATER, kind: "deploy" }, blocks: true },
    { name: "a newer rollback that is still running", row: { id: "n", status: "running", createdAt: LATER, kind: "rollback" }, blocks: false },
    { name: "a newer rollback that finished (rolled_back)", row: { id: "n", status: "rolled_back", createdAt: LATER, kind: "rollback" }, blocks: true },
    { name: "a newer rollback that finished (failed)", row: { id: "n", status: "failed", createdAt: LATER, kind: "rollback" }, blocks: true },
    { name: "a newer rollback that finished (interrupted)", row: { id: "n", status: "interrupted", createdAt: LATER, kind: "rollback" }, blocks: true },
    { name: "a newer rollback that finished (success)", row: { id: "n", status: "success", createdAt: LATER, kind: "rollback" }, blocks: true },
    { name: "a newer refused scheduled row", row: { id: "n", status: "failed", createdAt: LATER, kind: "refused" }, blocks: false },
    { name: "a newer refused scheduled row still marked running", row: { id: "n", status: "running", createdAt: LATER, kind: "refused" }, blocks: false },
    { name: "a newer row of a kind this code does not know", row: { id: "n", status: "failed", createdAt: LATER, kind: "future-kind" }, blocks: true },
    { name: "a newer row without a kind (the column default is deploy)", row: { id: "n", status: "failed", createdAt: LATER }, blocks: true },
  ];

  for (const branch of BRANCHES) {
    for (const newer of NEWER_ROWS) {
      it(`${branch.name}: ${newer.name} ${newer.blocks ? "keeps" : "does not keep"} the card`, async () => {
        const fake = fakeGuardedCardWrite([{ id: "d1", status: "running", createdAt: DEPLOY_START }, newer.row]);
        mAppUpdate.mockImplementation(fake.impl);
        branch.setup(DEPLOY_START);
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

        await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

        const logged = logSpy.mock.calls.map((c) => String(c[0]));
        logSpy.mockRestore();
        expect(mAppUpdate).toHaveBeenCalledOnce();
        expect(lastCall(mAppUpdate).where).toEqual(guardedWhere);
        if (newer.blocks) {
          expect(fake.applied).toEqual([]);
          expect(logged.some((s) => s.includes("newer-deploy rule"))).toBe(true);
        } else {
          expect(fake.applied).toEqual([branch.cardData]);
          expect(logged.some((s) => s.includes("newer-deploy rule"))).toBe(false);
        }
        expect(mAppUpdatePlain).not.toHaveBeenCalled();
        // The verdict lands on this row either way.
        expect(lastCall(mDeployUpdate).data.status).toBe(branch.deployStatus);
      });
    }

    it(`${branch.name}: no newer row at all (only older ones) writes the card`, async () => {
      const fake = fakeGuardedCardWrite([
        { id: "d1", status: "running", createdAt: DEPLOY_START },
        { id: "o1", status: "failed", createdAt: EARLIER, kind: "deploy" },
        { id: "o2", status: "rolled_back", createdAt: EARLIER, kind: "rollback" },
      ]);
      mAppUpdate.mockImplementation(fake.impl);
      branch.setup(DEPLOY_START);

      await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

      expect(fake.applied).toEqual([branch.cardData]);
    });

    it(`${branch.name}: a refused row between two blocking rows changes nothing (a later real deploy still wins)`, async () => {
      const fake = fakeGuardedCardWrite([
        { id: "d1", status: "running", createdAt: DEPLOY_START },
        { id: "refused", status: "failed", createdAt: LATER, kind: "refused" },
        { id: "later-deploy", status: "running", createdAt: new Date(LATER.getTime() + 1_000), kind: "deploy" },
      ]);
      mAppUpdate.mockImplementation(fake.impl);
      branch.setup(DEPLOY_START);

      await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");

      expect(fake.applied).toEqual([]);
    });
  }

  it("the unreadable-start-time fallback is unchanged by the kind: a running sibling blocks whatever its kind", async () => {
    for (const kind of ["deploy", "rollback", "refused"]) {
      vi.clearAllMocks();
      mDeployUpdate.mockResolvedValue({ count: 1 });
      mDeployFindFirst.mockResolvedValue(null);
      mockTargetReached();
      const fake = fakeGuardedCardWrite([
        { id: "d1", status: "running", createdAt: DEPLOY_START },
        { id: "sibling", status: "running", createdAt: EARLIER, kind },
      ]);
      mAppUpdate.mockImplementation(fake.impl);
      mDeployFindUnique.mockResolvedValue({ log: null }); // start time unreadable
      mGate.mockResolvedValue({ healthy: false, reason: "service web is restarting" });
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      await recoverBrokenDeploy("d1", "a1", "srv-a", "thd", "socket hang up");
      logSpy.mockRestore();

      expect(lastCall(mAppUpdate).where).toEqual(fallbackWhere);
      expect(fake.applied, `kind ${kind}`).toEqual([]);
    }
  });
});
