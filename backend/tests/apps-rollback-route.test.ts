import { describe, expect, it, vi, beforeEach } from "vitest";

// agent-relay answers POST /api/apps/:name/rollback with HTTP 200 in every
// case (blocked, failed, and succeeded) — see agent-relay src/api/routes.ts.
// The response shape differs by outcome:
//
//   - blocked by preflight:      { result: { success: false, blocked: true, preflight, commitBefore, commitAfter } }
//   - completed (success or a
//     non-preflight failure):    { deploy, success, commitBefore, commitAfter, ... }  (spread at top level)
//
// These tests pin that the proxy route (apps.ts) reads BOTH shapes
// correctly: the deploy row's status/commits must reflect the actual
// outcome, and the JSON response returned to the frontend must carry
// `blocked`/`success`/`preflight` so the UI can render a real error
// instead of a blanket "Rollback triggered" success toast.

vi.mock("../src/lib/relay.js", () => ({
  relayRequest: vi.fn(),
  RelayError: class RelayError extends Error {
    status: number;
    constructor(message: string, status = 500) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("../src/lib/ownership.js", () => ({
  getActorContext: vi.fn(() => ({ userId: "user-a", isAdmin: false })),
  findOwnedServer: vi.fn(async () => ({ id: "srv-a", userId: "user-a" })),
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    app: { upsert: vi.fn(), update: vi.fn().mockResolvedValue({}), findUnique: vi.fn().mockResolvedValue({ liveUrl: null }) },
    deploy: {
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
}));

vi.mock("../src/lib/post-deploy-gate.js", () => ({
  verifyDeployHealth: vi.fn().mockResolvedValue({ healthy: true }),
}));

vi.mock("../src/lib/audit.js", () => ({
  audit: vi.fn(),
  getActor: vi.fn(() => "panel"),
  getActorUserId: vi.fn(() => "user-a"),
}));

vi.mock("../src/lib/deploy-recovery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/deploy-recovery.js")>();
  return {
    ...actual,
    // Only recoverBrokenDeploy is stubbed. The registerActiveDeploy/
    // releaseActiveDeploy/isActiveDeploy helpers and readExistingSteps are
    // kept real (via spread) rather than replaced by a partial factory: a
    // partial factory used to leave readExistingSteps undefined here, which
    // made startup.ts's recoverStuckDeploys throw (swallowed by its
    // per-record try/catch) before ever reaching prisma.deploy.updateMany
    // whenever a candidate row slipped past the active-deploy-registry
    // exclusion, masking exactly the registration mutants the
    // "active-deploy registration" describe block below exists to catch,
    // since the assertion `updateMany not called` then passed for the
    // wrong reason.
    //
    // Resolves a real promise (not a bare vi.fn(), which returns
    // undefined): the route now calls `.catch(...)` on recoverBrokenDeploy's
    // return value (fire-and-forget with its own rejection guard), and
    // undefined.catch(...) throws.
    recoverBrokenDeploy: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("../src/lib/stream-deploy.js", () => ({ streamDeploy: vi.fn() }));

import { relayRequest, RelayError } from "../src/lib/relay.js";
import { prisma } from "../src/lib/prisma.js";
import { verifyDeployHealth } from "../src/lib/post-deploy-gate.js";
import { appsRouter } from "../src/routes/apps.js";
import {
  recoverBrokenDeploy,
  registerActiveDeploy,
  releaseActiveDeploy,
  isActiveDeploy,
  clearActiveDeploys,
} from "../src/lib/deploy-recovery.js";
import { recoverStuckDeploys } from "../src/lib/startup.js";
import { Hono } from "hono";

const mRelay = relayRequest as unknown as ReturnType<typeof vi.fn>;
const mAppUpsert = prisma.app.upsert as unknown as ReturnType<typeof vi.fn>;
const mDeployCreate = prisma.deploy.create as unknown as ReturnType<typeof vi.fn>;
const mDeployUpdate = prisma.deploy.update as unknown as ReturnType<typeof vi.fn>;
const mDeployUpdateMany = prisma.deploy.updateMany as unknown as ReturnType<typeof vi.fn>;
const mDeployFindMany = prisma.deploy.findMany as unknown as ReturnType<typeof vi.fn>;
const mRecoverBrokenDeploy = recoverBrokenDeploy as unknown as ReturnType<typeof vi.fn>;

function app() {
  const a = new Hono();
  a.route("/servers/:serverId/apps", appsRouter as unknown as Hono);
  return a;
}

const PREFLIGHT_BLOCKED = {
  passed: false,
  checks: [
    { name: "apps_root_mount_congruence", passed: true, message: "ok", critical: true },
    { name: "compose_bind_mount_sources_exist", passed: false, message: "bind mount source missing: /data/foo", critical: true },
  ],
};

describe("POST /:name/rollback — agent-relay result shape", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });
    mDeployUpdate.mockResolvedValue({});
  });

  it("blocked by preflight: nested `result.result` is read, row is failed with commits + preflight preserved", async () => {
    mRelay.mockResolvedValueOnce({
      result: {
        success: false,
        blocked: true,
        preflight: PREFLIGHT_BLOCKED,
        commitBefore: "abc123",
        commitAfter: "abc123",
      },
    });

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(mDeployUpdate).toHaveBeenCalledTimes(1);
    const updateData = mDeployUpdate.mock.calls[0][0].data;
    expect(updateData.status).toBe("failed");
    expect(updateData.commitBefore).toBe("abc123");
    expect(updateData.commitAfter).toBe("abc123");

    const body = await res.json();
    expect(body.deploy.blocked).toBe(true);
    expect(body.deploy.success).toBe(false);
    expect(body.deploy.preflight).toEqual(PREFLIGHT_BLOCKED);
  });

  it("relay-reported failure (not blocked): flat top-level shape is read, row is failed (defensive: not currently emitted by agent-relay — non-preflight failures are HTTP 400 { error }, see the RelayError describe block below)", async () => {
    mRelay.mockResolvedValueOnce({
      deploy: { id: "relay-deploy-1" },
      success: false,
      commitBefore: "abc123",
      commitAfter: "def456",
    });

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const updateData = mDeployUpdate.mock.calls[0][0].data;
    expect(updateData.status).toBe("failed");
    expect(updateData.commitBefore).toBe("abc123");
    expect(updateData.commitAfter).toBe("def456");

    const body = await res.json();
    expect(body.deploy.success).toBe(false);
    expect(body.deploy.blocked).toBeUndefined();
  });

  it("sends the panel Deploy row id as X-Deploy-Id on the relay rollback call", async () => {
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: "abc123", commitAfter: "def456" });

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(mRelay.mock.calls[0][0].headers).toEqual({ "X-Deploy-Id": "deploy-1" });
  });

  // A present but malformed to_commit (anything that is not 7-40 hex chars,
  // the empty string included: present-but-invalid, not "absent") answers
  // 400 bad_request before any app upsert, deploy row or relay call. Ref
  // reachability stays the relay's job: a well-formed but unreachable sha
  // ends as a failed row with the relay's before_reset message (see the
  // RelayError describe block below).
  it.each<unknown>(["", "abc123", "zzzzzzz", "HEAD~1", "a".repeat(41), "1234567; rm -rf", 1234567, ["abcdef1"], null])(
    "present but malformed to_commit %j: 400 bad_request, nothing stored, relay not called",
    async (to_commit) => {
      const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to_commit }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("bad_request");
      expect(mAppUpsert).not.toHaveBeenCalled();
      expect(mDeployCreate).not.toHaveBeenCalled();
      expect(mRelay).not.toHaveBeenCalled();
    },
  );

  it("valid abbreviated sha is forwarded to the relay unchanged, absent to_commit stays absent", async () => {
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: "abc1234", commitAfter: "1234567" });

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to_commit: "abc1234" }),
    });

    expect(res.status).toBe(200);
    expect(mRelay.mock.calls[0][0].body).toEqual({ to_commit: "abc1234" });

    mRelay.mockResolvedValueOnce({ success: true });
    const res2 = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res2.status).toBe(200);
    expect((mRelay.mock.calls[1][0].body as { to_commit?: string }).to_commit).toBeUndefined();
  });

  it("positive case unchanged: flat top-level success shape marks the row rolled_back", async () => {
    mRelay.mockResolvedValueOnce({
      deploy: { id: "relay-deploy-1" },
      success: true,
      commitBefore: "abc123",
      commitAfter: "def456",
    });

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const updateData = mDeployUpdate.mock.calls[0][0].data;
    expect(updateData.status).toBe("rolled_back");
    expect(updateData.commitBefore).toBe("abc123");
    expect(updateData.commitAfter).toBe("def456");

    const body = await res.json();
    expect(body.deploy.success).toBe(true);
  });

  // The relay's own value is spread into the answer, so the row and the answer are checked together.
  it.each<[string, unknown, string | undefined, boolean?]>([
    ["a warning", "history entry for my-app was not saved (EISDIR)", "history entry for my-app was not saved (EISDIR)"],
    ["no field", undefined, undefined],
    ["a number", 7, undefined],
    ["a blank string", " ", undefined],
    ["a string over the cap", "w".repeat(8001), "w".repeat(8000)],
    ["a string with NUL characters", "not\u0000 saved", "not saved"],
    ["a string whose cut falls inside a surrogate pair", `${"w".repeat(7999)}\u{1F600}`, "w".repeat(7999)],
    ["a string with unpaired surrogates", "not \uD800saved\uDC00", "not saved"],
    ["a warning on a failed rollback", "not saved", "not saved", false],
  ])("history warning, %s: row and answer carry only usable text", async (_label, sent, kept, success = true) => {
    mRelay.mockResolvedValueOnce({ success, commitBefore: "abc123", commitAfter: "def456", historyWarning: sent });

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    const { data } = mDeployUpdate.mock.calls[0][0];
    expect(data.status).toBe(success ? "rolled_back" : "failed");
    expect(data.historyWarning).toBe(kept);
    const body = await res.json();
    expect(body.deploy).toEqual({
      id: "deploy-1",
      success,
      commitBefore: "abc123",
      commitAfter: "def456",
      ...(kept ? { historyWarning: kept } : {}),
    });
  });
});

