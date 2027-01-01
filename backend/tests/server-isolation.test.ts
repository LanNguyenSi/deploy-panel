import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    deploy: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
    },
    app: {
      findMany: vi.fn(),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    PORT: 3001,
  },
  allowedGitHubLogins: [],
}));

import { prisma } from "../src/lib/prisma.js";
import { serversRouter } from "../src/routes/servers.js";
import { deploysRouter } from "../src/routes/deploys.js";
import { auditRouter } from "../src/routes/audit.js";
import { Hono } from "hono";

const mServer = prisma.server as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};
const mDeploy = prisma.deploy as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
};
const mAuditLog = prisma.auditLog as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
};

type ActorVars = {
  Variables: { userId?: string; isAdmin?: boolean; authType?: string };
};

// Spin up a minimal app with a stub "requireAuth" that sets the actor
// directly. This mirrors what the real middleware does without dragging in
// database-backed api-key lookups.
function appFor(actor: { userId: string | null; isAdmin: boolean }) {
  const app = new Hono<ActorVars>();
  // Inject actor on every path via wildcard + all HTTP verbs. Hono's
  // `app.use("*")` isn't reliable across sub-routers' root path matches,
  // but mounting the middleware inline before each route() works.
  app.use("/*", async (c, next) => {
    if (actor.userId) c.set("userId", actor.userId);
    c.set("isAdmin", actor.isAdmin);
    await next();
  });
  app.route("/servers", serversRouter as unknown as Hono<ActorVars>);
  app.route("/deploys", deploysRouter as unknown as Hono<ActorVars>);
  app.route("/audit", auditRouter as unknown as Hono<ActorVars>);
  return app;
}

describe("deploy-panel per-user isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("admin sees every server (no where.userId filter)", async () => {
    mServer.findMany.mockResolvedValue([]);
    await appFor({ userId: null, isAdmin: true }).request("/servers");
    const where = mServer.findMany.mock.calls[0]?.[0]?.where ?? {};
    expect(where.userId).toBeUndefined();
  });

  it("non-admin server list carries where.userId = actor.userId", async () => {
    mServer.findMany.mockResolvedValue([]);
    await appFor({ userId: "user-a", isAdmin: false }).request("/servers");
    const where = mServer.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.userId).toBe("user-a");
  });

  it("non-admin GET /servers/:id returns 404 for a server owned by another user", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-b",
      userId: "user-b",
      name: "b",
      host: "b.example",
      status: "online",
      relayUrl: null,
      relayToken: null,
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/srv-b",
    );
    expect(res.status).toBe(404);
  });

  it("non-admin can GET their own server", async () => {
    // findOwnedServer issues one findUnique; the route then issues a second
    // with the include payload.
    mServer.findUnique.mockResolvedValue({
      id: "srv-a",
      userId: "user-a",
      name: "a",
      host: "a.example",
      status: "online",
      relayUrl: null,
      relayToken: null,
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/srv-a",
    );
    expect(res.status).toBe(200);
  });

  it("non-admin POST /servers stamps actor.userId on create", async () => {
    mServer.findUnique.mockResolvedValue(null);
    mServer.create.mockResolvedValue({
      id: "srv-new",
      userId: "user-a",
      name: "n",
      host: "n.example",
      status: "unknown",
      relayUrl: null,
      relayToken: null,
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "n", host: "n.example" }),
      },
    );

    expect(res.status).toBe(201);
    const createArg = mServer.create.mock.calls[0]?.[0];
    expect(createArg?.data?.userId).toBe("user-a");
  });

  it("non-admin PATCH /servers/:id refuses to mutate another user's server", async () => {
    mServer.findUnique.mockResolvedValue({
      id: "srv-b",
      userId: "user-b",
      name: "b",
      host: "b.example",
      status: "online",
      relayUrl: null,
      relayToken: null,
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/servers/srv-b",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "hijacked" }),
      },
    );

    expect(res.status).toBe(404);
    expect(mServer.update).not.toHaveBeenCalled();
  });

  it.each([
    { name: "their own server", server: { id: "srv-a", userId: "user-a" }, status: 200 },
    { name: "another user's server", server: { id: "srv-a", userId: "user-b" }, status: 404 },
    { name: "an admin-shared server", server: { id: "srv-a", userId: null }, status: 404 },
    { name: "an unknown server", server: null, status: 404 },
  ])("non-admin GET /servers/:id/metrics of $name answers $status", async ({ server, status }) => {
    mServer.findUnique.mockResolvedValue(server);
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/servers/srv-a/metrics?range=24h");
    expect(res.status).toBe(status);
    // Samples of a server the actor may not see are never read.
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  it("non-admin deploy list inherits ownership filter via server relation", async () => {
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(0);

    await appFor({ userId: "user-a", isAdmin: false }).request("/deploys");

    const where = mDeploy.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.server).toEqual({ userId: "user-a" });
  });

  it("non-admin GET /deploys/:id returns 404 when parent server is foreign", async () => {
    mDeploy.findUnique.mockResolvedValue({
      id: "d1",
      status: "success",
      serverId: "srv-b",
      appId: "app-b",
      commitBefore: null,
      commitAfter: null,
      duration: null,
      log: null,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: "b", repoUrl: null, branch: "main" },
      server: { name: "b", host: "b.example", userId: "user-b" },
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/deploys/d1",
    );
    expect(res.status).toBe(404);
  });

  it("admin POST /servers creates with userId=null (admin-shared)", async () => {
    mServer.findUnique.mockResolvedValue(null);
    mServer.create.mockResolvedValue({
      id: "srv-admin",
      userId: null,
      name: "admin-host",
      host: "admin.example",
      status: "unknown",
      relayUrl: null,
      relayToken: null,
      sshKeyPath: null,
      lastSeenAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await appFor({ userId: null, isAdmin: true }).request(
      "/servers",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "admin-host", host: "admin.example" }),
      },
    );

    expect(res.status).toBe(201);
    const createArg = mServer.create.mock.calls[0]?.[0];
    // Strict null: must NOT be undefined (Prisma would drop it silently if
    // so, leaving the column empty which is technically the same but
    // semantically muddier).
    expect(createArg?.data?.userId).toBeNull();
  });

  it("/api/audit scopes non-admin query to actorUserId = their own", async () => {
    const auditLog = prisma.auditLog as unknown as {
      findMany: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
    };

    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      "/audit",
    );
    expect(res.status).toBe(200);

    const where = auditLog.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.actorUserId).toBe("user-a");
  });

  it("/api/audit admin sees everything (no actorUserId filter)", async () => {
    const auditLog = prisma.auditLog as unknown as {
      findMany: ReturnType<typeof vi.fn>;
    };

    await appFor({ userId: null, isAdmin: true }).request("/audit");

    const where = auditLog.findMany.mock.calls[0]?.[0]?.where ?? {};
    expect(where.actorUserId).toBeUndefined();
  });
});

