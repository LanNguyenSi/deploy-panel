import { describe, expect, it, vi, beforeEach } from "vitest";

// Focused on the NEW pre-deploy gate wired into streamDeploy(): provisioning
// panel-managed secrets into the relay's .env before compose runs, and
// hard-blocking the deploy (never reaching the relay's /deploy endpoint) when
// a declared-required env key still resolves empty afterwards. The SSE/JSON
// event-handling behavior of streamDeploy is exercised by
// apps-name-validation.test.ts / v1-api.test.ts at the route level (which
// mock streamDeploy itself) — this file is the one place the real function
// runs, scoped to the gate.

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    app: { findUnique: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    deploy: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn().mockResolvedValue({}) },
  },
}));

vi.mock("../src/lib/provision-secrets.js", () => ({
  provisionAndCheckAppSecrets: vi.fn(),
}));

vi.mock("../src/lib/deploy-recovery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/deploy-recovery.js")>();
  return {
    ...actual,
    // Only recoverBrokenDeploy is stubbed; the active-deploy registry and
    // readExistingSteps are kept real (via spread). recoverBrokenDeploy is
    // a plain async function in production (never throws synchronously),
    // so streamDeploy calls it directly without a Promise.resolve()
    // wrapper. The mock must resolve a real promise to match: a bare
    // vi.fn() returns undefined, and undefined.catch(...) would throw in
    // streamDeploy's catch block.
    recoverBrokenDeploy: vi.fn().mockResolvedValue(undefined),
  };
});

// finalizeDeploy (invoked once streamDeploy gets past the gate and the relay
// deploy call succeeds) runs the post-deploy health gate — mock it out so
// this file stays hermetic and scoped to the pre-deploy provisioning gate.
vi.mock("../src/lib/post-deploy-gate.js", () => ({
  verifyDeployHealth: vi.fn().mockResolvedValue({ healthy: true }),
}));

import { prisma } from "../src/lib/prisma.js";
import { provisionAndCheckAppSecrets } from "../src/lib/provision-secrets.js";
import { recoverBrokenDeploy } from "../src/lib/deploy-recovery.js";
import { RelayError } from "../src/lib/relay.js";
import { sealRelayToken } from "../src/lib/relay-token.js";
import { __resetSecretCryptoStateForTests } from "../src/lib/secret-crypto.js";
import { streamDeploy } from "../src/lib/stream-deploy.js";
import { blockedDeployLogSteps, blockedPreflightSteps, isBlockedDeployLog, normalizeDeployLog } from "../src/lib/deploy-log.js";

const mAppFindUnique = (prisma.app as any).findUnique as ReturnType<typeof vi.fn>;
const mAppUpdate = (prisma.app as any).update as ReturnType<typeof vi.fn>;
const mDeployUpdate = (prisma.deploy as any).update as ReturnType<typeof vi.fn>;
const mDeployFindMany = (prisma.deploy as any).findMany as ReturnType<typeof vi.fn>;
const mDeployFindFirst = (prisma.deploy as any).findFirst as ReturnType<typeof vi.fn>;
const mProvision = provisionAndCheckAppSecrets as unknown as ReturnType<typeof vi.fn>;

const lastCall = (m: ReturnType<typeof vi.fn>) => m.mock.calls[m.mock.calls.length - 1][0];

const failureLog = (): string => JSON.stringify([{ name: "deploy", status: "failure", durationMs: 0, output: "boom" }]);
const baseOpts = {
  serverId: "srv-a",
  deployId: "d1",
  appId: "app-1",
  appName: "thd",
  relayUrl: "http://relay.example",
  relayToken: null,
  body: {},
};

describe("streamDeploy — pre-deploy secret provisioning + required-env gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppFindUnique.mockResolvedValue({ requiredEnvKeys: ["METRICS_API_TOKEN"] });
  });

  it("blocks the deploy BEFORE calling the relay when a required key is still missing after provisioning", async () => {
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: ["METRICS_API_TOKEN"] });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    // nothing was deployed: the app keeps the status it had before the dispatch
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1)).toMatchObject({ name: "env-preflight", kind: "preflight-check", status: "failure" });
    // Only a relay refusal as busy is stored as `refused`.
    expect(lastCall(mDeployUpdate).data).not.toHaveProperty("kind");
    expect(steps.at(-1).output).toContain("METRICS_API_TOKEN");
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it("blocks a server stored as a device before any request to its relay", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await streamDeploy({ ...baseOpts, relayRole: "metrics", previousStatus: "healthy" });

    expect(fetchSpy).not.toHaveBeenCalled();
    // provisioning writes to the relay too
    expect(mProvision).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
    expect(JSON.parse(lastCall(mDeployUpdate).data.log).at(-1)).toMatchObject({
      name: "server-role",
      kind: "preflight-check",
      status: "failure",
      output: expect.stringContaining("metrics_only"),
    });
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("env block without a captured previous status: falls back to the last non-blocked finished deploy", async () => {
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: ["METRICS_API_TOKEN"] });
    mDeployFindMany.mockResolvedValue([
      { status: "failed", log: JSON.stringify([{ name: "x", kind: "preflight-check", status: "failure" }]) },
      { status: "success", log: "[]" },
    ]);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await streamDeploy({ ...baseOpts, previousStatus: undefined });

    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    fetchSpy.mockRestore();
  });

  it("proceeds to call the relay's deploy endpoint once provisioning leaves nothing missing", async () => {
    mProvision.mockResolvedValue({ provisionedKeys: ["METRICS_API_TOKEN"], wrote: true, missing: [] });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ result: { success: true, steps: [] } }), { status: 200, headers: { "content-type": "application/json" } }));

    await streamDeploy(baseOpts);

    expect(fetchSpy).toHaveBeenCalledWith(
      "http://relay.example/api/apps/thd/deploy?stream=true",
      expect.objectContaining({ method: "POST" }),
    );

    fetchSpy.mockRestore();
  });

  it("passes requiredEnvKeys from the app row into provisioning, defaulting to [] when the app has none declared", async () => {
    mAppFindUnique.mockResolvedValue({ requiredEnvKeys: [] });
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ result: { success: true, steps: [] } }), { status: 200, headers: { "content-type": "application/json" } }));

    await streamDeploy(baseOpts);

    expect(mProvision).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv-a", appId: "app-1", appName: "thd", requiredKeys: [] }),
    );

    fetchSpy.mockRestore();
  });

  it("records which panel-managed secrets were (re)provisioned by key name only, never a value", async () => {
    mProvision.mockResolvedValue({ provisionedKeys: ["METRICS_API_TOKEN"], wrote: true, missing: [] });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ result: { success: true, steps: [] } }), { status: 200, headers: { "content-type": "application/json" } }));

    await streamDeploy(baseOpts);

    const deployUpdateData = mDeployUpdate.mock.calls[0]?.[0]?.data;
    expect(deployUpdateData?.log).toContain("provision-secrets");
    expect(deployUpdateData?.log).toContain("METRICS_API_TOKEN");

    fetchSpy.mockRestore();
  });
});