describe("POST /:name/rollback: relay values the database cannot store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });
    mDeployUpdate.mockResolvedValue({});
  });

  it.each<[string, unknown, string | null]>([
    ["a NUL character", "abc\u00001234", null],
    ["an unpaired surrogate", "abc\uD8001234", null],
    ["a number", 1234567, null],
    ["a surrogate pair", "abc \u{1F600}", "abc \u{1F600}"],
    ["the text unknown", "unknown", "unknown"],
  ])("commit id with %s: the row keeps the reported status", async (_label, sent, stored) => {
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: sent, commitAfter: sent });

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const { data } = mDeployUpdate.mock.calls[0][0];
    expect(data).toMatchObject({ status: "rolled_back", commitBefore: stored, commitAfter: stored });
  });

  it("a 4xx relay message is stored cleaned on the failed row", async () => {
    mRelay.mockRejectedValueOnce(new RelayError("Relay error (400): no\u0000 ref \uD800here \u{1F600}", 400));

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    expect(mDeployUpdate.mock.calls[0][0].data).toEqual({ status: "failed", log: "Relay error (400): no ref here \u{1F600}" });
  });
});

// The real reachable failure path: agent-relay answers a non-preflight
// rollback failure with HTTP 4xx `{ error }` (e.g. "no previous deploy to
// roll back to"), which relayRequest() turns into a thrown RelayError — it
// never reaches the try block's flat-shape branch above. Before this fix,
// every RelayError (regardless of status) was routed to recoverBrokenDeploy,
// whose post-deploy health probe can't distinguish "rollback never ran, app
// still healthy from the prior deploy" from "rollback succeeded" — a real,
// already-answered failure could end up recorded as a green success row.
describe("POST /:name/rollback — RelayError from the relay call itself", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });
    mDeployUpdate.mockResolvedValue({});
  });

  it("creates its Deploy row as a rollback (kind), so recovery of an older deploy of the app counts it by the rollback rule", async () => {
    mRelay.mockRejectedValueOnce(new RelayError('Relay error (400): {"error":"no previous deploy to roll back to"}', 400));

    await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(mDeployCreate).toHaveBeenCalledOnce();
    expect(mDeployCreate.mock.calls[0][0].data).toMatchObject({ status: "running", kind: "rollback" });
  });

  it("4xx RelayError: deploy row is marked failed directly, the caller gets the relay's message, and recoverBrokenDeploy is NOT invoked", async () => {
    mRelay.mockRejectedValueOnce(new RelayError('Relay error (400): {"error":"no previous deploy to roll back to"}', 400));

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("relay_error");
    expect(body.message).toContain("no previous deploy to roll back to");

    expect(mDeployUpdate).toHaveBeenCalledTimes(1);
    const updateData = mDeployUpdate.mock.calls[0][0].data;
    expect(updateData.status).toBe("failed");

    expect(mRecoverBrokenDeploy).not.toHaveBeenCalled();
  });

  it("5xx RelayError: still routed through recoverBrokenDeploy, not marked failed directly by the route", async () => {
    mRelay.mockRejectedValueOnce(new RelayError("Relay error (500): boom", 500));

    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to_commit: "abc1234" }),
    });

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("relay_error");
    expect(body.message).toContain("boom");

    expect(mRecoverBrokenDeploy).toHaveBeenCalledTimes(1);
    // A recovered rollback is judged against the commit the request named.
    expect(mRecoverBrokenDeploy.mock.calls[0][5]).toBe("rollback");
    expect(mRecoverBrokenDeploy.mock.calls[0][6]).toBe("abc1234");
    expect(mDeployUpdate).not.toHaveBeenCalled();
  });

  it("5xx RelayError with to_commit omitted (the UI button and MCP client default): recoverBrokenDeploy receives undefined as the requested commit", async () => {
    mRelay.mockRejectedValueOnce(new RelayError("Relay error (500): boom", 500));

    await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(mRecoverBrokenDeploy).toHaveBeenCalledTimes(1);
    expect(mRecoverBrokenDeploy.mock.calls[0][5]).toBe("rollback");
    expect(mRecoverBrokenDeploy.mock.calls[0][6]).toBeUndefined();
  });
});

