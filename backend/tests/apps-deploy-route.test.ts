import { describe, expect, it, vi, beforeEach } from "vitest";

// POST /:name/deploy and POST /bulk-deploy (apps.ts) both fire streamDeploy
// (fire-and-forget) to actually drive the deploy over the relay. Every
// existing apps-router test vi.mocks streamDeploy but none of them ever
// asserted it was actually CALLED; a route that silently dropped the call
// (e.g. lost in a refactor) would still 202 with a "running" deploy record
// and pass every test in this suite. These tests close that gap, mirroring
// the pattern already used for the delegation assertion on v1's /deploy
// route (tests/v1-api.test.ts, ~line 406) and the scheduler's stuck-sweep
// delegation (tests/scheduler.test.ts, ~line 120).

vi.mock("../src/lib/ownership.js", () => ({
  getActorContext: vi.fn(() => ({ userId: "user-a", isAdmin: false })),
  findOwnedServer: vi.fn(async () => ({ id: "srv-a", userId: "user-a" })),
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    app: {
      upsert: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn(),
    },
    deploy: {
      create: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    server: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("../src/lib/audit.js", () => ({
  audit: vi.fn(),
  getActor: vi.fn(() => "panel"),
  getActorUserId: vi.fn(() => "user-a"),
}));

// No test here may reach a relay.
vi.mock("../src/lib/relay.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/relay.js")>();
  return { ...actual, relayRequest: vi.fn().mockRejectedValue(new Error("no relay in this test")) };
});

vi.mock("../src/lib/stream-deploy.js", () => ({ streamDeploy: vi.fn() }));
vi.mock("../src/lib/deploy-recovery.js", () => ({
  recoverBrokenDeploy: vi.fn().mockResolvedValue(undefined),
  registerActiveDeploy: vi.fn(),
  releaseActiveDeploy: vi.fn(),
}));

import { prisma } from "../src/lib/prisma.js";
import { streamDeploy } from "../src/lib/stream-deploy.js";
import { relayRequest } from "../src/lib/relay.js";
import { appsRouter } from "../src/routes/apps.js";
import { getActorContext } from "../src/lib/ownership.js";
import { Hono } from "hono";

const mAppUpsert = prisma.app.upsert as unknown as ReturnType<typeof vi.fn>;
const mAppUpdate = prisma.app.update as unknown as ReturnType<typeof vi.fn>;
const mDeployCreate = prisma.deploy.create as unknown as ReturnType<typeof vi.fn>;
const mServerFindUnique = prisma.server.findUnique as unknown as ReturnType<typeof vi.fn>;
const mStreamDeploy = streamDeploy as unknown as ReturnType<typeof vi.fn>;

function app() {
  const a = new Hono();
  a.route("/servers/:serverId/apps", appsRouter as unknown as Hono);
  return a;
}

describe("apps router: streamDeploy delegation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mAppUpdate.mockResolvedValue({});
    mServerFindUnique.mockResolvedValue({
      id: "srv-a",
      relayUrl: "http://relay.example",
      relayToken: "tok",
    });
  });

  it("POST /:name/deploy calls streamDeploy exactly once", async () => {
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });

    const res = await app().request("/servers/srv-a/apps/my-app/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(202);
    // A deploy row takes the column default (`deploy`); it never names a kind.
    expect(mDeployCreate.mock.calls[0][0].data).not.toHaveProperty("kind");
    expect(mStreamDeploy).toHaveBeenCalledOnce();
    expect(mStreamDeploy).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "srv-a",
        deployId: "deploy-1",
        appId: "app-a",
        appName: "my-app",
        relayUrl: "http://relay.example",
      }),
    );
    const body = (await res.json()) as { deploy: { id: string; status: string } };
    expect(body.deploy.status).toBe("running");
  });

  it("POST /:name/deploy hands streamDeploy the app status from before the dispatch (so a blocked deploy can restore it)", async () => {
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app", status: "healthy" });
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });

    await app().request("/servers/srv-a/apps/my-app/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(mAppUpdate).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "deploying" } });
    expect(mStreamDeploy).toHaveBeenCalledWith(expect.objectContaining({ previousStatus: "healthy" }));
  });

  it("POST /bulk-deploy hands each streamDeploy the app status from before the dispatch and keeps force=false", async () => {
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app", status: "unhealthy" });
    mDeployCreate.mockResolvedValue({ id: "deploy-a", status: "running" });

    await app().request("/servers/srv-a/apps/bulk-deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apps: ["app-1"] }),
    });

    expect(mStreamDeploy).toHaveBeenCalledWith(
      expect.objectContaining({ previousStatus: "unhealthy", body: { force: false } }),
    );
  });

  describe("connect-time guard flag", () => {
    const post = (path: string, body: unknown) =>
      app().request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    beforeEach(() => {
      mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });
      mServerFindUnique.mockResolvedValue({
        id: "srv-a",
        userId: "user-a",
        relayUrl: "http://relay.example",
        relayToken: "tok",
      });
    });

    it.each([
      ["POST /:name/deploy", "/servers/srv-a/apps/my-app/deploy", {}],
      ["POST /bulk-deploy", "/servers/srv-a/apps/bulk-deploy", { apps: ["app-1"] }],
    ])("%s: an owned row deployed by its non-admin owner asks for the guard", async (_l, path, body) => {
      await post(path, body);
      expect(mStreamDeploy).toHaveBeenCalledWith(expect.objectContaining({ connectGuard: true }));
    });

    it.each([
      ["POST /:name/deploy", "/servers/srv-a/apps/my-app/deploy", {}],
      ["POST /bulk-deploy", "/servers/srv-a/apps/bulk-deploy", { apps: ["app-1"] }],
    ])("%s: an admin acting on the same row does not", async (_l, path, body) => {
      vi.mocked(getActorContext).mockReturnValue({ userId: null, isAdmin: true });
      await post(path, body);
      expect(mStreamDeploy).toHaveBeenCalledWith(expect.objectContaining({ connectGuard: false }));
      vi.mocked(getActorContext).mockReturnValue({ userId: "user-a", isAdmin: false });
    });
  });

  it("POST /bulk-deploy calls streamDeploy exactly once per app", async () => {
    mDeployCreate
      .mockResolvedValueOnce({ id: "deploy-a", status: "running" })
      .mockResolvedValueOnce({ id: "deploy-b", status: "running" });

    const res = await app().request("/servers/srv-a/apps/bulk-deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apps: ["app-1", "app-2"] }),
    });

    expect(res.status).toBe(202);
    expect(mStreamDeploy).toHaveBeenCalledTimes(2);
    const deployIds = mStreamDeploy.mock.calls.map((c) => (c[0] as { deployId: string }).deployId);
    expect(deployIds.sort()).toEqual(["deploy-a", "deploy-b"]);
    for (const [arg] of mStreamDeploy.mock.calls) {
      expect(arg).toEqual(
        expect.objectContaining({ serverId: "srv-a", relayUrl: "http://relay.example" }),
      );
    }
  });
});