// The relay answers GET /api/apps/:name/env with 409 when the app's .env is
// a symlink or otherwise not a regular file. That is a definitive "cannot
// read the env file" answer, not a lost connection: the deploy must end
// blocked before anything ran (same shape as the missing-keys branch above),
// and recoverBrokenDeploy (which probes health and can mark an outage) must
// not run. 5xx / network errors from the same read keep the recovery path.
describe("streamDeploy: relay 409 env-unreadable from the provisioning env read", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations set by earlier tests; reset the
    // history fallback of statusAfterBlocked so only previousStatus can
    // produce the restored status.
    mDeployFindMany.mockReset();
    mDeployFindMany.mockResolvedValue([]);
    mAppFindUnique.mockResolvedValue({ requiredEnvKeys: ["METRICS_API_TOKEN"] });
  });

  const unreadableError = () => {
    const body = JSON.stringify({ error: "env_unreadable", message: "/srv/app/.env is a symlink, not a regular file" });
    return new RelayError(`Relay error (409): ${body}`, 409, body);
  };

  it("env read answered 409: deploy blocked with the relay's message in an env-preflight failure step, no recovery, app keeps its previous status", async () => {
    mProvision.mockRejectedValue(unreadableError());
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await streamDeploy({ ...baseOpts, previousStatus: "unhealthy" });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mAppUpdate).data.status).toBe("unhealthy");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps.at(-1)).toMatchObject({ name: "env-preflight", kind: "preflight-check", status: "failure" });
    expect(steps.at(-1).message).toContain("unreadable");
    expect(steps.at(-1).message).toContain("symlink");
    expect(steps.at(-1).output).toContain("symlink");
    expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(true);

    fetchSpy.mockRestore();
  });

  it("env read 409 with a `deploying` capture: the app row is not written (same keepAppStatus rule as the missing-keys branch)", async () => {
    mProvision.mockRejectedValue(unreadableError());
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await streamDeploy({ ...baseOpts, previousStatus: "deploying" });

    expect(mAppUpdate).not.toHaveBeenCalled();
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(true);

    fetchSpy.mockRestore();
  });

  it("env read answered 500: today's behaviour unchanged, routed through recoverBrokenDeploy", async () => {
    mProvision.mockRejectedValue(new RelayError("Relay error (500): boom", 500, "boom"));

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
    expect(recoverBrokenDeploy).toHaveBeenCalledWith("d1", "app-1", "srv-a", "thd", expect.stringContaining("500"));
    expect(mDeployUpdate).not.toHaveBeenCalled();
  });

  it("env read network error (rejection): today's behaviour unchanged, routed through recoverBrokenDeploy", async () => {
    mProvision.mockRejectedValue(new TypeError("fetch failed"));

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
    expect(mDeployUpdate).not.toHaveBeenCalled();
  });

  it("a panel-raised (local) RelayError carrying a 409 is not an unreadable env: recovery path unchanged (local wins)", async () => {
    mProvision.mockRejectedValue(RelayError.local("No relay URL configured for this server", 409));

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
    expect(mDeployUpdate).not.toHaveBeenCalled();
  });
});