// A blocked or failed rollback must leave the app card consistent with the
// deploy path (stream-deploy.ts finalizeDeploy: unhealthy on failure, healthy
// plus lastDeployAt only when the post-deploy health gate passes) instead of the stale value from before the
// attempt. A 5xx is handed to recoverBrokenDeploy, which owns the app status
// for that path: the route itself must not write it.
describe("POST /:name/rollback: App.status follows the rollback outcome", () => {
  const mAppUpdate = prisma.app.update as unknown as ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mAppUpdate.mockResolvedValue({});
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });
    mDeployUpdate.mockResolvedValue({});
    vi.mocked(verifyDeployHealth).mockResolvedValue({ healthy: true });
  });

  async function postRollback() {
    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    // The App.status write runs after the response is sent.
    await new Promise((r) => setTimeout(r, 0));
    return res;
  }

  it("blocked by preflight: App.status is set to unhealthy", async () => {
    mRelay.mockResolvedValueOnce({
      result: { success: false, blocked: true, preflight: PREFLIGHT_BLOCKED, commitBefore: "a", commitAfter: "a" },
    });
    const res = await postRollback();
    expect(res.status).toBe(200);
    expect(mAppUpdate).toHaveBeenCalledTimes(1);
    expect(mAppUpdate).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
  });

  it("relay-reported success:false: App.status is set to unhealthy", async () => {
    mRelay.mockResolvedValueOnce({ success: false, commitBefore: "a", commitAfter: "b" });
    await postRollback();
    expect(mAppUpdate).toHaveBeenCalledTimes(1);
    expect(mAppUpdate).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
  });

  it("success with a passing health gate: App.status is set to healthy with lastDeployAt", async () => {
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: "a", commitAfter: "b" });
    await postRollback();
    expect(verifyDeployHealth).toHaveBeenCalledTimes(1);
    expect(mAppUpdate).toHaveBeenCalledTimes(1);
    const arg = mAppUpdate.mock.calls[0][0];
    expect(arg.where).toEqual({ id: "app-a" });
    expect(arg.data.status).toBe("healthy");
    expect(arg.data.lastDeployAt).toBeInstanceOf(Date);
  });

  it("success: the health gate is called with the app's server, name and live URL", async () => {
    vi.mocked(prisma.app.findUnique).mockResolvedValueOnce({ liveUrl: "https://my-app.example" } as never);
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: "a", commitAfter: "b" });
    await postRollback();
    expect(verifyDeployHealth).toHaveBeenCalledTimes(1);
    expect(verifyDeployHealth).toHaveBeenCalledWith({ serverId: "srv-a", appName: "my-app", liveUrl: "https://my-app.example" });
  });

  it("success reported by the relay but the health gate fails: App.status is set to unhealthy", async () => {
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: "a", commitAfter: "b" });
    vi.mocked(verifyDeployHealth).mockResolvedValue({ healthy: false, reason: "service web is restarting" });
    const res = await postRollback();
    expect(res.status).toBe(200);
    expect(verifyDeployHealth).toHaveBeenCalledTimes(1);
    expect(mAppUpdate).toHaveBeenCalledTimes(1);
    expect(mAppUpdate).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
  });

  it("the response does not wait for the health gate", async () => {
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: "a", commitAfter: "b" });
    let releaseGate!: (v: { healthy: boolean }) => void;
    vi.mocked(verifyDeployHealth).mockImplementation(() => new Promise((resolve) => { releaseGate = resolve; }));
    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(verifyDeployHealth).toHaveBeenCalledTimes(1));
    expect(mAppUpdate).not.toHaveBeenCalled();
    releaseGate({ healthy: true });
    await vi.waitFor(() => expect(mAppUpdate).toHaveBeenCalledTimes(1));
  });

  it("relay-reported failure never consults the health gate", async () => {
    mRelay.mockResolvedValueOnce({ success: false });
    await postRollback();
    expect(verifyDeployHealth).not.toHaveBeenCalled();
  });

  it("a failing App.status write does not hand the finalized row to recoverBrokenDeploy and is logged with the app name", async () => {
    mRelay.mockResolvedValueOnce({ success: false });
    mAppUpdate.mockRejectedValueOnce(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await postRollback();
    expect(res.status).toBe(200);
    expect(mRecoverBrokenDeploy).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("my-app"), expect.any(Error));
    errSpy.mockRestore();
  });

  it("4xx RelayError tagged phase after_reset: row failed AND App.status is set to unhealthy", async () => {
    mRelay.mockRejectedValueOnce(
      new RelayError('Relay error (400): {"error":"Rebuild failed: boom","phase":"after_reset"}', 400),
    );
    const res = await postRollback();
    expect(res.status).toBe(400);
    expect(mDeployUpdate.mock.calls[0][0].data.status).toBe("failed");
    expect(mAppUpdate).toHaveBeenCalledTimes(1);
    expect(mAppUpdate).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
    expect(mRecoverBrokenDeploy).not.toHaveBeenCalled();
  });

  it("4xx RelayError tagged phase before_reset: row failed, App.status is left unchanged", async () => {
    mRelay.mockRejectedValueOnce(
      new RelayError('Relay error (400): {"error":"Rollback failed: bad ref","phase":"before_reset"}', 400),
    );
    const res = await postRollback();
    expect(res.status).toBe(400);
    expect(mDeployUpdate.mock.calls[0][0].data.status).toBe("failed");
    expect(mAppUpdate).not.toHaveBeenCalled();
  });

  it("4xx RelayError with no phase (older relay): App.status is left unchanged", async () => {
    mRelay.mockRejectedValueOnce(new RelayError('Relay error (400): {"error":"Rebuild failed: boom"}', 400));
    await postRollback();
    expect(mDeployUpdate).toHaveBeenCalledTimes(1);
    expect(mAppUpdate).not.toHaveBeenCalled();
  });

  it("5xx RelayError: the route writes no App.status itself (recoverBrokenDeploy owns it)", async () => {
    mRelay.mockRejectedValueOnce(new RelayError("Relay error (503): unavailable", 503));
    const res = await postRollback();
    expect(res.status).toBe(503);
    expect(mRecoverBrokenDeploy).toHaveBeenCalledTimes(1);
    expect(mAppUpdate).not.toHaveBeenCalled();
    expect(mDeployUpdate).not.toHaveBeenCalled();
  });
});