// The deploy route is the one :name trigger that used to create the App row
// first and only then fail: findOrCreateApp's pattern refusal threw a plain
// Error, app.onError answered 500, and a name the local pattern refuses (a
// dot, a traversal shape) still left a row's worth of work behind it. It now
// refuses with the same 400 invalid_app_name the sibling :name routes
// answer, BEFORE findOrCreateApp or any Deploy row.
describe("apps POST /:name/deploy: refused app name answers 400 before any row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });
    mServerFindUnique.mockResolvedValue({ id: "srv-a", relayUrl: "http://relay.example", relayToken: "tok" });
  });

  // The empty name and a lone `..` segment are not reachable here: Hono will
  // not match an empty :name segment, and the URL parser collapses a `..`
  // path segment (even percent-encoded, `%2E%2E` -> `..`) before routing, so
  // that request 404s on a different path. The traversal shapes that DO
  // survive parsing (a percent-encoded `%2E%2E%2F...` stays one segment and
  // decodes into the param) and dotted names are what this route's own
  // pattern refuses. The empty/`..` shapes are pinned directly against
  // findOrCreateApp in apps-invalid-app-name-backstop.test.ts; the v1
  // route's falsy check covers the empty string there.
  it.each([
    ["my.app", "my.app"],
    ["../../etc/passwd", "%2E%2E%2F%2E%2E%2Fetc%2Fpasswd"],
    ["leading-dot segment", ".hidden"],
  ])("POST /%s/deploy: 400 invalid_app_name, no App upsert, no Deploy row, no streamDeploy", async (_label, encoded) => {
    const res = await app().request(`/servers/srv-a/apps/${encoded}/deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_app_name");
    expect(mAppUpsert).not.toHaveBeenCalled();
    expect(mDeployCreate).not.toHaveBeenCalled();
    expect(mStreamDeploy).not.toHaveBeenCalled();
  });
});

describe("apps router: request values that are refused before any lookup or write", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-a", name: "my-app" });
    mAppUpdate.mockResolvedValue({ id: "app-a" });
    mDeployCreate.mockResolvedValue({ id: "deploy-1", status: "running" });
    mServerFindUnique.mockResolvedValue({ id: "srv-a", relayUrl: "http://relay.example", relayToken: "tok" });
  });

  const lookupsAndWrites = () => [
    mAppUpsert,
    mAppUpdate,
    vi.mocked(prisma.app.findUnique),
    mDeployCreate,
    vi.mocked(prisma.deploy.findFirst),
    mServerFindUnique,
    mStreamDeploy,
  ];

  const send = (method: string, path: string, body?: string) =>
    app().request(`/servers/srv-a/apps${path}`, { method, headers: { "Content-Type": "application/json" }, body });

  const BODY_ROUTES = [
    ["PATCH", "/my-app/tag"],
    ["PATCH", "/my-app/live-url"],
    ["POST", "/my-app/deploy"],
    ["POST", "/my-app/rollback"],
    ["POST", "/bulk-deploy"],
  ] as const;
  const NON_OBJECTS = ["null", '["my-app"]', "42", '"my-app"'];

  it.each([
    ...BODY_ROUTES.flatMap(([method, path]) => NON_OBJECTS.map((body) => [method, path, body] as const)),
    ["PATCH", "/my-app/tag", "{not json"] as const,
    ["PATCH", "/my-app/tag", ""] as const,
  ])("%s %s with body %j: 400 bad_request, nothing read or written", async (method, path, body) => {
    const res = await send(method, path, body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message: "Request body must be a JSON object" });
    for (const call of lookupsAndWrites()) expect(call).not.toHaveBeenCalled();
  });

  it.each(
    (["/my-app/deploy", "/bulk-deploy"] as const).flatMap((path) =>
      (
        [
          ["force", "\"true\""],
          ["force", "1"],
          ["force", "null"],
          ["branch", "5"],
          ["branch", "null"],
          ["branch", "[\"main\"]"],
          ["ref", "{}"],
        ] as const
      ).map(([field, value]) => [path, field, value] as const),
    ),
  )("POST %s with %s %s: 400 naming the value, nothing read or written", async (path, field, value) => {
    const res = await send("POST", path, `{"apps":["my-app"],"${field}":${value}}`);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "bad_request",
      message: `${field} must be a ${field === "force" ? "boolean" : "string"}`,
    });
    for (const call of lookupsAndWrites()) expect(call).not.toHaveBeenCalled();
  });

  it("PATCH /my-app/live-url with an empty body clears the URL", async () => {
    const res = await send("PATCH", "/my-app/live-url");

    expect(res.status).toBe(200);
    expect(mAppUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { liveUrl: null } }));
  });

  it.each(["{not json", '{"liveUrl":"https://a.example"', " "])(
    "PATCH /my-app/live-url with the unparsable body %j: 400, the stored URL stays",
    async (body) => {
      const res = await send("PATCH", "/my-app/live-url", body);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request", message: "Request body must be valid JSON" });
      expect(mAppUpdate).not.toHaveBeenCalled();
    },
  );

  it("POST /my-app/deploy with an empty body keeps its meaning", async () => {
    const res = await send("POST", "/my-app/deploy");

    expect(res.status).toBe(202);
  });

  it("POST /my-app/rollback with an empty body rolls back to the previous version", async () => {
    vi.mocked(relayRequest).mockResolvedValueOnce({ success: false });

    const res = await send("POST", "/my-app/rollback");

    expect(res.status).toBe(200);
    expect(relayRequest).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/api/apps/my-app/rollback", body: { to_commit: undefined } }),
    );
  });

  it("POST /bulk-deploy with an empty body asks for the apps array", async () => {
    const res = await send("POST", "/bulk-deploy");

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message: "apps array is required" });
  });

  it.each(["A\u0000B", "A\ud800"])("PUT /my-app/env with the key %j: 400 before any write or relay call", async (key) => {
    const res = await send("PUT", "/my-app/env", JSON.stringify({ entries: [{ key, value: "v" }] }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "key must not contain a NUL character or an unpaired surrogate" });
    for (const call of [...lookupsAndWrites(), vi.mocked(relayRequest)]) expect(call).not.toHaveBeenCalled();
  });

  it.each([
    ["PATCH", "/bad%00name/tag"],
    ["PATCH", "/bad%00name/live-url"],
    ["DELETE", "/bad%00name"],
    ["GET", "/bad%00name/env/history"],
    ["GET", "/bad%00name/deploys/deploy-1"],
    ["GET", "/my-app/deploys/bad%00id"],
    ["DELETE", "/my-app/secrets/BAD%00KEY"],
  ])("%s %s: 404 not_found without a lookup", async (method, path) => {
    const res = await send(method, path, method === "PATCH" ? "{}" : undefined);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    for (const call of lookupsAndWrites()) expect(call).not.toHaveBeenCalled();
  });
});