// One rule for limit/offset on /api/audit and /api/deploys: absent or empty
// means the route default, decimal digits only, anything else is a 400 and
// no rows are read. The mocked findMany ignores take/skip, so the assertions
// are on the take/skip it received, the status and the body.
describe("list pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const routes = [
    { path: "/audit", mock: () => mAuditLog, defaultLimit: 100, maxLimit: 500, bodyLimit: true },
    { path: "/deploys", mock: () => mDeploy, defaultLimit: 50, maxLimit: 200, bodyLimit: false },
  ] as const;
  const badValues = ["abc", "-1", "1.5", "1e3", "Infinity", "0x10", " 5", "5 ", "+5"];

  function stubRows() {
    mAuditLog.findMany.mockResolvedValue([]);
    mAuditLog.count.mockResolvedValue(7);
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(7);
  }

  for (const route of routes) {
    for (const param of ["limit", "offset"] as const) {
      for (const value of badValues) {
        it(`${route.path} ${param}=${JSON.stringify(value)}: 400 bad_request naming ${param}, no read`, async () => {
          stubRows();
          const res = await appFor({ userId: null, isAdmin: true }).request(
            `${route.path}?${param}=${encodeURIComponent(value)}`,
          );
          expect(res.status).toBe(400);
          const body = (await res.json()) as { error: string; message: string };
          expect(body.error).toBe("bad_request");
          expect(body.message).toContain(param);
          expect(route.mock().findMany).not.toHaveBeenCalled();
          expect(route.mock().count).not.toHaveBeenCalled();
        });
      }
    }

    it(`${route.path} absent limit/offset: defaults ${route.defaultLimit}/0`, async () => {
      stubRows();
      const res = await appFor({ userId: null, isAdmin: true }).request(route.path);
      expect(res.status).toBe(200);
      const arg = route.mock().findMany.mock.calls[0]?.[0];
      expect(arg.take).toBe(route.defaultLimit);
      expect(arg.skip).toBe(0);
      const body = (await res.json()) as { total: number; limit?: number; offset?: number };
      expect(body.total).toBe(7);
      if (route.bodyLimit) {
        expect(body.limit).toBe(route.defaultLimit);
        expect(body.offset).toBe(0);
      }
    });

    it(`${route.path} empty limit/offset: defaults ${route.defaultLimit}/0`, async () => {
      stubRows();
      const res = await appFor({ userId: null, isAdmin: true }).request(`${route.path}?limit=&offset=`);
      expect(res.status).toBe(200);
      const arg = route.mock().findMany.mock.calls[0]?.[0];
      expect(arg.take).toBe(route.defaultLimit);
      expect(arg.skip).toBe(0);
      if (route.bodyLimit) {
        const body = (await res.json()) as { limit: number; offset: number };
        expect(body.limit).toBe(route.defaultLimit);
        expect(body.offset).toBe(0);
      }
    });

    it(`${route.path} bad limit with valid offset: 400 bad_request naming limit, no read`, async () => {
      stubRows();
      const res = await appFor({ userId: null, isAdmin: true }).request(`${route.path}?limit=abc&offset=1`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("bad_request");
      expect(body.message).toContain("limit");
      expect(route.mock().findMany).not.toHaveBeenCalled();
      expect(route.mock().count).not.toHaveBeenCalled();
    });

    it(`${route.path} limit=0: take 0 with the correct total`, async () => {
      stubRows();
      const res = await appFor({ userId: null, isAdmin: true }).request(`${route.path}?limit=0`);
      expect(res.status).toBe(200);
      expect(route.mock().findMany.mock.calls[0]?.[0].take).toBe(0);
      expect(((await res.json()) as { total: number }).total).toBe(7);
    });

    it(`${route.path} limit above the maximum, however large: capped at ${route.maxLimit}`, async () => {
      stubRows();
      for (const value of [String(route.maxLimit + 1), "999999999999999999999999999999"]) {
        vi.clearAllMocks();
        stubRows();
        const res = await appFor({ userId: null, isAdmin: true }).request(`${route.path}?limit=${value}`);
        expect(res.status).toBe(200);
        expect(route.mock().findMany.mock.calls[0]?.[0].take).toBe(route.maxLimit);
        if (route.bodyLimit) {
          const body = (await res.json()) as { limit: number; offset: number };
          expect(body.limit).toBe(route.maxLimit);
          expect(body.offset).toBe(0);
        }
      }
    });

    it(`${route.path} offset=2147483647 applied; 2147483648 is 400`, async () => {
      stubRows();
      const ok = await appFor({ userId: null, isAdmin: true }).request(`${route.path}?offset=2147483647`);
      expect(ok.status).toBe(200);
      expect(route.mock().findMany.mock.calls[0]?.[0].skip).toBe(2147483647);

      vi.clearAllMocks();
      stubRows();
      const res = await appFor({ userId: null, isAdmin: true }).request(`${route.path}?offset=2147483648`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("bad_request");
      expect(body.message).toContain("offset");
      expect(route.mock().findMany).not.toHaveBeenCalled();

      vi.clearAllMocks();
      stubRows();
      const huge = await appFor({ userId: null, isAdmin: true }).request(
        `${route.path}?offset=${"9".repeat(400)}`,
      );
      expect(huge.status).toBe(400);
      const hugeBody = (await huge.json()) as { error: string; message: string };
      expect(hugeBody.error).toBe("bad_request");
      expect(hugeBody.message).toContain("offset");
      expect(route.mock().findMany).not.toHaveBeenCalled();
      expect(route.mock().count).not.toHaveBeenCalled();
    });

    it(`${route.path} explicit limit and offset applied`, async () => {
      stubRows();
      const res = await appFor({ userId: null, isAdmin: true }).request(`${route.path}?limit=25&offset=10`);
      expect(res.status).toBe(200);
      const arg = route.mock().findMany.mock.calls[0]?.[0];
      expect(arg.take).toBe(25);
      expect(arg.skip).toBe(10);
      if (route.bodyLimit) {
        const body = (await res.json()) as { limit: number; offset: number };
        expect(body.limit).toBe(25);
        expect(body.offset).toBe(10);
      }
    });
  }
});

describe("audit filter and server ids with a NUL character", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const admin = { userId: null, isAdmin: true };

  it("/api/audit?action= answers 400 without a lookup", async () => {
    const res = await appFor(admin).request("/audit?action=a%00");

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "bad_request",
      message: "action must not contain a NUL character or an unpaired surrogate",
    });
    for (const call of Object.values(prisma.auditLog)) expect(call).not.toHaveBeenCalled();
  });

  it.each(["GET", "DELETE"])("%s /servers/:id answers 404 without a lookup", async (method) => {
    const res = await appFor(admin).request("/servers/a%00", { method });

    expect(res.status).toBe(404);
    expect(mServer.findUnique).not.toHaveBeenCalled();
    expect(mServer.delete).not.toHaveBeenCalled();
  });
});