// This route drives the deploy record itself (relayRequest, then a direct
// prisma.deploy.update) instead of going through streamDeploy, so its id
// used to never enter the active-deploy registry: the periodic stuck-sweep
// (recoverStuckDeploys, startup.ts) could finalize a rollback that was
// still genuinely in flight once it aged past the 2-minute threshold. See
// deploy-panel#130.
describe("POST /:name/rollback: active-deploy registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveDeploys();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mDeployCreate.mockResolvedValue({ id: "rollback-guard-1", status: "running" });
    mDeployUpdate.mockResolvedValue({});
    mDeployUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("registers the deploy id while relayRequest is in flight, and a concurrent stuck-sweep pass does not finalize it", async () => {
    let releaseRelay!: (v: unknown) => void;
    mRelay.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseRelay = resolve;
        }),
    );

    const requestPromise = app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    await vi.waitFor(() => expect(mRelay).toHaveBeenCalledOnce());
    expect(isActiveDeploy("rollback-guard-1")).toBe(true);

    // A concurrent stuck-sweep pass, run while the rollback is still
    // in-flight: simulate the real `notIn` filter recoverStuckDeploys
    // builds so the excluded id never even reaches the finalize step.
    mDeployFindMany.mockImplementation(async (args: any) => {
      const excluded: string[] = args.where.id?.notIn ?? [];
      const candidate = {
        id: "rollback-guard-1",
        appId: "app-a",
        createdAt: new Date(0),
        log: null,
        app: { name: "my-app" },
        server: { id: "srv-a", relayUrl: null, relayToken: null },
      };
      return excluded.includes(candidate.id) ? [] : [candidate];
    });

    await recoverStuckDeploys();

    expect(mDeployUpdateMany).not.toHaveBeenCalled();

    releaseRelay({ success: true, commitBefore: "a", commitAfter: "b" });
    await requestPromise;

    expect(isActiveDeploy("rollback-guard-1")).toBe(false);
  });

  // Pins the actual hand-off HIGH-1 added: recoverBrokenDeploy polls health
  // for up to ~60s after this handler has already returned its HTTP
  // response, so the deploy id must stay registered for that whole window,
  // not just until the response settles. The route now has NO `recovering`
  // flag and a plain unconditional try/finally (registerActiveDeploy at the
  // top, releaseActiveDeploy in finally): that is only safe because
  // registration is refcounted AND recoverBrokenDeploy holds its own
  // independent registration on the same id for the duration of its run.
  // The mock below simulates that real contract (registers when invoked,
  // releases when its work settles) rather than being a bare stub, since
  // stubbing recoverBrokenDeploy away here would otherwise erase the very
  // overlap this test exists to pin. A mutant that removes the route's own
  // registerActiveDeploy at the top (relying solely on recoverBrokenDeploy's
  // hold) would surface in the FIRST test in this describe block instead,
  // whose success path has no recoverBrokenDeploy hand-off to cover for it.
  // recoverBrokenDeploy's own self-registration is pinned separately, with
  // the REAL function, in deploy-recovery.test.ts's "self-registration" and
  // "nested register/release" tests.
  it("keeps the deploy id registered while recoverBrokenDeploy is still pending after a non-4xx error hand-off", async () => {
    mRelay.mockRejectedValueOnce(new Error("connect ECONNRESET"));

    let settleRecover!: () => void;
    const controlled = new Promise<void>((resolve) => {
      settleRecover = resolve;
    });
    mRecoverBrokenDeploy.mockImplementation((deployId: string) => {
      registerActiveDeploy(deployId);
      return controlled.then(() => releaseActiveDeploy(deployId));
    });

    const requestPromise = app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    await requestPromise;
    expect(mRecoverBrokenDeploy).toHaveBeenCalledTimes(1);

    // The HTTP response has already settled (the route's own finally has
    // released its own hold), but recoverBrokenDeploy's own registration
    // has not: the id must still be registered.
    expect(isActiveDeploy("rollback-guard-1")).toBe(true);

    settleRecover();
    await controlled;
  });
});