// A relay 4xx response means the relay received and definitively rejected
// the deploy request, not a connection that dropped mid-flight. Routing
// that into recoverBrokenDeploy would run the post-deploy health probe
// against whatever the PREVIOUS successful deploy left running, greenwashing
// a real rejection into a "success" row (the bug PR #124 fixed for
// rollback: routes/v1.ts and routes/apps.ts's rollback routes). These tests
// pin the fix and its boundary (5xx / no-body / network errors still route
// through the existing recovery path).
describe("streamDeploy: relay response handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppFindUnique.mockResolvedValue({ requiredEnvKeys: [] });
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] });
  });

  it("relay 404 (unknown app): marks the deploy failed without recovery, and the reason round-trips as a visible step", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("unknown app", { status: 404, statusText: "Not Found" }));

    await streamDeploy(baseOpts);

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mAppUpdate).data.status).toBe("unhealthy");
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();

    // GET /api/v1/deploy/:id and the panel-UI equivalent both
    // JSON.parse(deploy.log) inside a swallowing try/catch: a bare string
    // log fails that parse and surfaces as `steps: []`, hiding the reason.
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(Array.isArray(steps)).toBe(true);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ name: "deploy", status: "failure", durationMs: 0 });
    expect(steps[0].output).toContain("404");
    expect(steps[0].output).toContain("unknown app");

    fetchSpy.mockRestore();
  });

  it("relay 409 (another deploy running): deploy fails with a conflict step and the app keeps its previous status", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("deploy already running", { status: 409, statusText: "Conflict" }));

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mDeployUpdate).data.kind).toBe("refused");
    expect(lastCall(mAppUpdate).data.status).toBe("healthy");
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ name: "deploy-conflict", kind: "deploy-conflict", status: "failure" });
    expect(steps[0].output).toContain("409");
    expect(steps[0].output).toContain("deploy already running");
    // a conflict is not a failed preflight check: no preflight marker
    expect(steps[0].kind).not.toBe("preflight-check");
    expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(true);

    fetchSpy.mockRestore();
  });

  const conflictResponse = () =>
    new Response("Cannot start deploy: self-update is already in progress", { status: 409, statusText: "Conflict" });

  it("relay 409 with a `deploying` capture and a running deploy row of the app: the running deploy owns the card, App.status is not written", async () => {
    // A sibling row of THIS app still `running` (the current one excluded):
    // History would say unhealthy; it must not be consulted or written.
    mDeployFindFirst.mockResolvedValue({ id: "d2" });
    mDeployFindMany.mockResolvedValue([{ status: "failed", log: failureLog() }]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(conflictResponse());

    await streamDeploy({ ...baseOpts, previousStatus: "deploying" });

    expect(mAppUpdate).not.toHaveBeenCalled();
    expect(mDeployFindMany).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mDeployUpdate).data.kind).toBe("refused");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ name: "deploy-conflict", kind: "deploy-conflict", status: "failure" });
    expect(steps[0].output).toContain("409");
    expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(true);
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  // The running-row check that guards the keep: it must read the Deploy table
  // scoped to THIS app (a running row of another app proves nothing about this
  // card) and must exclude the row being finalized (it is `running` itself).
  const runningRowQuery = () => {
    expect(mDeployFindFirst).toHaveBeenCalledTimes(1);
    expect(lastCall(mDeployFindFirst)).toMatchObject({
      where: { appId: "app-1", id: { not: "d1" }, status: "running" },
    });
  };

  it("relay 409 with a `deploying` capture and a failing running-row lookup: the card is left alone", async () => {
    // A DB error in the existence check must not become a status write over a
    // card that a live deploy may own.
    mDeployFindFirst.mockRejectedValue(new Error("db down"));
    mDeployFindMany.mockResolvedValue([{ status: "failed", log: failureLog() }]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(conflictResponse());

    await streamDeploy({ ...baseOpts, previousStatus: "deploying" });

    runningRowQuery();
    expect(mAppUpdate).not.toHaveBeenCalled();
    expect(mDeployFindMany).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(true);
    fetchSpy.mockRestore();
  });

  it("relay 409 with a `deploying` capture and no running deploy row: the stale status is corrected from history", async () => {
    mDeployFindFirst.mockResolvedValue(null);
    mDeployFindMany.mockResolvedValue([{ status: "success", log: JSON.stringify([{ name: "deploy", status: "success", durationMs: 1 }]) }]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(conflictResponse());

    await streamDeploy({ ...baseOpts, previousStatus: "deploying" });

    runningRowQuery();
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(true);
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("relay 409 with a `deploying` capture whose only running row belongs to another app: the status is corrected", async () => {
    // The query is where the other app's row is rejected: it carries the
    // current app's id, so a row owned by another app never matches and the
    // lookup comes back empty (history would say unhealthy; it decides here).
    mDeployFindFirst.mockResolvedValue(null);
    mDeployFindMany.mockResolvedValue([{ status: "failed", log: failureLog() }]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(conflictResponse());

    await streamDeploy({ ...baseOpts, previousStatus: "deploying" });

    runningRowQuery();
    expect(lastCall(mAppUpdate).data).toEqual({ status: "unhealthy" });
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    fetchSpy.mockRestore();
  });

  it("relay 409 with an `unhealthy` capture: the earlier status is restored", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(conflictResponse());
    await streamDeploy({ ...baseOpts, previousStatus: "unhealthy" });
    expect(lastCall(mAppUpdate).data).toEqual({ status: "unhealthy" });
    fetchSpy.mockRestore();
  });

  it("relay 409 without a captured status: the history fallback wins, skipping blocked deploys", async () => {
    mDeployFindMany.mockResolvedValue([
      { status: "failed", log: JSON.stringify([{ name: "deploy-conflict", kind: "deploy-conflict", status: "failure" }]) },
      { status: "success", log: JSON.stringify([{ name: "deploy", status: "success", durationMs: 1 }]) },
    ]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(conflictResponse());
    await streamDeploy({ ...baseOpts, previousStatus: undefined });
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
    fetchSpy.mockRestore();
  });

  it("relay 409 with an explicit capture and a contradicting history: the capture wins", async () => {
    mDeployFindMany.mockResolvedValue([{ status: "failed", log: failureLog() }]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(conflictResponse());
    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
    fetchSpy.mockRestore();
  });

  it("relay 404 (not a conflict) with a `deploying` capture: deploy failed and app marked unhealthy", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("unknown app", { status: 404, statusText: "Not Found" }));
    await streamDeploy({ ...baseOpts, previousStatus: "deploying" });
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mAppUpdate).data).toEqual({ status: "unhealthy" });
    expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(false);
    fetchSpy.mockRestore();
  });

  it("relay 400 (bad branch): marks the deploy failed without recovery", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("unknown branch: does-not-exist", { status: 400, statusText: "Bad Request" }));

    await streamDeploy(baseOpts);

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps[0].output).toContain("400");
    expect(steps[0].output).toContain("does-not-exist");

    fetchSpy.mockRestore();
  });

  it("relay 500: still routes through recoverBrokenDeploy (not the 4xx no-recovery path)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("boom", { status: 500, statusText: "Internal Server Error" }));

    await streamDeploy(baseOpts);

    expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
    expect(recoverBrokenDeploy).toHaveBeenCalledWith("d1", "app-1", "srv-a", "thd", expect.stringContaining("500"));

    fetchSpy.mockRestore();
  });

  it("network error (fetch rejects): still routes through recoverBrokenDeploy", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch failed"));

    await streamDeploy(baseOpts);

    expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
    expect(mDeployUpdate).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it("relay JSON fallback with an unparseable body: stores the failure reason as a JSON step array, not a bare string", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{not json", { status: 200, headers: { "content-type": "application/json" } }));

    await streamDeploy(baseOpts);

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mAppUpdate).data.status).toBe("unhealthy");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ name: "deploy", status: "failure" });
    expect(steps[0].output).toBe("Relay returned invalid JSON");

    fetchSpy.mockRestore();
  });

  function sseResponse(body: string, status = 200): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
    return {
      ok: status < 400,
      status,
      body: stream,
      headers: new Headers({ "content-type": "text/event-stream" }),
      text: async () => body,
    } as unknown as Response;
  }

  it("SSE `error` event: stores the relay message as a JSON step array, not a bare string", async () => {
    const sse = 'event: error\ndata: {"message":"Deploy script exited with code 1"}\n\n';
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponse(sse));

    await streamDeploy(baseOpts);

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mAppUpdate).data.status).toBe("unhealthy");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ name: "deploy", status: "failure" });
    expect(steps[0].output).toBe("Deploy script exited with code 1");

    fetchSpy.mockRestore();
  });
  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const blockedPreflight = {
    passed: false,
    checks: [
      { name: "disk", passed: false, message: "disk almost full", critical: true },
      { name: "git", passed: true, message: "clean", critical: false },
    ],
  };

  // What the relay streams before it blocks: a passing pre-pull preflight, the pull, and the
  // post-pull preflight summary step that lists every check (passed ones included).
  const relayStreamSteps = [
    { name: "preflight (pre-pull)", status: "success", durationMs: 40, output: "\u2713 disk: ok" },
    { name: "git pull", status: "success", durationMs: 1300, output: "Updating a..b" },
    { name: "preflight (post-pull)", status: "failure", durationMs: 55, output: "\u2717 disk: disk almost full\n\u2713 git: clean" },
  ];
  const diskStep = { name: "disk", kind: "preflight-check", status: "failure", durationMs: 0, message: "disk almost full", output: "disk almost full", critical: true };

  it("JSON-blocked relay response: log is one failed step per failed check, app status is restored, deploy is failed", async () => {
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        result: { success: false, blocked: true, preflight: blockedPreflight, durationMs: 3, commitBefore: "a", commitAfter: "a", steps: relayStreamSteps },
      }),
    );

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    const update = lastCall(mDeployUpdate);
    expect(update.data.status).toBe("failed");
    // the relay's own steps are kept, minus its failed preflight summary step
    expect(JSON.parse(update.data.log)).toEqual([...relayStreamSteps.slice(0, 2), diskStep]);
    expect(update.data.commitBefore).toBe("a");
    expect(update.data.commitAfter).toBe("a");
    expect(update.data.duration).toBe(3);
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
    expect(lastCall(mAppUpdate).data.lastDeployAt).toBeUndefined();

    fetchSpy.mockRestore();
  });

  it("JSON-blocked relay response with empty steps and no duration: still the failed-check steps, duration measured locally", async () => {
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ result: { success: false, blocked: true, preflight: blockedPreflight, steps: [] } }),
    );

    await streamDeploy({ ...baseOpts, previousStatus: "unhealthy" });

    const update = lastCall(mDeployUpdate);
    expect(update.data.status).toBe("failed");
    expect(JSON.parse(update.data.log)).toEqual([diskStep]);
    expect(typeof update.data.duration).toBe("number");
    expect(update.data.commitBefore).toBeNull();
    expect(lastCall(mAppUpdate).data).toEqual({ status: "unhealthy" });

    fetchSpy.mockRestore();
  });

  it("SSE `blocked` event: same log shape as the JSON path, app status restored, prior steps kept in front", async () => {
    mProvision.mockResolvedValue({
      provisionedKeys: ["A"],
      wrote: true,
      missing: [],
    });
    const sse =
      relayStreamSteps.map((st) => `event: step\ndata: ${JSON.stringify(st)}\n\n`).join("") +
      `event: blocked\ndata: ${JSON.stringify(blockedPreflight)}\n\n`;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponse(sse));

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    const update = lastCall(mDeployUpdate);
    expect(update.data.status).toBe("failed");
    const steps = JSON.parse(update.data.log);
    // the relay's failed preflight summary step is dropped: its output repeats every check, passed ones too
    expect(steps.map((s: any) => s.name)).toEqual(["provision-secrets", "preflight (pre-pull)", "git pull", "disk"]);
    expect(steps[3]).toEqual(diskStep);
    expect(steps.filter((s: any) => s.kind === "preflight-check")).toHaveLength(1);
    expect(typeof update.data.duration).toBe("number");
    expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
    // the stream-end fallback must not overwrite the blocked outcome
    expect(mAppUpdate.mock.calls.some((c) => c[0].data.lastDeployAt)).toBe(false);

    fetchSpy.mockRestore();
  });

  it("SSE `blocked` event with no per-check data: log is a single failed preflight step, never empty or a bare object", async () => {
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponse("event: blocked\ndata: {}\n\n"));

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps).toEqual([expect.objectContaining({ name: "preflight", status: "failure", output: "Blocked by preflight" })]);

    fetchSpy.mockRestore();
  });

  // The relay's `historyWarning` rides on its plain answer and on the `done` event.
  const historyWarningValues: Array<[string, unknown, string | undefined]> = [
    ["a warning", "history entry for thd was not saved (ENOSPC)", "history entry for thd was not saved (ENOSPC)"],
    ["no field", undefined, undefined],
    ["null", null, undefined],
    ["a blank string", "  \n ", undefined],
    ["a number", 7, undefined],
    ["an object", { message: "not saved" }, undefined],
    ["a string over the step output cap", "w".repeat(8001), "w".repeat(8000)],
    ["a string with NUL characters", "not\u0000 saved", "not saved"],
    ["a string whose cut falls inside a surrogate pair", `${"w".repeat(7999)}\u{1F600}`, "w".repeat(7999)],
    ["a string with unpaired surrogates", "not \uD800saved\uDC00", "not saved"],
    ["white space around text with a surrogate pair", "  not saved \u{1F600} \n", "  not saved \u{1F600} \n"],
  ];
  const historyWarningAnswers: Array<[string, (historyWarning: unknown, success: boolean) => Response]> = [
    ["plain answer", (historyWarning, success) => jsonResponse({ deploy: { status: success ? "success" : "failed" }, result: { success, steps: [] }, historyWarning })],
    ["stream `done` event", (historyWarning, success) => sseResponse(`event: done\ndata: ${JSON.stringify({ success, steps: [], historyWarning })}\n\n`)],
  ];

  describe.each(historyWarningAnswers)("history warning of the %s", (_shape, answer) => {
    it.each(historyWarningValues)("%s: the finished deploy row keeps only usable text", async (_label, sent, stored) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(answer(sent, true));

      await streamDeploy(baseOpts);

      const { data } = lastCall(mDeployUpdate);
      expect(data.status).toBe("success");
      expect(data.historyWarning).toBe(stored);

      fetchSpy.mockRestore();
    });

    it("a failed deploy keeps its warning", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(answer("history entry for thd was not saved", false));

      await streamDeploy(baseOpts);

      const { data } = lastCall(mDeployUpdate);
      expect(data.status).toBe("failed");
      expect(data.historyWarning).toBe("history entry for thd was not saved");

      fetchSpy.mockRestore();
    });
  });

  // Columns a relay value can break: the write that finishes the deploy would be refused as a whole.
  // [label, field, sent, stored from the `done` event, stored from the plain answer]
  const relayValues: Array<[string, "commitBefore" | "commitAfter" | "durationMs", unknown, unknown, unknown]> = [
    ["a commit id with a NUL character", "commitBefore", "abc\u00001234", null, null],
    ["a commit id with an unpaired high surrogate", "commitAfter", "abc\uD8001234", null, null],
    ["a commit id with an unpaired low surrogate", "commitBefore", "abc\uDC001234", null, null],
    ["a commit id that is a number", "commitAfter", 1234567, null, null],
    ["a commit id that is an object", "commitBefore", { sha: "abc1234" }, null, null],
    ["a commit id with a surrogate pair", "commitAfter", "abc \u{1F600}", "abc \u{1F600}", "abc \u{1F600}"],
    ["an unread commit id", "commitBefore", "unknown", "unknown", "unknown"],
    ["a null commit id", "commitAfter", null, null, null],
    ["no commit id", "commitBefore", undefined, undefined, null],
    ["a duration of zero", "durationMs", 0, 0, 0],
    ["the largest duration", "durationMs", 2_147_483_647, 2_147_483_647, 2_147_483_647],
    ["a duration one over the largest", "durationMs", 2_147_483_648, undefined, undefined],
    ["a negative duration", "durationMs", -1, undefined, undefined],
    ["a fractional duration", "durationMs", 1.5, undefined, 2],
    ["a duration that is a string", "durationMs", "5", undefined, undefined],
  ];
  const finishShapes: Array<[string, 0 | 1, (field: string, sent: unknown, success: boolean) => Response]> = [
    ["plain answer", 1, (field, sent, success) => jsonResponse({ result: { success, steps: [], [field]: sent } })],
    ["stream `done` event", 0, (field, sent, success) => sseResponse(`event: done\ndata: ${JSON.stringify({ success, steps: [], [field]: sent })}\n\n`)],
  ];

  describe.each(finishShapes)("relay values of the %s", (_shape, column, answer) => {
    it.each(relayValues)("%s: the deploy ends with the reported status", async (_label, field, sent, fromDone, fromPlain) => {
      for (const success of [true, false]) {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(answer(field, sent, success));

        await streamDeploy(baseOpts);

        const { data } = lastCall(mDeployUpdate);
        expect(data.status).toBe(success ? "success" : "failed");
        expect(data[field === "durationMs" ? "duration" : field]).toBe(column === 0 ? fromDone : fromPlain);
        fetchSpy.mockRestore();
      }
    });
  });

  it("a blocked answer stores no value the database cannot take", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        result: { success: false, blocked: true, preflight: blockedPreflight, durationMs: -1, commitBefore: "a\u0000", commitAfter: "a\uD800" },
      }),
    );

    await streamDeploy({ ...baseOpts, previousStatus: "healthy" });

    const { data } = lastCall(mDeployUpdate);
    expect(data).toMatchObject({ status: "failed", commitBefore: null, commitAfter: null });
    expect(data.duration).toBeUndefined();
    fetchSpy.mockRestore();
  });

  describe("status restored after a blocked deploy", () => {
    const blockedSse = () => sseResponse(`event: blocked\ndata: ${JSON.stringify(blockedPreflight)}\n\n`);
    const okLog = JSON.stringify([{ name: "deploy", status: "success", durationMs: 1 }]);
    const failedLog = JSON.stringify([{ name: "deploy", status: "failure", durationMs: 1, output: "boom" }]);
    const blockedLog = JSON.stringify(blockedPreflightSteps(blockedPreflight));
    const oldBlockedLog = JSON.stringify(blockedPreflight);

    beforeEach(() => {
      mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] });
    });

    it("explicit previousStatus wins over the deploy history", async () => {
      mDeployFindMany.mockResolvedValue([{ status: "failed", log: failedLog }]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(blockedSse());
      await streamDeploy({ ...baseOpts, previousStatus: "healthy" });
      expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
      expect(mDeployFindMany).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it("no previousStatus, last other deploy succeeded: healthy", async () => {
      mDeployFindMany.mockResolvedValue([{ status: "success", log: okLog }]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(blockedSse());
      await streamDeploy(baseOpts);
      expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
      expect(lastCall(mDeployFindMany).where).toMatchObject({ appId: "app-1", id: { not: "d1" } });
      fetchSpy.mockRestore();
    });

    it("no previousStatus, last other deploy really failed: unhealthy", async () => {
      mDeployFindMany.mockResolvedValue([{ status: "failed", log: failedLog }]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(blockedSse());
      await streamDeploy(baseOpts);
      expect(lastCall(mAppUpdate).data).toEqual({ status: "unhealthy" });
      fetchSpy.mockRestore();
    });

    it("no previousStatus and no earlier deploy: unknown", async () => {
      mDeployFindMany.mockResolvedValue([]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(blockedSse());
      await streamDeploy(baseOpts);
      expect(lastCall(mAppUpdate).data).toEqual({ status: "unknown" });
      fetchSpy.mockRestore();
    });

    it("no previousStatus, history lookup fails: unknown", async () => {
      mDeployFindMany.mockRejectedValue(new Error("db down"));
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(blockedSse());
      await streamDeploy(baseOpts);
      expect(lastCall(mAppUpdate).data).toEqual({ status: "unknown" });
      fetchSpy.mockRestore();
    });

    it("no previousStatus: earlier blocked deploys (new and old log shape) are skipped, a healthy app stays healthy", async () => {
      // newest first: two blocked deploys (marked steps, then the old raw report), then the last real success
      mDeployFindMany.mockResolvedValue([
        { status: "failed", log: blockedLog },
        { status: "failed", log: oldBlockedLog },
        { status: "success", log: okLog },
      ]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(blockedSse());
      await streamDeploy(baseOpts);
      expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
      // the lookup must reach past the newest deploy, and read the log it judges by
      expect(lastCall(mDeployFindMany).take).toBeGreaterThanOrEqual(3);
      expect(lastCall(mDeployFindMany).select).toMatchObject({ status: true, log: true });
      fetchSpy.mockRestore();
    });

    it("no previousStatus: a real failure behind a blocked deploy still maps to unhealthy", async () => {
      mDeployFindMany.mockResolvedValue([
        { status: "failed", log: blockedLog },
        { status: "failed", log: failedLog },
        { status: "success", log: okLog },
      ]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(blockedSse());
      await streamDeploy(baseOpts);
      expect(lastCall(mAppUpdate).data).toEqual({ status: "unhealthy" });
      fetchSpy.mockRestore();
    });

    it("no previousStatus and only blocked deploys in the history: unknown", async () => {
      mDeployFindMany.mockResolvedValue([{ status: "failed", log: blockedLog }]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(blockedSse());
      await streamDeploy(baseOpts);
      expect(lastCall(mAppUpdate).data).toEqual({ status: "unknown" });
      fetchSpy.mockRestore();
    });

    // Every blocked caller shares one rule: a `deploying` capture means another deploy
    // of the app owns the card, so App.status is not written (and history is not read).
    // Any other capture restores through the usual rule; an absent capture falls back
    // to the deploy history (here: last finished deploy succeeded -> healthy).
    const callers: Array<{ name: string; arrange: () => Response | null }> = [
      {
        name: "env preflight block",
        arrange: () => {
          mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: ["K"] });
          return null;
        },
      },
      {
        name: "JSON blocked answer",
        arrange: () =>
          jsonResponse({ result: { success: false, blocked: true, preflight: blockedPreflight, steps: [] } }),
      },
      { name: "streamed blocked answer", arrange: () => blockedSse() },
    ];
    for (const caller of callers) {
      describe(caller.name, () => {
        const run = async (previousStatus: string | undefined) => {
          const res = caller.arrange();
          const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue((res ?? jsonResponse({})) as Response);
          await streamDeploy({ ...baseOpts, previousStatus });
          fetchSpy.mockRestore();
        };

        it("`deploying` capture: the running deploy owns the card, App.status is not written, deploy row still ends with its reason step", async () => {
          mDeployFindMany.mockResolvedValue([{ status: "failed", log: failedLog }]);
          await run("deploying");
          expect(mAppUpdate).not.toHaveBeenCalled();
          expect(mDeployFindMany).not.toHaveBeenCalled();
          expect(lastCall(mDeployUpdate).data.status).toBe("failed");
          expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(true);
          const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
          expect(steps.at(-1).status).toBe("failure");
        });

        it("`unhealthy` capture: the earlier status is restored", async () => {
          await run("unhealthy");
          expect(lastCall(mAppUpdate).data).toEqual({ status: "unhealthy" });
        });

        it("absent capture: the history fallback decides", async () => {
          mDeployFindMany.mockResolvedValue([{ status: "success", log: okLog }]);
          await run(undefined);
          expect(lastCall(mAppUpdate).data).toEqual({ status: "healthy" });
        });
      });
    }
  });
});

describe("deploy-log helpers", () => {
  const report = { passed: false, checks: [{ name: "disk", passed: false, message: "full", critical: true }] };

  it("isBlockedDeployLog recognises a relay-409 conflict step", () => {
    expect(isBlockedDeployLog(JSON.stringify([{ name: "deploy-conflict", kind: "deploy-conflict", status: "failure" }]))).toBe(true);
  });

  it("every step of a blocked log carries the preflight-check marker, including the generic fallback step", () => {
    expect(blockedPreflightSteps(report).every((s) => s.kind === "preflight-check")).toBe(true);
    expect(blockedPreflightSteps({})[0].kind).toBe("preflight-check");
  });

  it("isBlockedDeployLog: marked steps array and old raw report are blocked; real failures and junk are not", () => {
    expect(isBlockedDeployLog(JSON.stringify(blockedPreflightSteps(report)))).toBe(true);
    expect(isBlockedDeployLog(JSON.stringify([{ name: "x", status: "success" }, ...blockedPreflightSteps(report)]))).toBe(true);
    expect(isBlockedDeployLog(JSON.stringify(report))).toBe(true);
    expect(isBlockedDeployLog(JSON.stringify([{ name: "preflight", status: "failure", durationMs: 0 }]))).toBe(false);
    expect(isBlockedDeployLog(JSON.stringify([{ name: "deploy", status: "failure", durationMs: 0, output: "boom" }]))).toBe(false);
    expect(isBlockedDeployLog(JSON.stringify("blocked by preflight"))).toBe(true);
    expect(isBlockedDeployLog(JSON.stringify([{ name: "git pull", status: "success", durationMs: 1 }, report]))).toBe(true);
    expect(isBlockedDeployLog(JSON.stringify("relay unreachable"))).toBe(false);
    expect(isBlockedDeployLog(JSON.stringify([{ name: "git pull", status: "success", durationMs: 1 }, { passed: true, checks: [] }]))).toBe(false);
    expect(isBlockedDeployLog("not json")).toBe(false);
    expect(isBlockedDeployLog(null)).toBe(false);
    expect(isBlockedDeployLog("")).toBe(false);
  });

  it("blockedDeployLogSteps drops only a failed relay preflight summary step, keeps passed ones and other steps", () => {
    const before = [
      { name: "preflight (pre-pull)", status: "success", durationMs: 1 },
      { name: "preflight", status: "failure", durationMs: 1 },
      { name: "preflight (post-pull)", status: "failure", durationMs: 1 },
      { name: "preflight-extra", status: "failure", durationMs: 1 },
      { name: "git pull", status: "success", durationMs: 1 },
    ];
    expect(blockedDeployLogSteps(before, report).map((s) => s.name)).toEqual([
      "preflight (pre-pull)",
      "preflight-extra",
      "git pull",
      "disk",
    ]);
    expect(blockedDeployLogSteps(undefined, report).map((s) => s.name)).toEqual(["disk"]);
  });
});

describe("blockedPreflightSteps / normalizeDeployLog", () => {
  it("emits only failed checks, carrying name, message and the critical flag", () => {
    expect(
      blockedPreflightSteps({
        passed: false,
        checks: [
          { name: "a", passed: true, message: "ok", critical: true },
          { name: "b", passed: false, message: "bad", critical: false },
        ],
      }),
    ).toEqual([{ name: "b", kind: "preflight-check", status: "failure", durationMs: 0, message: "bad", output: "bad", critical: false }]);
  });

  it("falls back to one generic step for a non-report payload", () => {
    for (const bad of [undefined, null, "x", {}, { checks: [] }, { checks: [{ name: "a", passed: true, message: "ok" }] }]) {
      expect(blockedPreflightSteps(bad)).toHaveLength(1);
    }
  });

  it("normalizeDeployLog: array, string, preflight report and other objects", () => {
    const arr = [{ name: "s", status: "success", durationMs: 1 }];
    expect(normalizeDeployLog(arr)).toBe(arr);
    expect(normalizeDeployLog("blocked by preflight")).toEqual([
      { name: "deploy", status: "failure", durationMs: 0, output: "blocked by preflight" },
    ]);
    expect(
      normalizeDeployLog({ passed: false, checks: [{ name: "disk", passed: false, message: "full", critical: true }] }),
    ).toEqual([expect.objectContaining({ name: "disk", status: "failure", output: "full" })]);
    const rollback = { success: true, commitBefore: "a" };
    expect(normalizeDeployLog(rollback)).toEqual([rollback]);
  });
});

describe("streamDeploy: relay body limits", () => {
  const MiB = 1024 * 1024;
  const CAP = 8 * MiB;

  beforeEach(() => {
    vi.clearAllMocks();
    mAppFindUnique.mockResolvedValue({ requiredEnvKeys: [] });
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] });
  });

  /** A body of `total` bytes: `prefix`, then filler, in 64 KiB chunks. */
  function limitedStream(total: number, prefix = "") {
    const stats = { cancelled: false };
    const encoder = new TextEncoder();
    const filler = encoder.encode("Z".repeat(64 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0 && prefix) {
          controller.enqueue(encoder.encode(prefix));
          sent += prefix.length;
          return;
        }
        const size = Math.min(filler.byteLength, total - sent);
        if (size <= 0) {
          controller.close();
          return;
        }
        controller.enqueue(size === filler.byteLength ? filler : filler.subarray(0, size));
        sent += size;
      },
      cancel() {
        stats.cancelled = true;
      },
    });
    return { stream, stats };
  }

  const json = (init: ResponseInit = {}) => ({ "content-type": "application/json", ...init });

  it("JSON fallback over the cap: the deploy fails as an unusable answer, naming the cap, nothing is recovered, the body is cancelled", async () => {
    const { stream, stats } = limitedStream(CAP + MiB, '{"result":{"success":true,"pad":"');
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(stream, { status: 200, headers: json() }));

    await streamDeploy(baseOpts);

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(lastCall(mAppUpdate).data.status).toBe("unhealthy");
    const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
    expect(steps[0].output).toBe(`Relay returned an unusable answer: Relay response exceeded the ${CAP} byte limit`);
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    expect(stats.cancelled).toBe(true);
    fetchSpy.mockRestore();
  });

  it("JSON fallback with a content-length above the cap: refused before the body is read", async () => {
    const res = new Response('{"result":{"success":true}}', {
      status: 200,
      headers: json({ "content-length": String(CAP + 1) }),
    });
    const getReader = vi.spyOn(res.body!, "getReader");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(res);

    await streamDeploy(baseOpts);

    expect(getReader).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(JSON.parse(lastCall(mDeployUpdate).data.log)[0].output).toContain("unusable answer");
    fetchSpy.mockRestore();
  });

  it("JSON fallback of 1 MiB (a legitimate large answer) is still read", async () => {
    const body = JSON.stringify({ result: { success: true, steps: [{ name: "build", status: "success", output: "x".repeat(MiB) }] } });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(body, { status: 200, headers: json() }));

    await streamDeploy(baseOpts);

    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("a 4xx text body is cut at 64 KiB: the rejection reason stays bounded and the deploy still fails without recovery", async () => {
    const { stream, stats } = limitedStream(256 * 1024);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(stream, { status: 400, statusText: "Bad Request" }));

    await streamDeploy(baseOpts);

    expect(lastCall(mDeployUpdate).data.status).toBe("failed");
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    const output: string = JSON.parse(lastCall(mDeployUpdate).data.log)[0].output;
    expect(output).toBe(`Relay rejected the deploy: 400 ${"Z".repeat(64 * 1024)}`);
    expect(stats.cancelled).toBe(true);
    fetchSpy.mockRestore();
  });

  it("an SSE line without a newline aborts the stream past the cap and goes the broken-stream way", async () => {
    const { stream, stats } = limitedStream(CAP + 4 * MiB, 'event: step\ndata: {"name":"build","output":"');
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));

    await streamDeploy(baseOpts);

    expect(stats.cancelled).toBe(true);
    expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
    expect(recoverBrokenDeploy).toHaveBeenCalledWith(
      "d1",
      "app-1",
      "srv-a",
      "thd",
      `Relay response exceeded the ${CAP} byte limit`,
    );
    fetchSpy.mockRestore();
  });

  /** A body made of exactly these chunks, in this order. */
  function chunksStream(chunks: Uint8Array[]) {
    const stats = { cancelled: false };
    let next = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (next >= chunks.length) controller.close();
        else controller.enqueue(chunks[next++]);
      },
      cancel() {
        stats.cancelled = true;
      },
    });
    return { stream, stats };
  }
  const sseResponseOf = (stream: ReadableStream<Uint8Array>) =>
    new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  const encode = (text: string) => new TextEncoder().encode(text);
  /** Text of exactly `bytes` UTF-8 bytes made of `char` (padded with ASCII where it does not divide). */
  function textOfBytes(bytes: number, char: string): string {
    const width = encode(char).length;
    const count = Math.floor(bytes / width);
    return char.repeat(count) + "a".repeat(bytes - count * width);
  }
  /** `bytes` split in odd-sized chunks, so multi-byte characters straddle chunk borders. */
  function splitInto(bytes: Uint8Array, size: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (let at = 0; at < bytes.length; at += size) out.push(bytes.subarray(at, at + size));
    return out;
  }
  const PENDING_PREFIX = "event: step\ndata: ";
  const OPEN_LINE_PREFIX_BYTES = "data: ".length;

  describe.each([
    ["3-byte", "\u20AC"],
    ["4-byte", "\u{1F600}"],
    ["1-byte", "z"],
  ])("a pending line of %s characters", (_label, char) => {
    it("exactly at the cap is not aborted", async () => {
      const text = PENDING_PREFIX + textOfBytes(CAP - OPEN_LINE_PREFIX_BYTES, char);
      // The closing newline ends the line at exactly the cap.
      const { stream, stats } = chunksStream([...splitInto(encode(text), 100_003), encode("\n")]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponseOf(stream));

      await streamDeploy(baseOpts);

      expect(stats.cancelled).toBe(false);
      expect(recoverBrokenDeploy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it("one byte over the cap is aborted", async () => {
      const text = PENDING_PREFIX + textOfBytes(CAP - OPEN_LINE_PREFIX_BYTES + 1, char);
      // A trailing chunk keeps the stream open when the abort comes (a closed stream ignores cancel).
      const { stream, stats } = chunksStream([...splitInto(encode(text), 100_003), encode("\n")]);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponseOf(stream));

      await streamDeploy(baseOpts);

      expect(stats.cancelled).toBe(true);
      expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
      fetchSpy.mockRestore();
    });
  });

  it("many small chunks without a newline abort at the cap, not later", async () => {
    const small = encode("a".repeat(1000));
    const chunks = [encode(PENDING_PREFIX), ...Array.from({ length: CAP / 1000 + 200 }, () => small)];
    const { stream, stats } = chunksStream(chunks);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponseOf(stream));

    await streamDeploy(baseOpts);

    expect(stats.cancelled).toBe(true);
    expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
    fetchSpy.mockRestore();
  });

  it("a line that grows across chunks and ends in a later chunk over the cap is aborted at its newline", async () => {
    const first = encode(PENDING_PREFIX + textOfBytes(CAP - OPEN_LINE_PREFIX_BYTES - 10, "z"));
    const second = encode(`${"a".repeat(100)}\n: ping\n`);
    const { stream, stats } = chunksStream([first, second, encode(": tail\n")]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponseOf(stream));

    await streamDeploy(baseOpts);

    expect(stats.cancelled).toBe(true);
    expect(recoverBrokenDeploy).toHaveBeenCalledOnce();
    fetchSpy.mockRestore();
  });

  it("complete lines totalling more than the cap are not a long line: the pending count restarts at every newline", async () => {
    const line = encode(`: ${"p".repeat(997)}\n`);
    const { stream, stats } = chunksStream([
      ...Array.from({ length: CAP / 1000 + 500 }, () => line),
      encode(`event: done\ndata: ${JSON.stringify({ success: true })}\n\n`),
    ]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sseResponseOf(stream));

    await streamDeploy(baseOpts);

    expect(stats.cancelled).toBe(false);
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    fetchSpy.mockRestore();
  });

  it("a 1 MiB SSE event line (under the cap) is still processed", async () => {
    const step = JSON.stringify({ name: "build", status: "success", durationMs: 1, output: "y".repeat(MiB) });
    const sse = `event: step\ndata: ${step}\n\nevent: done\ndata: ${JSON.stringify({ success: true })}\n\n`;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));

    await streamDeploy(baseOpts);

    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    expect(lastCall(mDeployUpdate).data.status).toBe("success");
    fetchSpy.mockRestore();
  });
});