// The route's `recoverBrokenDeploy(...)` call is fire-and-forget (see the
// comment above the call site in apps.ts): recoverBrokenDeploy's internal
// prisma calls already each carry a trailing .catch, but a throw before any
// of them (e.g. verifyDeployHealth itself rejecting) used to become an
// unhandled rejection with nothing chained here. Node >=20 treats an
// unhandled rejection as fatal by default and prod runs this as a single
// container under `restart: unless-stopped`, so this is a real crash risk,
// not just an ugly log line.
describe("POST /:name/rollback: recoverBrokenDeploy rejection is caught, not left unhandled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveDeploys();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mDeployCreate.mockResolvedValue({ id: "guard-1", status: "running" });
    mDeployUpdate.mockResolvedValue({});
  });

  it("logs and swallows a recoverBrokenDeploy rejection via its own .catch, instead of letting it propagate unhandled", async () => {
    mRelay.mockRejectedValueOnce(new Error("connect ECONNRESET"));

    let rejectRecover!: (err: Error) => void;
    const controlled = new Promise<void>((_resolve, reject) => {
      rejectRecover = reject;
    });
    mRecoverBrokenDeploy.mockReturnValue(controlled);

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(mRecoverBrokenDeploy).toHaveBeenCalledTimes(1);

    rejectRecover(new Error("verifyDeployHealth exploded"));
    // Give the .catch handler's microtask a turn to run. If the call site
    // has no .catch chained (the mutant this test exists to catch), this
    // rejection is left with no handler attached in this same synchronous
    // window, which is exactly what makes Node treat it as unhandled.
    await new Promise((r) => setTimeout(r, 0));

    const logged = consoleErrorSpy.mock.calls.some((args) =>
      String(args[0]).includes("[stuck-sweep] recoverBrokenDeploy failed"),
    );
    expect(logged).toBe(true);

    consoleErrorSpy.mockRestore();
  });
});

// This route has no app-name pattern of its own (unlike /logs, /preflight and
// /env, which reject with 400 invalid_app_name up front). Its relay path now
// comes from relayAppPath (lib/relay-path.ts), which refuses any name the
// relay itself refuses (RELAY_APP_NAME_PATTERN, mirroring agent-relay's
// APP_NAME). The refusal must surface as the same 400 the sibling routes give,
// BEFORE any App upsert, Deploy row or relay round-trip: never an unhandled
// throw and never a traversal-shaped name interpolated into the rollback URL.
describe("POST /:name/rollback: refuses an unsafe app name with 400 and no relay call", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });
    mDeployUpdate.mockResolvedValue({});
  });

  // A single URL segment the relay's rule (mirrored by the helper) rejects:
  // a dot, an encoded space, an encoded path traversal. (A bare `%2e%2e` is
  // normalised away by the router into a `..` segment that collapses the
  // path, so it never reaches the handler; an encoded traversal that keeps a
  // non-dot character, like `..x` below, does.)
  it.each(["a.b", "a%20b", "%2e%2e%2fx"])("name %j: 400 invalid_app_name, nothing stored, relay not called", async (encoded) => {
    const res = await app().request(`/servers/srv-a/apps/${encoded}/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_app_name" });
    expect(mAppUpsert).not.toHaveBeenCalled();
    expect(mDeployCreate).not.toHaveBeenCalled();
    expect(mRelay).not.toHaveBeenCalled();
    expect(mRecoverBrokenDeploy).not.toHaveBeenCalled();
  });

  // The relay accepts leading `_` and `-`, so the panel must roll those apps
  // back too: they reach the relay exactly as at the base (regression guard
  // for a helper guard stricter than the relay's).
  it.each(["_bad", "-bad"])("relay-accepted name %j reaches the relay at its rollback path", async (name) => {
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: "a", commitAfter: "b" });
    const res = await app().request(`/servers/srv-a/apps/${name}/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(mRelay).toHaveBeenCalledTimes(1);
    expect(mRelay.mock.calls[0][0].path).toBe(`/api/apps/${name}/rollback`);
  });

  it("a clean name still reaches the relay at the encoded /rollback path", async () => {
    mRelay.mockResolvedValueOnce({ success: true, commitBefore: "a", commitAfter: "b" });
    const res = await app().request("/servers/srv-a/apps/my-app/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(mRelay.mock.calls[0][0].path).toBe("/api/apps/my-app/rollback");
  });
});