// A stored relay token that is ciphertext the APP_SECRETS_KEY does not open
// (lib/relay-token.ts) throws at the bearer header build, positionally before
// any fetch: the deploy must end blocked through finalizeBlockedDeploy with a
// `relay-token` preflight step, never through recoverBrokenDeploy (stream-
// deploy-deploy-id.test.ts pins that shape). Pinned here too: the
// keepAppStatus rule for a `deploying` capture (same rule as the env-409 and
// missing-keys branches above) — the app card belongs to the deploy that set
// `deploying`, so a token-refusal must not write it. The history fallback of
// statusAfterBlocked is mocked to answer, so a dropped keepAppStatus reaches
// prisma.app.update instead of throwing on a missing mock and passing blind.
describe("streamDeploy: relay token that does not open", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mDeployFindMany.mockReset();
    mDeployFindMany.mockResolvedValue([]);
    mAppFindUnique.mockResolvedValue({ requiredEnvKeys: [] });
    mProvision.mockResolvedValue({ provisionedKeys: [], wrote: false, missing: [] });
  });

  it("a token sealed under another key with a `deploying` capture: the app row is not written", async () => {
    const originalKey = process.env.APP_SECRETS_KEY;
    process.env.APP_SECRETS_KEY = "the-key-that-sealed-this-token!!";
    __resetSecretCryptoStateForTests();
    const sealedUnderOtherKey = sealRelayToken("bearer-under-the-other-key");
    process.env.APP_SECRETS_KEY = "a-different-key-that-opens-nothing";
    __resetSecretCryptoStateForTests();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      await streamDeploy({ ...baseOpts, relayToken: sealedUnderOtherKey, previousStatus: "deploying" });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(recoverBrokenDeploy).not.toHaveBeenCalled();
      expect(mAppUpdate).not.toHaveBeenCalled();
      expect(lastCall(mDeployUpdate).data.status).toBe("failed");
      const steps = JSON.parse(lastCall(mDeployUpdate).data.log);
      expect(steps.at(-1)).toMatchObject({ name: "relay-token", kind: "preflight-check", status: "failure" });
      expect(steps.at(-1).message).toContain("could not be decrypted");
      // The sealed value and its plaintext never reach the log.
      expect(steps.at(-1).output).not.toContain("bearer-under-the-other-key");
      expect(isBlockedDeployLog(lastCall(mDeployUpdate).data.log)).toBe(true);
    } finally {
      if (originalKey === undefined) delete process.env.APP_SECRETS_KEY;
      else process.env.APP_SECRETS_KEY = originalKey;
      __resetSecretCryptoStateForTests();
      fetchSpy.mockRestore();
    }
  });
});
