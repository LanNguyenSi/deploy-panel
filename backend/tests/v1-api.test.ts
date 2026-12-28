import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
    },
    app: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    deploy: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
    appSecret: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
}));

// relayRequest is stubbed, but RelayError and envUnreadableRelayMessage stay
// the real ones (via the importOriginal spread): the preflight route runs the
// real required-env gate, which recognises the relay's env-unreadable 409
// through the real envUnreadableRelayMessage and instanceof, so stubbing them
// here would let a 409 be misread.
vi.mock("../src/lib/relay.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/relay.js")>();
  return { ...actual, relayRequest: vi.fn() };
});

vi.mock("../src/lib/stream-deploy.js", () => ({
  streamDeploy: vi.fn(),
}));

vi.mock("../src/lib/post-deploy-gate.js", () => ({
  verifyDeployHealth: vi.fn().mockResolvedValue({ healthy: true }),
}));

vi.mock("../src/lib/audit.js", () => ({
  audit: vi.fn(),
  getActorUserId: vi.fn().mockReturnValue(null),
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

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    PORT: 3001,
    TRUSTED_RELAY_SERVER_IDS: [] as string[],
  },
}));

import { prisma } from "../src/lib/prisma.js";
import { relayRequest, RelayError } from "../src/lib/relay.js";
import { streamDeploy } from "../src/lib/stream-deploy.js";
import { verifyDeployHealth } from "../src/lib/post-deploy-gate.js";
import {
  recoverBrokenDeploy,
  registerActiveDeploy,
  releaseActiveDeploy,
  isActiveDeploy,
  clearActiveDeploys,
} from "../src/lib/deploy-recovery.js";
import { recoverStuckDeploys } from "../src/lib/startup.js";
import { v1Router } from "../src/routes/v1.js";
import { appsRouter } from "../src/routes/apps.js";
import { deploysRouter } from "../src/routes/deploys.js";
import { provisionAndCheckAppSecrets } from "../src/lib/provision-secrets.js";
import { ConnectDeniedError } from "../src/lib/connect-guard.js";
import { __resetSecretCryptoStateForTests, encryptSecretValue } from "../src/lib/secret-crypto.js";
import { Hono } from "hono";
import { serverStore, type StoredServer } from "./helpers/server-store.js";

type ActorVars = {
  Variables: {
    userId?: string;
    isAdmin?: boolean;
    authType?: string;
    apiKeyName?: string;
  };
};

const mServer = prisma.server as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  findFirst: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
};
const mApp = prisma.app as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};
const mDeploy = prisma.deploy as unknown as {
  create: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  findMany: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  updateMany: ReturnType<typeof vi.fn>;
  findFirst: ReturnType<typeof vi.fn>;
};

function appFor(actor: { userId: string | null; isAdmin: boolean }) {
  const app = new Hono<ActorVars>();
  app.use("/*", async (c, next) => {
    if (actor.userId) c.set("userId", actor.userId);
    c.set("isAdmin", actor.isAdmin);
    c.set("authType", "panel");
    await next();
  });
  app.route("/", v1Router as any);
  return app;
}

// Reusable fixtures
const ownedServer = {
  id: "srv-a",
  userId: "user-a",
  name: "my-server",
  host: "a.example",
  relayUrl: "http://relay.example",
  relayToken: "relay-tok",
  status: "online",
  lastSeenAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  sshKeyPath: null,
  hostKeySha256: null,
  relayMode: null,
  relayDir: null,
  relayComposeFile: null,
};

const appRecord = {
  id: "app-a",
  name: "my-app",
  serverId: "srv-a",
  path: "/apps/my-app",
  status: "healthy",
  tag: null,
  lastDeployAt: null,
  repoUrl: null,
  branch: "main",
  health: null,
  liveUrl: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

/** Puts `rows`, in this order, behind the server lookups. */
function useServers(...rows: StoredServer[]) {
  const store = serverStore(rows);
  mServer.findFirst.mockImplementation(store.findFirst);
  mServer.findMany.mockImplementation(store.findMany);
  mServer.findUnique.mockImplementation(store.findUnique);
}

// ── Shared app-secrets harness ────────────────────────────────────────────────
//
// The tests that run the REAL lib/app-secrets.ts (the preflight blocks, the
// masked-listing and provisioning blocks below) share this: the store is the
// prisma.appSecret.findMany stand-in above, the cipher is the real one, and
// nothing here looks at the arguments findMany was called with — the scope of
// each read is proven by what the caller gets back, not by the query it sent.
const PANEL_KEY = "the-key-the-panel-runs-with";
const mSecretRows = (prisma as any).appSecret.findMany as ReturnType<typeof vi.fn>;

type StoredRow = { appId: string; key: string; valueCiphertext: string; updatedAt?: Date };
/** Answers like the table would: the rows `where.appId` names (every row without it), sorted only when asked. */
const storeRows = (rows: StoredRow[]) =>
  mSecretRows.mockImplementation(async ({ where, orderBy }: { where?: { appId?: string }; orderBy?: { key?: string } }) => {
    const found = rows.filter((row) => where?.appId === undefined || row.appId === where.appId);
    return orderBy?.key === "asc" ? found.sort((a, b) => a.key.localeCompare(b.key)) : found;
  });

const useKey = (key: string) => {
  vi.stubEnv("APP_SECRETS_KEY", key);
  __resetSecretCryptoStateForTests();
};
const sealedUnder = (plaintext: string, key: string) => {
  useKey(key);
  return encryptSecretValue(plaintext);
};

// ── GET /servers ownership ────────────────────────────────────────────────────

describe("v1 GET /servers — ownership filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("admin actor: unfiltered query (no where.userId or where.id restriction)", async () => {
    mServer.findMany.mockResolvedValue([]);
    await appFor({ userId: null, isAdmin: true }).request("/servers");
    const where = mServer.findMany.mock.calls[0]?.[0]?.where ?? {};
    expect(where.userId).toBeUndefined();
    expect(where.id).toBeUndefined();
  });

  it("non-admin with userId: where.userId === actor.userId", async () => {
    mServer.findMany.mockResolvedValue([]);
    await appFor({ userId: "user-a", isAdmin: false }).request("/servers");
    const where = mServer.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.userId).toBe("user-a");
  });

  it("non-admin WITHOUT userId: __no_access__ fallback (safety branch — must match nothing)", async () => {
    mServer.findMany.mockResolvedValue([]);
    await appFor({ userId: null, isAdmin: false }).request("/servers");
    const where = mServer.findMany.mock.calls[0]?.[0]?.where;
    // Must carry `id: "__no_access__"` so the query matches zero rows even
    // when no userId is bound — prevents accidental all-rows exposure.
    expect(where?.id).toBe("__no_access__");
    expect(where?.userId).toBeUndefined();
  });
});

// ── GET /apps ownership ───────────────────────────────────────────────────────

describe("v1 GET /apps — ownership filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("admin actor: no where.server filter", async () => {
    mApp.findMany.mockResolvedValue([]);
    await appFor({ userId: null, isAdmin: true }).request("/apps");
    const where = mApp.findMany.mock.calls[0]?.[0]?.where ?? {};
    expect(where.server).toBeUndefined();
  });

  it("non-admin with userId: apps filtered through server ownership", async () => {
    mApp.findMany.mockResolvedValue([]);
    await appFor({ userId: "user-a", isAdmin: false }).request("/apps");
    const where = mApp.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.server).toEqual({ userId: "user-a" });
  });

  it("non-admin WITHOUT userId: __no_access__ fallback in server filter", async () => {
    mApp.findMany.mockResolvedValue([]);
    await appFor({ userId: null, isAdmin: false }).request("/apps");
    const where = mApp.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.server).toEqual({ userId: "__no_access__" });
  });

  // Regression coverage for the MCP name-resolution fix: server_id used to
  // be passed straight into a raw Prisma `{ serverId }` filter, so a server
  // NAME (rather than its id) silently matched zero apps. It must now
  // resolve through findOwnedServerByIdOrName like the other v1 routes.
  it("server_id=<name>: resolves via findOwnedServerByIdOrName and filters by the resolved id", async () => {
    useServers(ownedServer);
    mApp.findMany.mockResolvedValue([]);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/apps?server_id=my-server");

    expect(res.status).toBe(200);
    const where = mApp.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.serverId).toBe("srv-a");
  });

  it("server_id=<id>: resolves the same way when passed the server's actual id", async () => {
    useServers(ownedServer);
    mApp.findMany.mockResolvedValue([]);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/apps?server_id=srv-a");

    expect(res.status).toBe(200);
    const where = mApp.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.serverId).toBe("srv-a");
  });

  it("server_id that does not resolve (unowned or unknown): 404s like the five sibling v1 routes, without ever calling app.findMany with a raw unresolved filter", async () => {
    mServer.findFirst.mockResolvedValue(null);
    mServer.findMany.mockResolvedValue([]);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/apps?server_id=nope");

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not_found");
    expect(body.message).toContain("nope");
    expect(mApp.findMany).not.toHaveBeenCalled();
  });
});

// ── GET /deploys ownership ────────────────────────────────────────────────────

describe("v1 GET /deploys — ownership filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("admin actor: no where.server filter", async () => {
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(0);
    await appFor({ userId: null, isAdmin: true }).request("/deploys");
    const where = mDeploy.findMany.mock.calls[0]?.[0]?.where ?? {};
    expect(where.server).toBeUndefined();
  });

  it("non-admin with userId: deploys filtered through server ownership", async () => {
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(0);
    await appFor({ userId: "user-a", isAdmin: false }).request("/deploys");
    const where = mDeploy.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.server).toEqual({ userId: "user-a" });
  });

  it("non-admin WITHOUT userId: __no_access__ fallback in deploys server filter", async () => {
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(0);
    await appFor({ userId: null, isAdmin: false }).request("/deploys");
    const where = mDeploy.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.server).toEqual({ userId: "__no_access__" });
  });

  // Regression coverage for the same name-resolution fix as GET /apps
  // (backend/src/routes/v1.ts): server_id used to be passed straight into
  // a raw Prisma `{ serverId }` filter, so a server NAME silently matched
  // zero deploys. It must now resolve through findOwnedServerByIdOrName
  // like the other v1 routes.
  it("server_id=<name>: resolves via findOwnedServerByIdOrName and filters by the resolved id", async () => {
    useServers(ownedServer);
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(0);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploys?server_id=my-server");

    expect(res.status).toBe(200);
    const where = mDeploy.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.serverId).toBe("srv-a");
  });

  it("server_id=<id>: resolves the same way when passed the server's actual id", async () => {
    useServers(ownedServer);
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(0);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploys?server_id=srv-a");

    expect(res.status).toBe(200);
    const where = mDeploy.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.serverId).toBe("srv-a");
  });

  it("server_id that does not resolve (unowned or unknown): 404s without ever calling deploy.findMany with a raw unresolved filter", async () => {
    mServer.findFirst.mockResolvedValue(null);
    mServer.findMany.mockResolvedValue([]);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploys?server_id=nope");

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not_found");
    expect(body.message).toContain("nope");
    expect(mDeploy.findMany).not.toHaveBeenCalled();
  });

  it("server_id belonging to a different owner: 404, deploy.findMany not called", async () => {
    useServers({ ...ownedServer, userId: "user-b" });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploys?server_id=my-server");

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not_found");
    expect(mDeploy.findMany).not.toHaveBeenCalled();
  });

  it("app_id stays a raw Prisma filter (no name resolution attempted)", async () => {
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(0);

    await appFor({ userId: "user-a", isAdmin: false }).request("/deploys?app_id=app-a");

    const where = mDeploy.findMany.mock.calls[0]?.[0]?.where;
    expect(where?.appId).toBe("app-a");
    expect(mServer.findFirst).not.toHaveBeenCalled();
  });
});

// The same limit/offset rule as the other list routes: absent or empty means
// the default (50/0), decimal digits only, anything else is a 400 and no
// rows are read. The mocked findMany ignores take/skip, so the assertions
// are on the take/skip it received, the status and the body.
describe("v1 GET /deploys — pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(7);
  });

  for (const param of ["limit", "offset"] as const) {
    for (const value of ["abc", "-1", "1.5", "1e3", "Infinity", "0x10", " 5", "5 ", "+5"]) {
      it(`${param}=${JSON.stringify(value)}: 400 bad_request naming ${param}, no read`, async () => {
        const res = await appFor({ userId: null, isAdmin: true }).request(
          `/deploys?${param}=${encodeURIComponent(value)}`,
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string; message: string };
        expect(body.error).toBe("bad_request");
        expect(body.message).toContain(param);
        expect(mDeploy.findMany).not.toHaveBeenCalled();
        expect(mDeploy.count).not.toHaveBeenCalled();
      });
    }
  }

  it("absent limit/offset: defaults 50/0", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys");
    expect(res.status).toBe(200);
    const arg = mDeploy.findMany.mock.calls[0]?.[0];
    expect(arg.take).toBe(50);
    expect(arg.skip).toBe(0);
    expect(((await res.json()) as { total: number }).total).toBe(7);
  });

  it("empty limit/offset: defaults 50/0", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?limit=&offset=");
    expect(res.status).toBe(200);
    const arg = mDeploy.findMany.mock.calls[0]?.[0];
    expect(arg.take).toBe(50);
    expect(arg.skip).toBe(0);
  });

  it("bad limit with valid offset: 400 bad_request naming limit, no read", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?limit=abc&offset=1");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toContain("limit");
    expect(mDeploy.findMany).not.toHaveBeenCalled();
    expect(mDeploy.count).not.toHaveBeenCalled();
  });

  it("limit=0: take 0 with the correct total", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?limit=0");
    expect(res.status).toBe(200);
    expect(mDeploy.findMany.mock.calls[0]?.[0].take).toBe(0);
    expect(((await res.json()) as { total: number }).total).toBe(7);
  });

  it("limit above the maximum, however large: capped at 200", async () => {
    for (const value of ["201", "999999999999999999999999999999"]) {
      vi.clearAllMocks();
      mDeploy.findMany.mockResolvedValue([]);
      mDeploy.count.mockResolvedValue(7);
      const res = await appFor({ userId: null, isAdmin: true }).request(`/deploys?limit=${value}`);
      expect(res.status).toBe(200);
      expect(mDeploy.findMany.mock.calls[0]?.[0].take).toBe(200);
    }
  });

  it("offset=2147483647 applied; 2147483648 is 400", async () => {
    const ok = await appFor({ userId: null, isAdmin: true }).request("/deploys?offset=2147483647");
    expect(ok.status).toBe(200);
    expect(mDeploy.findMany.mock.calls[0]?.[0].skip).toBe(2147483647);

    vi.clearAllMocks();
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(7);
    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?offset=2147483648");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toContain("offset");
    expect(mDeploy.findMany).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(7);
    const huge = await appFor({ userId: null, isAdmin: true }).request(
      `/deploys?offset=${"9".repeat(400)}`,
    );
    expect(huge.status).toBe(400);
    const hugeBody = (await huge.json()) as { error: string; message: string };
    expect(hugeBody.error).toBe("bad_request");
    expect(hugeBody.message).toContain("offset");
    expect(mDeploy.findMany).not.toHaveBeenCalled();
    expect(mDeploy.count).not.toHaveBeenCalled();
  });

  it("explicit limit and offset applied", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?limit=25&offset=10");
    expect(res.status).toBe(200);
    const arg = mDeploy.findMany.mock.calls[0]?.[0];
    expect(arg.take).toBe(25);
    expect(arg.skip).toBe(10);
  });
});

// GET /deploys?app=<name>: filters by the related App's NAME (app_id stays
// the id filter). App.name is unique per server, not globally (schema.prisma),
// so without server_id several same-named apps on different servers all
// match; with server_id the match is that server's app of that name.
describe("v1 GET /deploys - app name filter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function deployRows(spec: Array<{ id: string; appName: string; serverId: string; serverUserId: string }>) {
    return spec.map((s) => ({
      id: s.id,
      serverId: s.serverId,
      appId: `app-${s.serverId}-${s.appName}`,
      status: "success",
      commitBefore: null,
      commitAfter: null,
      duration: null,
      log: null,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: s.appName },
      server: { name: s.serverId },
      _serverUserId: s.serverUserId,
    }));
  }

  // findMany/count pair honouring the where parts these tests pin:
  // serverId, appId, app.name and the server.userId ownership scope.
  function mockDeployQuery(rows: ReturnType<typeof deployRows>) {
    const match = (args: any) => {
      const where = args?.where ?? {};
      return rows.filter((r) =>
        (where.serverId === undefined || r.serverId === where.serverId) &&
        (where.appId === undefined || r.appId === where.appId) &&
        (where.app === undefined || r.app.name === where.app.name) &&
        (where.server === undefined || r._serverUserId === where.server.userId),
      );
    };
    mDeploy.findMany.mockImplementation((args: any) => Promise.resolve(match(args)));
    mDeploy.count.mockImplementation((args: any) => Promise.resolve(match(args).length));
  }

  it("?app=<name> with two apps on one server: only the named app's deploys come back", async () => {
    mockDeployQuery(deployRows([
      { id: "d1", appName: "alpha", serverId: "srv-a", serverUserId: "user-a" },
      { id: "d2", appName: "beta", serverId: "srv-a", serverUserId: "user-a" },
      { id: "d3", appName: "alpha", serverId: "srv-a", serverUserId: "user-a" },
    ]));

    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?app=alpha");
    const body = (await res.json()) as { deploys: Array<{ id: string; app: string }>; total: number };

    expect(res.status).toBe(200);
    expect(body.deploys.map((d) => d.id)).toEqual(["d1", "d3"]);
    expect(body.deploys.every((d) => d.app === "alpha")).toBe(true);
    expect(body.total).toBe(2);
    const where = mDeploy.findMany.mock.calls[0][0].where;
    expect(where.app).toEqual({ name: "alpha" });
    expect(where.appId).toBeUndefined();
  });

  it("same name on two servers, no server_id: matches across servers (documented cross-server behaviour)", async () => {
    mockDeployQuery(deployRows([
      { id: "d1", appName: "alpha", serverId: "srv-a", serverUserId: "user-a" },
      { id: "d2", appName: "alpha", serverId: "srv-b", serverUserId: "user-a" },
    ]));

    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?app=alpha");
    const body = (await res.json()) as { deploys: Array<{ id: string }>; total: number };

    expect(res.status).toBe(200);
    expect(body.deploys.map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(body.total).toBe(2);
    const where = mDeploy.findMany.mock.calls[0][0].where;
    expect(where.app).toEqual({ name: "alpha" });
    expect(where.serverId).toBeUndefined();
  });

  it("same name on two servers, with server_id: only that server's deploys", async () => {
    mockDeployQuery(deployRows([
      { id: "d1", appName: "alpha", serverId: "srv-a", serverUserId: "user-a" },
      { id: "d2", appName: "alpha", serverId: "srv-b", serverUserId: "user-a" },
    ]));
    mServer.findFirst.mockResolvedValue(ownedServer);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploys?app=alpha&server_id=srv-a");
    const body = (await res.json()) as { deploys: Array<{ id: string }>; total: number };

    expect(res.status).toBe(200);
    expect(body.deploys.map((d) => d.id)).toEqual(["d1"]);
    expect(body.total).toBe(1);
    const where = mDeploy.findMany.mock.calls[0][0].where;
    expect(where.app).toEqual({ name: "alpha" });
    expect(where.serverId).toBe("srv-a");
  });

  it("app + app_id together: 400 bad_request, no query issued", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?app=alpha&app_id=app-a");

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(mDeploy.findMany).not.toHaveBeenCalled();
    expect(mDeploy.count).not.toHaveBeenCalled();
  });

  it("app that violates APP_NAME_PATTERN: 400 bad_request, no query issued", async () => {
    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?app=../etc");

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("bad_request");
    expect(mDeploy.findMany).not.toHaveBeenCalled();
  });

  it("non-admin with app: the server ownership scope still applies (only own servers' deploys)", async () => {
    mockDeployQuery(deployRows([
      { id: "d1", appName: "alpha", serverId: "srv-a", serverUserId: "user-a" },
      { id: "d2", appName: "alpha", serverId: "srv-b", serverUserId: "user-b" },
    ]));

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploys?app=alpha");
    const body = (await res.json()) as { deploys: Array<{ id: string }>; total: number };

    expect(res.status).toBe(200);
    expect(body.deploys.map((d) => d.id)).toEqual(["d1"]);
    expect(body.total).toBe(1);
    const where = mDeploy.findMany.mock.calls[0][0].where;
    expect(where.server).toEqual({ userId: "user-a" });
    expect(where.app).toEqual({ name: "alpha" });
  });

  it("non-admin WITHOUT userId plus app: __no_access__ scope still applies", async () => {
    mockDeployQuery(deployRows([
      { id: "d1", appName: "alpha", serverId: "srv-a", serverUserId: "user-a" },
    ]));

    const res = await appFor({ userId: null, isAdmin: false }).request("/deploys?app=alpha");
    const body = (await res.json()) as { deploys: Array<{ id: string }>; total: number };

    expect(res.status).toBe(200);
    expect(body.deploys).toEqual([]);
    expect(body.total).toBe(0);
    expect(mDeploy.findMany.mock.calls[0][0].where.server).toEqual({ userId: "__no_access__" });
  });

  it("unknown query parameters are ignored, not an error", async () => {
    mockDeployQuery(deployRows([
      { id: "d1", appName: "alpha", serverId: "srv-a", serverUserId: "user-a" },
    ]));

    const res = await appFor({ userId: null, isAdmin: true }).request("/deploys?app=alpha&bogus=1&app_extra=x");
    const body = (await res.json()) as { deploys: Array<{ id: string }> };

    expect(res.status).toBe(200);
    expect(body.deploys.map((d) => d.id)).toEqual(["d1"]);
    const where = mDeploy.findMany.mock.calls[0][0].where;
    expect(Object.keys(where).sort()).toEqual(["app"]);
  });
});

// ── POST /deploy ──────────────────────────────────────────────────────────────

describe("v1 POST /deploy — core flow and ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("owned server: deploy.create with status=running, correct serverId/appId, and streamDeploy invoked", async () => {
    const deployRecord = { id: "deploy-1", status: "running", serverId: "srv-a", appId: "app-a" };
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mDeploy.create.mockResolvedValue(deployRecord);
    mApp.update.mockResolvedValue({});

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });

    expect(res.status).toBe(202);
    expect(mDeploy.create).toHaveBeenCalledOnce();
    const createData = mDeploy.create.mock.calls[0][0].data;
    expect(createData.status).toBe("running");
    expect(createData.serverId).toBe("srv-a");
    expect(createData.appId).toBe("app-a");
    // A deploy row takes the column default (`deploy`); only rollbacks and
    // refused scheduled rows name their kind.
    expect(createData).not.toHaveProperty("kind");
    expect(mApp.update).toHaveBeenCalledOnce();
    expect(streamDeploy).toHaveBeenCalledOnce();
    expect(streamDeploy).toHaveBeenCalledWith(expect.objectContaining({ previousStatus: appRecord.status }));

    const body = (await res.json()) as { deploy: { id: string; status: string } };
    expect(body.deploy.status).toBe("running");
  });

  it("non-owned server: 404, no deploy created (ownership gate)", async () => {
    // Server exists but belongs to a different user, so it does not resolve
    useServers({ ...ownedServer, id: "srv-b", userId: "user-b" });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "srv-b", app: "my-app" }),
    });

    expect(res.status).toBe(404);
    expect(mDeploy.create).not.toHaveBeenCalled();
    expect(streamDeploy).not.toHaveBeenCalled();
  });

  it("missing server param: returns 400", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: "my-app" }),
    });
    expect(res.status).toBe(400);
  });

  // A present-but-non-string value used to pass both guards: `!server` /
  // `!appName` are truthy for 123/["x"], and `APP_NAME_PATTERN.test` COERCES
  // (123 -> "123" passes), so the request reached the Prisma unique lookup
  // with a non-string name and threw there -> app.onError 500. The typeof
  // check refuses with 400 before any lookup; the body stays the route's
  // `bad_request` family (same error as the missing-value case above).
  it.each([
    ["non-string app (number)", { server: "my-server", app: 123 }],
    ["non-string app (array)", { server: "my-server", app: ["my-app"] }],
    ["non-string server (number)", { server: 123, app: "my-app" }],
    ["non-string both", { server: 42, app: 43 }],
  ])("%j -> 400 bad_request, no deploy/relay side effects", async (_label, body) => {
    // Make every later stage succeed: if the type guard did not fire, the
    // request would 202 (deploy row + streamDeploy), which is what fails.
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mDeploy.create.mockResolvedValue({ id: "deploy-1", status: "running", serverId: "srv-a", appId: "app-a" });
    mApp.update.mockResolvedValue({});

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe("bad_request");
    expect(mDeploy.create).not.toHaveBeenCalled();
    expect(streamDeploy).not.toHaveBeenCalled();
  });

  it("path-traversal app name: 400, no deploy/relay side effects (APP_NAME_PATTERN guard)", async () => {
    // appName is interpolated into the relay path `/api/apps/${appName}/deploy`,
    // so the regex guard is security-relevant. Rejection must happen BEFORE any
    // ownership lookup or relay call.
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "../../etc/passwd" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("bad_request");
    expect(mDeploy.create).not.toHaveBeenCalled();
    expect(streamDeploy).not.toHaveBeenCalled();
  });

  // Behaviour-level pin of the shared APP_NAME_PATTERN guard (the pattern
  // lives in lib/app-name.ts): the v1 route accepts names with dots and
  // rejects names starting with a dot or an underscore.
  it("app name containing a dot (my.app): accepted, deploy proceeds", async () => {
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue({ ...appRecord, name: "my.app" });
    mDeploy.create.mockResolvedValue({ id: "deploy-1", status: "running", serverId: "srv-a", appId: "app-a" });
    mApp.update.mockResolvedValue({});

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my.app" }),
    });

    expect(res.status).toBe(202);
    expect(mDeploy.create).toHaveBeenCalledOnce();
    expect(streamDeploy).toHaveBeenCalledOnce();
  });

  it.each([".hidden", "_x"])("app name %j (leading dot or underscore): 400, no deploy/relay side effects", async (app) => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("bad_request");
    expect(mDeploy.create).not.toHaveBeenCalled();
    expect(streamDeploy).not.toHaveBeenCalled();
  });
});

// ── Server identifier ────────────────────────────────────────────────────────

describe("v1 server identifier", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mApp.findMany.mockResolvedValue([]);
    mApp.findUnique.mockResolvedValue({ ...appRecord, requiredEnvKeys: [] });
    mApp.update.mockResolvedValue({});
    mDeploy.findMany.mockResolvedValue([]);
    mDeploy.count.mockResolvedValue(0);
    mDeploy.create.mockResolvedValue({ id: "deploy-1", status: "running" });
    mDeploy.update.mockResolvedValue({});
    vi.mocked(relayRequest).mockResolvedValue({ success: true, passed: true, checks: [] });
  });

  const userA = { userId: "user-a", isAdmin: false };
  const userB = { userId: "user-b", isAdmin: false };
  const admin = { userId: null, isAdmin: true };
  const row = (id: string, name: string, userId: string | null): StoredServer => ({ ...ownedServer, id, name, userId });

  type Actor = Parameters<typeof appFor>[0];
  const post = async (actor: Actor, path: string, body: unknown) => {
    const res = await appFor(actor).request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await new Promise((r) => setTimeout(r, 0));
    return res;
  };
  const q = encodeURIComponent;

  // Every v1 route that resolves a server, with where the resolved id shows up.
  const ROUTES: Array<[string, (actor: Actor, server: string) => Promise<Response>, () => unknown]> = [
    ["GET /apps", async (a, s) => appFor(a).request(`/apps?server_id=${q(s)}`), () => mApp.findMany.mock.calls[0]?.[0].where.serverId],
    ["GET /deploys", async (a, s) => appFor(a).request(`/deploys?server_id=${q(s)}`), () => mDeploy.findMany.mock.calls[0]?.[0].where.serverId],
    ["GET /logs", async (a, s) => appFor(a).request(`/logs?server=${q(s)}&app=my-app`), () => vi.mocked(relayRequest).mock.calls[0]?.[0].serverId],
    ["POST /deploy", (a, s) => post(a, "/deploy", { server: s, app: "my-app" }), () => mDeploy.create.mock.calls[0]?.[0].data.serverId],
    ["POST /rollback", (a, s) => post(a, "/rollback", { server: s, app: "my-app" }), () => mDeploy.create.mock.calls[0]?.[0].data.serverId],
    ["POST /preflight", (a, s) => post(a, "/preflight", { server: s, app: "my-app" }), () => vi.mocked(relayRequest).mock.calls[0]?.[0].serverId],
  ];

  it.each(ROUTES)("%s: a name shared by two usable servers is 409, for the owner and for an admin", async (_route, call, resolvedId) => {
    useServers(row("srv-a", "twin", "user-a"), row("srv-c", "twin", "user-a"));

    for (const actor of [userA, admin]) {
      const res = await call(actor, "twin");

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "ambiguous_server", message: expect.stringContaining("server id") });
    }
    expect(resolvedId()).toBeUndefined();
  });

  it.each(ROUTES)("%s: a foreign server and a missing one get the same 404, by name and by id", async (_route, call, resolvedId) => {
    useServers(row("srv-b", "theirs", "user-b"), row("srv-c", "theirs", "user-b"));

    for (const [foreign, missing] of [["theirs", "nobodys"], ["srv-b", "srv-z"]]) {
      const answers = [];
      for (const server of [foreign, missing]) {
        const res = await call(userA, server);
        answers.push({ status: res.status, body: (await res.text()).replace(server, "<server>") });
      }
      expect(answers[0].status).toBe(404);
      expect(answers[0]).toEqual(answers[1]);
    }
    expect(resolvedId()).toBeUndefined();
  });

  const mine = row("srv-a", "prod", "user-a");
  const theirs = row("srv-b", "prod", "user-b");
  // A row whose name is the id of another row.
  const namedLikeId = row("srv-x", "srv-y", "user-a");
  const idRow = row("srv-y", "other", "user-a");

  // [case, rows in table order, actor, identifier, resolved id or status]
  it.each<[string, StoredServer[], Actor, string, string | number]>([
    ["two owners, own row first: user-a", [mine, theirs], userA, "prod", "srv-a"],
    ["two owners, own row last: user-a", [theirs, mine], userA, "prod", "srv-a"],
    ["two owners, own row first: user-b", [theirs, mine], userB, "prod", "srv-b"],
    ["two owners, own row last: user-b", [mine, theirs], userB, "prod", "srv-b"],
    ["admin, shared name", [mine, theirs], admin, "prod", 409],
    ["admin, first id", [mine, theirs], admin, "srv-a", "srv-a"],
    ["admin, second id", [mine, theirs], admin, "srv-b", "srv-b"],
    ["id over name, id row last", [namedLikeId, idRow], userA, "srv-y", "srv-y"],
    ["id over name, id row first", [idRow, namedLikeId], userA, "srv-y", "srv-y"],
    ["id over a name two rows share", [namedLikeId, row("srv-w", "srv-y", "user-a"), idRow], userA, "srv-y", "srv-y"],
    ["foreign id, own name: the owner gets the own row", [row("prod-id", "other", "user-b"), row("srv-a", "prod-id", "user-a")], userA, "prod-id", "srv-a"],
    ["foreign id, own name: an admin gets the id", [row("srv-a", "prod-id", "user-a"), row("prod-id", "other", "user-b")], admin, "prod-id", "prod-id"],
    ["actor without userId, admin-shared row by id", [row("srv-n", "shared", null)], { userId: null, isAdmin: false }, "srv-n", 404],
    ["actor without userId, admin-shared row by name", [row("srv-n", "shared", null)], { userId: null, isAdmin: false }, "shared", 404],
    ["name holding an emoji, a valid surrogate pair", [row("srv-a", "box-\u{1F680}", "user-a")], userA, "box-\u{1F680}", "srv-a"],
  ])("%s", async (_case, rows, actor, identifier, expected) => {
    useServers(...rows);

    const res = await post(actor, "/deploy", { server: identifier, app: "my-app" });

    if (typeof expected === "number") {
      expect(res.status).toBe(expected);
      expect(mDeploy.create).not.toHaveBeenCalled();
    } else {
      expect(res.status).toBe(202);
      expect(mDeploy.create.mock.calls[0][0].data.serverId).toBe(expected);
    }
  });

  const NOT_A_STRING = "server and app must be strings";
  const REFUSED: Array<[string, Record<string, unknown>, string]> = [
    ["server: a filter that matches a row", { server: { startsWith: "srv-" } }, NOT_A_STRING],
    ["server: a filter that matches nothing", { server: { equals: "nobodys" } }, NOT_A_STRING],
    ["server: an array", { server: ["srv-a"] }, NOT_A_STRING],
    ["server: a number", { server: 7 }, NOT_A_STRING],
    ["app: a number", { app: 123 }, NOT_A_STRING],
    ["server: 256 characters", { server: "s".repeat(256) }, "server and app must be at most 255 characters"],
    ["app: 256 characters", { app: "a".repeat(256) }, "server and app must be at most 255 characters"],
  ];

  it.each(
    ["/deploy", "/rollback", "/preflight"].flatMap((path) => REFUSED.map((r) => [path, ...r] as const)),
  )("POST %s, %s: 400 before any server lookup", async (path, _case, override, message) => {
    useServers(row("srv-a", "my-server", "user-a"));

    const res = await post(userA, path, { server: "my-server", app: "my-app", ...override });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message });
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mServer.findMany).not.toHaveBeenCalled();
  });

  it.each<[Record<string, unknown>, string]>([
    [{ force: "true" }, "force must be a boolean"],
    [{ ref: 7 }, "ref must be a string"],
    // Several refused values: the message is that of the first one.
    [{ server: 7, force: "true" }, "server and app must be strings"],
  ])("POST /deploy with %j: 400 before any server lookup", async (override, message) => {
    useServers(row("srv-a", "my-server", "user-a"));

    const res = await post(userA, "/deploy", { server: "my-server", app: "my-app", ...override });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message });
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mDeploy.create).not.toHaveBeenCalled();
  });

  const NON_OBJECT_BODIES: Array<[string, unknown]> = [
    ["null", null],
    ["number", 42],
    ["string", "my-server"],
    ["array", ["my-server"]],
    ["boolean true", true],
    ["boolean false", false],
  ];

  it.each(
    ["/deploy", "/rollback", "/preflight"].flatMap((path) => NON_OBJECT_BODIES.map((r) => [path, ...r] as const)),
  )("POST %s with a %s body: 400 before any server lookup", async (path, _shape, body) => {
    useServers(row("srv-a", "my-server", "user-a"));

    const res = await post(userA, path, body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message: "Request body must be a JSON object" });
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mServer.findMany).not.toHaveBeenCalled();
    expect(mDeploy.create).not.toHaveBeenCalled();
  });

  it.each(ROUTES)("%s: a server value with a NUL character answers 404 like an unknown server, without a lookup", async (_route, call, _resolvedId) => {
    useServers(row("srv-a", "my-server", "user-a"));
    const identifier = "bad\u0000name";

    const res = await call(userA, identifier);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", message: `Server "${identifier}" not found` });
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mServer.findMany).not.toHaveBeenCalled();
  });

  const LONE_SURROGATES: Array<[string, string]> = [
    ["a lone high surrogate at the end", "\ud800"],
    ["a lone low surrogate", "\udc00"],
    ["a high surrogate before an ordinary character", "\ud800x"],
    ["a lone high surrogate at the top of the range", "\udbff"],
    ["an unpaired surrogate after an ordinary character", "x\udc00"],
    ["an unpaired surrogate between two pairs", "\u{1F680}\ud800\u{1F680}"],
  ];

  it.each(
    ["/deploy", "/rollback", "/preflight"].flatMap((path) => LONE_SURROGATES.map((r) => [path, ...r] as const)),
  )("POST %s: a server value with %s answers 404 like an unknown server, without a lookup", async (path, _case, identifier) => {
    useServers(row("srv-a", "my-server", "user-a"));

    const res = await post(userA, path, { server: identifier, app: "my-app" });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", message: `Server "${identifier}" not found` });
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mServer.findMany).not.toHaveBeenCalled();
  });

  it("POST /deploy: a normal unknown server name still runs the lookup and answers 404", async () => {
    useServers(row("srv-a", "my-server", "user-a"));

    const res = await post(userA, "/deploy", { server: "nobodys", app: "my-app" });

    expect(res.status).toBe(404);
    expect(mServer.findFirst).toHaveBeenCalled();
  });

  it("POST /deploy takes a name of 255 characters, and a boolean force with a string ref", async () => {
    const longName = "s".repeat(255);
    useServers(row("srv-a", longName, "user-a"));

    const res = await post(userA, "/deploy", { server: longName, app: "my-app", force: true, ref: "release" });

    expect(res.status).toBe(202);
    expect(vi.mocked(streamDeploy).mock.calls[0][0].body).toEqual({ branch: "release", force: true });
  });
});

// ── GET /deploy/:id ───────────────────────────────────────────────────────────

describe("v1 GET /deploy/:id — foreign-server isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 404 when the deploy's server belongs to another user", async () => {
    mDeploy.findUnique.mockResolvedValue({
      id: "deploy-1",
      status: "success",
      serverId: "srv-b",
      appId: "app-b",
      commitBefore: null,
      commitAfter: null,
      duration: null,
      log: null,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: "my-app" },
      server: { name: "srv-b", userId: "user-b" },
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1");
    expect(res.status).toBe(404);
  });

  it("admin can access any deploy regardless of server ownership", async () => {
    mDeploy.findUnique.mockResolvedValue({
      id: "deploy-1",
      status: "success",
      serverId: "srv-b",
      appId: "app-b",
      commitBefore: null,
      commitAfter: null,
      duration: null,
      log: null,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: "my-app" },
      server: { name: "srv-b", userId: "user-b" },
    });

    const res = await appFor({ userId: null, isAdmin: true }).request("/deploy/deploy-1");
    expect(res.status).toBe(200);
  });

  it("non-admin can access their own deploy", async () => {
    mDeploy.findUnique.mockResolvedValue({
      id: "deploy-1",
      status: "success",
      serverId: "srv-a",
      appId: "app-a",
      commitBefore: null,
      commitAfter: null,
      duration: null,
      log: null,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: "my-app" },
      server: { name: "my-server", userId: "user-a" },
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deploy: { id: string } };
    expect(body.deploy.id).toBe("deploy-1");
  });

  it("returns 404 when deploy does not exist", async () => {
    mDeploy.findUnique.mockResolvedValue(null);
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/no-such-id");
    expect(res.status).toBe(404);
  });
});

describe("v1 deploy outcome (rolled back healthy vs outage)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const healthyLog = JSON.stringify([
    { name: "health check", status: "failure" },
    { name: "rollback: health check", status: "success" },
  ]);
  const unhealthyLog = JSON.stringify([
    { name: "health check", status: "failure" },
    { name: "rollback: health check", status: "failure" },
  ]);

  function deployRow(id: string, status: string, log: string | null) {
    return {
      id,
      status,
      serverId: "srv-a",
      appId: "app-a",
      commitBefore: null,
      commitAfter: null,
      duration: null,
      log,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: "my-app" },
      server: { name: "my-server", userId: "user-a" },
    };
  }

  it("GET /deploy/:id reports rolled_back_healthy only with a successful rollback health step", async () => {
    mDeploy.findUnique.mockResolvedValue(deployRow("d1", "failed", healthyLog));
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/d1");
    expect(((await res.json()) as { deploy: { outcome: string } }).deploy.outcome).toBe("rolled_back_healthy");
  });

  it("GET /deploy/:id reports outage for a failed rollback health step", async () => {
    mDeploy.findUnique.mockResolvedValue(deployRow("d2", "failed", unhealthyLog));
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/d2");
    expect(((await res.json()) as { deploy: { outcome: string } }).deploy.outcome).toBe("outage");
  });

  it("GET /deploy/:id gives a failed manual rollback row (raw relay result object) no verdict", async () => {
    mDeploy.findUnique.mockResolvedValue(deployRow("d4", "failed", JSON.stringify({ success: false, steps: [{ name: "rollback: git reset", status: "failure" }] })));
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/d4");
    expect(((await res.json()) as { deploy: { outcome: unknown } }).deploy.outcome).toBeNull();
  });

  it("GET /deploys carries the outcome per row", async () => {
    mDeploy.findMany.mockResolvedValue([
      deployRow("d1", "failed", healthyLog),
      deployRow("d2", "failed", unhealthyLog),
      deployRow("d3", "success", null),
    ]);
    mDeploy.count.mockResolvedValue(3);
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploys");
    const body = (await res.json()) as { deploys: Array<{ id: string; outcome: string }> };
    expect(Object.fromEntries(body.deploys.map((d) => [d.id, d.outcome]))).toEqual({
      d1: "rolled_back_healthy",
      d2: "outage",
      d3: "success",
    });
  });
});

describe("v1 GET /deploy/:id — steps normalisation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function deployWithLog(log: string | null) {
    return {
      id: "deploy-1",
      status: "failed",
      serverId: "srv-a",
      appId: "app-a",
      commitBefore: null,
      commitAfter: null,
      duration: null,
      log,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: "my-app" },
      server: { name: "my-server", userId: "user-a" },
    };
  }

  it("passes an array log straight through (stream-deploy step list)", async () => {
    mDeploy.findUnique.mockResolvedValue(deployWithLog(JSON.stringify([{ step: "clone" }, { step: "build" }])));

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1");
    const body = (await res.json()) as { deploy: { steps: unknown } };
    expect(body.deploy.steps).toEqual([{ step: "clone" }, { step: "build" }]);
  });

  // Regression coverage: POST /rollback stores the raw relay result OBJECT
  // via JSON.stringify(result), not an array. Before this fix, `steps`
  // would silently hold that object at runtime despite its unknown[] type.
  it("wraps a non-array log (e.g. the rollback relay payload object) in a single-element array", async () => {
    mDeploy.findUnique.mockResolvedValue(
      deployWithLog(JSON.stringify({ blocked: true, preflight: { passed: false, checks: [] } })),
    );

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1");
    const body = (await res.json()) as { deploy: { steps: unknown } };
    expect(body.deploy.steps).toEqual([{ blocked: true, preflight: { passed: false, checks: [] } }]);
  });

  it("turns a JSON-encoded string log into a single failed deploy step", async () => {
    mDeploy.findUnique.mockResolvedValue(deployWithLog(JSON.stringify("blocked by preflight")));

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1");
    const body = (await res.json()) as { deploy: { steps: unknown } };
    // A bare string log becomes a single failed `deploy` step.
    expect(body.deploy.steps).toEqual([
      { name: "deploy", status: "failure", durationMs: 0, output: "blocked by preflight" },
    ]);
  });

  it("expands an old-format preflight report object (blocked deploys before the steps log) into failed-check steps", async () => {
    mDeploy.findUnique.mockResolvedValue(
      deployWithLog(
        JSON.stringify({
          passed: false,
          checks: [
            { name: "git", passed: true, message: "clean", critical: false },
            { name: "disk", passed: false, message: "disk almost full", critical: true },
          ],
        }),
      ),
    );

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1");
    const body = (await res.json()) as { deploy: { steps: unknown } };
    expect(body.deploy.steps).toEqual([
      { name: "disk", kind: "preflight-check", status: "failure", durationMs: 0, message: "disk almost full", output: "disk almost full", critical: true },
    ]);
  });

  it("returns the new blocked-deploy log (failed-check steps array) unchanged", async () => {
    const stored = [{ name: "disk", status: "failure", durationMs: 0, message: "full", output: "full", critical: true }];
    mDeploy.findUnique.mockResolvedValue(deployWithLog(JSON.stringify(stored)));

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1");
    const body = (await res.json()) as { deploy: { steps: unknown } };
    expect(body.deploy.steps).toEqual(stored);
  });

  it("falls back to an empty array for a non-JSON log (e.g. 'Relay returned invalid JSON')", async () => {
    mDeploy.findUnique.mockResolvedValue(deployWithLog("Relay returned invalid JSON"));

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1");
    const body = (await res.json()) as { deploy: { steps: unknown } };
    expect(body.deploy.steps).toEqual([]);
  });
});

// The three routes that answer one stored deploy row: the v1 API, the panel's
// history detail and the app's deploy status the live view polls.
describe("deploy detail answers carry the stored history warning", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const row = (historyWarning: string | null) => ({
    id: "deploy-1",
    status: "success",
    serverId: "srv-a",
    appId: "app-a",
    commitBefore: null,
    commitAfter: null,
    duration: null,
    log: null,
    triggeredBy: "panel",
    createdAt: new Date(),
    historyWarning,
    app: { name: "my-app", repoUrl: null, branch: "main" },
    server: { name: "my-server", host: "a.example", userId: "user-a" },
  });
  const panel = () => {
    const app = new Hono<ActorVars>();
    app.use("/*", async (c, next) => {
      c.set("userId", "user-a");
      c.set("isAdmin", false);
      await next();
    });
    app.route("/api/deploys", deploysRouter as any);
    app.route("/api/servers/:serverId/apps", appsRouter as any);
    return app;
  };
  const routes: Array<[string, () => Response | Promise<Response>]> = [
    ["GET /api/v1/deploy/:id", () => appFor({ userId: "user-a", isAdmin: false }).request("/deploy/deploy-1")],
    ["GET /api/deploys/:id", () => panel().request("/api/deploys/deploy-1")],
    ["GET /api/servers/:serverId/apps/:name/deploys/:deployId", () => panel().request("/api/servers/srv-a/apps/my-app/deploys/deploy-1")],
  ];

  describe.each(routes)("%s", (_route, get) => {
    it.each<[string, string | null]>([
      ["a row with a warning", "history entry for my-app was not saved (ENOSPC)"],
      ["a row without one", null],
    ])("%s", async (_label, stored) => {
      mDeploy.findUnique.mockResolvedValue(row(stored));
      mDeploy.findFirst.mockResolvedValue(row(stored));

      const res = await get();

      expect(res.status).toBe(200);
      const { deploy } = (await res.json()) as { deploy: Record<string, unknown> };
      expect(deploy.id).toBe("deploy-1");
      if (stored) expect(deploy.historyWarning).toBe(stored);
      else expect(deploy).not.toHaveProperty("historyWarning");
    });
  });
});

// ── POST /rollback ────────────────────────────────────────────────────────────

describe("v1 POST /rollback — owned server flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("owned server: deploy.create called and relayRequest invoked with rollback path", async () => {
    const deployRecord = { id: "rollback-1", status: "running", serverId: "srv-a", appId: "app-a" };
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mDeploy.create.mockResolvedValue(deployRecord);
    mDeploy.update.mockResolvedValue({});
    vi.mocked(relayRequest).mockResolvedValue({ success: true, commitBefore: "abc", commitAfter: "def" });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app", to_commit: "abc1234" }),
    });

    expect(res.status).toBe(202);
    expect(mDeploy.create).toHaveBeenCalledOnce();
    const createData = mDeploy.create.mock.calls[0][0].data;
    expect(createData.status).toBe("running");
    // The row is recorded as a rollback: connection-lost recovery of an older
    // deploy of the app counts a rollback by its own rule, not as a deploy.
    expect(createData.kind).toBe("rollback");

    // Flush the fire-and-forget IIFE so relayRequest has a chance to run
    await new Promise((r) => setTimeout(r, 0));

    expect(relayRequest).toHaveBeenCalledOnce();
    const relayArg = vi.mocked(relayRequest).mock.calls[0][0];
    expect(relayArg.path).toBe("/api/apps/my-app/rollback");
    expect(relayArg.headers).toEqual({ "X-Deploy-Id": "rollback-1" });
    // A valid abbreviated sha is forwarded to the relay unchanged.
    expect(relayArg.body).toEqual({ to_commit: "abc1234" });
  });

  it("non-owned server: 404, no deploy created", async () => {
    useServers({ ...ownedServer, id: "srv-b", userId: "user-b" });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "srv-b", app: "my-app" }),
    });

    expect(res.status).toBe(404);
    expect(mDeploy.create).not.toHaveBeenCalled();
    expect(relayRequest).not.toHaveBeenCalled();
  });
});

// A present but malformed to_commit (anything that is not 7-40 hex chars,
// the empty string included: present-but-invalid, not "absent") answers
// 400 bad_request before anything is stored or the relay is called. An
// absent to_commit keeps the pre-existing behaviour (previous version).
// Ref reachability stays the relay's job: a well-formed but unreachable
// sha ends as a failed row with the relay's before_reset message (see the
// RelayError describe block below).
describe("v1 POST /rollback: to_commit validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mDeploy.create.mockResolvedValue({ id: "rollback-1", status: "running", serverId: "srv-a", appId: "app-a" });
    mDeploy.update.mockResolvedValue({});
  });

  async function postRollback(body: Record<string, unknown>) {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await new Promise((r) => setTimeout(r, 0));
    return res;
  }

  it.each<unknown>(["", "abc123", "zzzzzzz", "HEAD~1", "a".repeat(41), "1234567; rm -rf", 1234567, ["abcdef1"], null])(
    "present but malformed to_commit %j: 400 bad_request, nothing stored, relay not called",
    async (to_commit) => {
      const res = await postRollback({ server: "my-server", app: "my-app", to_commit });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("bad_request");
      expect(mDeploy.create).not.toHaveBeenCalled();
      expect(relayRequest).not.toHaveBeenCalled();
    },
  );

  it("valid abbreviated sha (7 hex chars) is accepted and forwarded to the relay unchanged", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: true, commitBefore: "abc1234", commitAfter: "1234567" });

    const res = await postRollback({ server: "my-server", app: "my-app", to_commit: "abc1234" });

    expect(res.status).toBe(202);
    expect(relayRequest).toHaveBeenCalledOnce();
    expect(vi.mocked(relayRequest).mock.calls[0][0].body).toEqual({ to_commit: "abc1234" });
  });

  it("valid full 40-hex-char sha is accepted", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: true });

    const res = await postRollback({ server: "my-server", app: "my-app", to_commit: "a".repeat(40) });

    expect(res.status).toBe(202);
    expect(vi.mocked(relayRequest).mock.calls[0][0].body).toEqual({ to_commit: "a".repeat(40) });
  });

  it("to_commit absent: unchanged behaviour, the relay gets no to_commit value", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: true });

    const res = await postRollback({ server: "my-server", app: "my-app" });

    expect(res.status).toBe(202);
    expect(mDeploy.create).toHaveBeenCalledOnce();
    expect(relayRequest).toHaveBeenCalledOnce();
    expect((vi.mocked(relayRequest).mock.calls[0][0].body as { to_commit?: string }).to_commit).toBeUndefined();
  });
});

// agent-relay nests the payload under `result` only when the rollback was
// blocked by preflight (mirrors apps.ts's rollback route and
// backend/tests/apps-rollback-route.test.ts); a completed attempt spreads
// success/commits at the top level instead. These tests pin that v1.ts
// reads BOTH shapes correctly.
describe("v1 POST /rollback: agent-relay result shape", () => {
  const deployRecord = { id: "rollback-1", status: "running", serverId: "srv-a", appId: "app-a" };

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mDeploy.create.mockResolvedValue(deployRecord);
    mDeploy.update.mockResolvedValue({});
  });

  it("blocked by preflight: nested `result` is unwrapped, row is failed with the nested commits preserved, and the raw (still-nested) body is stored in log", async () => {
    const raw = {
      result: {
        success: false,
        blocked: true,
        preflight: { passed: false, checks: [] },
        commitBefore: "abc123",
        commitAfter: "abc123",
      },
    };
    vi.mocked(relayRequest).mockResolvedValue(raw);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });

    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    expect(mDeploy.update).toHaveBeenCalledTimes(1);
    const updateData = mDeploy.update.mock.calls[0][0].data;
    expect(updateData.status).toBe("failed");
    expect(updateData.commitBefore).toBe("abc123");
    expect(updateData.commitAfter).toBe("abc123");
    expect(JSON.parse(updateData.log)).toEqual(raw);
  });

  it("positive case: flat top-level success shape marks the row rolled_back", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: true, commitBefore: "abc", commitAfter: "def" });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });

    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    const updateData = mDeploy.update.mock.calls[0][0].data;
    expect(updateData.status).toBe("rolled_back");
    expect(updateData.commitBefore).toBe("abc");
    expect(updateData.commitAfter).toBe("def");
  });

  it.each<[string, unknown, string | null]>([
    ["a NUL character", "abc\u00001234", null],
    ["an unpaired surrogate", "abc\uD8001234", null],
    ["a number", 1234567, null],
    ["a surrogate pair", "abc \u{1F600}", "abc \u{1F600}"],
    ["the text unknown", "unknown", "unknown"],
  ])("commit id with %s: the rollback row keeps the reported status", async (_label, sent, stored) => {
    vi.mocked(relayRequest).mockResolvedValue({ success: true, commitBefore: sent, commitAfter: sent } as never);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });

    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    const { data } = mDeploy.update.mock.calls[0][0];
    expect(data).toMatchObject({ status: "rolled_back", commitBefore: stored, commitAfter: stored });
  });

  it.each<[string, unknown, string | undefined, boolean?]>([
    ["a warning", "history entry for my-app was not saved (EISDIR)", "history entry for my-app was not saved (EISDIR)"],
    ["no field", undefined, undefined],
    ["an object", { message: "not saved" }, undefined],
    ["a blank string", " ", undefined],
    ["a string over the cap", "w".repeat(8001), "w".repeat(8000)],
    ["a string with NUL characters", "not\u0000 saved", "not saved"],
    ["a string whose cut falls inside a surrogate pair", `${"w".repeat(7999)}\u{1F600}`, "w".repeat(7999)],
    ["a string with unpaired surrogates", "not \uD800saved\uDC00", "not saved"],
    ["a warning on a failed rollback", "not saved", "not saved", false],
  ])("history warning, %s: the rollback row keeps only usable text", async (_label, sent, stored, success = true) => {
    vi.mocked(relayRequest).mockResolvedValue({ success, historyWarning: sent });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });

    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    const { data } = mDeploy.update.mock.calls[0][0];
    expect(data.status).toBe(success ? "rolled_back" : "failed");
    expect(data.historyWarning).toBe(stored);
  });
});

// The real reachable failure path: agent-relay answers a non-preflight
// rollback failure with HTTP 4xx `{ error }`, which relayRequest() turns
// into a thrown RelayError: it never reaches the try block's flat-shape
// branch above. Before this fix, every RelayError (regardless of status)
// was routed to recoverBrokenDeploy, whose post-deploy health probe can't
// distinguish "rollback never ran, app still healthy from the prior
// deploy" from "rollback succeeded", a real, already-answered failure
// could end up recorded as a green success row. Modelled on
// backend/tests/apps-rollback-route.test.ts's twin describe block.
describe("v1 POST /rollback: RelayError from the relay call itself", () => {
  const deployRecord = { id: "rollback-1", status: "running", serverId: "srv-a", appId: "app-a" };

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mDeploy.create.mockResolvedValue(deployRecord);
    mDeploy.update.mockResolvedValue({});
  });

  it("4xx RelayError: deploy row is marked failed directly with the relay's message, and recoverBrokenDeploy is NOT invoked", async () => {
    vi.mocked(relayRequest).mockRejectedValue(
      new RelayError('Relay error (400): {"error":"no previous deploy to roll back to"}', 400),
    );

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });

    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    expect(mDeploy.update).toHaveBeenCalledTimes(1);
    const updateData = mDeploy.update.mock.calls[0][0].data;
    expect(updateData.status).toBe("failed");
    expect(updateData.log).toContain("no previous deploy to roll back to");
    // `log` is a JSON-encoded single-element array, not the bare
    // err.message string, so it survives GET /deploy/:id's steps
    // normalisation below instead of falling through JSON.parse's catch.
    expect(JSON.parse(updateData.log)).toEqual([
      { error: 'Relay error (400): {"error":"no previous deploy to roll back to"}' },
    ]);

    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
  });

  // Regression coverage: before this fix, the 4xx catch branch stored the
  // bare `err.message` string in `log`. GET /deploy/:id's steps
  // normalisation (backend/src/routes/v1.ts) only wraps a JSON-decodable
  // value; a plain, non-JSON string falls through its JSON.parse catch and
  // comes back as `steps: []`, so the failure reason the relay actually
  // gave was invisible to the MCP caller reading the deploy back. This
  // test round-trips the log this handler writes through the real GET
  // /deploy/:id normalisation and asserts the error is visible in steps.
  it("4xx RelayError: the stored log round-trips through GET /deploy/:id as a visible error step, not an empty array", async () => {
    vi.mocked(relayRequest).mockRejectedValue(
      new RelayError('Relay error (400): {"error":"no previous deploy to roll back to"}', 400),
    );

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    const updateData = mDeploy.update.mock.calls[0][0].data;

    mDeploy.findUnique.mockResolvedValue({
      id: "rollback-1",
      status: updateData.status,
      serverId: "srv-a",
      appId: "app-a",
      commitBefore: null,
      commitAfter: null,
      duration: null,
      log: updateData.log,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: "my-app" },
      server: { name: "my-server", userId: "user-a" },
    });

    const getRes = await appFor({ userId: "user-a", isAdmin: false }).request("/deploy/rollback-1");
    const body = (await getRes.json()) as { deploy: { steps: unknown } };
    expect(body.deploy.steps).toEqual([
      { error: expect.stringContaining("no previous deploy to roll back to") },
    ]);
  });

  it("5xx RelayError: still routed through recoverBrokenDeploy, not marked failed directly", async () => {
    vi.mocked(relayRequest).mockRejectedValue(new RelayError("Relay error (500): boom", 500));

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app", to_commit: "abc1234" }),
    });

    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    expect(recoverBrokenDeploy).toHaveBeenCalledTimes(1);
    // A recovered rollback is judged against the commit the request named.
    expect(vi.mocked(recoverBrokenDeploy).mock.calls[0][5]).toBe("rollback");
    expect(vi.mocked(recoverBrokenDeploy).mock.calls[0][6]).toBe("abc1234");
    expect(mDeploy.update).not.toHaveBeenCalled();
  });

  it("5xx RelayError with to_commit omitted (the MCP client default): recoverBrokenDeploy receives undefined as the requested commit", async () => {
    vi.mocked(relayRequest).mockRejectedValue(new RelayError("Relay error (500): boom", 500));

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });

    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    expect(recoverBrokenDeploy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recoverBrokenDeploy).mock.calls[0][5]).toBe("rollback");
    expect(vi.mocked(recoverBrokenDeploy).mock.calls[0][6]).toBeUndefined();
  });
});

// A blocked or failed rollback must leave the app card consistent with the
// deploy path (stream-deploy.ts finalizeDeploy: unhealthy on failure,
// healthy plus lastDeployAt on a passing health gate) instead of the stale
// value from before the attempt. A 5xx is handed to recoverBrokenDeploy, which owns
// the app status for that path: the route itself must not write it.
describe("v1 POST /rollback: App.status follows the rollback outcome", () => {
  const deployRecord = { id: "rollback-1", status: "running", serverId: "srv-a", appId: "app-a" };

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mApp.update.mockResolvedValue({});
    mDeploy.create.mockResolvedValue(deployRecord);
    mDeploy.update.mockResolvedValue({});
    vi.mocked(verifyDeployHealth).mockResolvedValue({ healthy: true });
  });

  async function postRollback() {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });
    await new Promise((r) => setTimeout(r, 0));
    return res;
  }

  it("blocked by preflight: App.status is set to unhealthy", async () => {
    vi.mocked(relayRequest).mockResolvedValue({
      result: { success: false, blocked: true, preflight: { passed: false, checks: [] }, commitBefore: "a", commitAfter: "a" },
    });
    await postRollback();
    expect(mApp.update).toHaveBeenCalledTimes(1);
    expect(mApp.update).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
  });

  it("4xx RelayError tagged phase after_reset: row failed AND App.status is set to unhealthy", async () => {
    vi.mocked(relayRequest).mockRejectedValue(
      new RelayError('Relay error (400): {"error":"Rebuild failed: boom","phase":"after_reset"}', 400),
    );
    await postRollback();
    expect(mDeploy.update).toHaveBeenCalledTimes(1);
    expect(mDeploy.update.mock.calls[0][0].data.status).toBe("failed");
    expect(mApp.update).toHaveBeenCalledTimes(1);
    expect(mApp.update).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
  });

  it("4xx RelayError tagged phase before_reset: row failed, App.status is left unchanged", async () => {
    vi.mocked(relayRequest).mockRejectedValue(
      new RelayError('Relay error (400): {"error":"Rollback failed: bad ref","phase":"before_reset"}', 400),
    );
    await postRollback();
    expect(mDeploy.update).toHaveBeenCalledTimes(1);
    expect(mDeploy.update.mock.calls[0][0].data.status).toBe("failed");
    expect(mApp.update).not.toHaveBeenCalled();
  });

  it("4xx RelayError with no phase (older relay): App.status is left unchanged", async () => {
    vi.mocked(relayRequest).mockRejectedValue(
      new RelayError('Relay error (400): {"error":"Rebuild failed: boom"}', 400),
    );
    await postRollback();
    expect(mDeploy.update).toHaveBeenCalledTimes(1);
    expect(mApp.update).not.toHaveBeenCalled();
  });

  it("4xx RelayError tagged phase after_reset (404 .relay.yml error at the target): App.status is set to unhealthy", async () => {
    vi.mocked(relayRequest).mockRejectedValue(
      new RelayError('Relay error (404): {"error":"No .relay.yml found","phase":"after_reset"}', 404),
    );
    await postRollback();
    expect(mApp.update).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
  });

  it("relay-reported success:false: App.status is set to unhealthy", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: false, commitBefore: "a", commitAfter: "b" });
    await postRollback();
    expect(mApp.update).toHaveBeenCalledTimes(1);
    expect(mApp.update).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
  });

  it("success with a passing health gate: App.status is set to healthy with lastDeployAt", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: true, commitBefore: "a", commitAfter: "b" });
    await postRollback();
    expect(verifyDeployHealth).toHaveBeenCalledTimes(1);
    expect(mApp.update).toHaveBeenCalledTimes(1);
    const arg = mApp.update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: "app-a" });
    expect(arg.data.status).toBe("healthy");
    expect(arg.data.lastDeployAt).toBeInstanceOf(Date);
  });

  it("success: the health gate is called with the app's server, name and live URL", async () => {
    mApp.findUnique.mockResolvedValue({ ...appRecord, liveUrl: "https://my-app.example" });
    vi.mocked(relayRequest).mockResolvedValue({ success: true, commitBefore: "a", commitAfter: "b" });
    await postRollback();
    expect(verifyDeployHealth).toHaveBeenCalledTimes(1);
    expect(verifyDeployHealth).toHaveBeenCalledWith({ serverId: "srv-a", appName: "my-app", liveUrl: "https://my-app.example" });
  });

  it("success reported by the relay but the health gate fails: App.status is set to unhealthy", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: true, commitBefore: "a", commitAfter: "b" });
    vi.mocked(verifyDeployHealth).mockResolvedValue({ healthy: false, reason: "service web is restarting" });
    await postRollback();
    expect(verifyDeployHealth).toHaveBeenCalledTimes(1);
    expect(mApp.update).toHaveBeenCalledTimes(1);
    expect(mApp.update).toHaveBeenCalledWith({ where: { id: "app-a" }, data: { status: "unhealthy" } });
  });

  it("relay-reported failure never consults the health gate", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: false });
    await postRollback();
    expect(verifyDeployHealth).not.toHaveBeenCalled();
  });

  it("a failing App.status write does not hand the finalized row to recoverBrokenDeploy and is logged with the app name", async () => {
    vi.mocked(relayRequest).mockResolvedValue({ success: false });
    mApp.update.mockRejectedValue(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await postRollback();
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
    expect(mDeploy.update).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("my-app"), expect.any(Error));
    errSpy.mockRestore();
  });

  it("5xx RelayError: the route writes no App.status itself (recoverBrokenDeploy owns it)", async () => {
    vi.mocked(relayRequest).mockRejectedValue(new RelayError("Relay error (503): unavailable", 503));
    await postRollback();
    expect(recoverBrokenDeploy).toHaveBeenCalledTimes(1);
    expect(mApp.update).not.toHaveBeenCalled();
    expect(mDeploy.update).not.toHaveBeenCalled();
  });

  it("202 stays async: the body reports running and the row reaches its terminal state, readable via GET /deploy/:id", async () => {
    let finishRelay!: (v: unknown) => void;
    vi.mocked(relayRequest).mockImplementation(
      () => new Promise((resolve) => { finishRelay = resolve; }),
    );

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { deploy: { id: string; status: string } };
    expect(body.deploy.status).toBe("running");
    // The relay call is still pending: no terminal write has happened yet.
    await vi.waitFor(() => expect(relayRequest).toHaveBeenCalledOnce());
    expect(mDeploy.update).not.toHaveBeenCalled();

    finishRelay({ success: true, commitBefore: "a", commitAfter: "b" });
    await vi.waitFor(() => expect(mDeploy.update).toHaveBeenCalledTimes(1));
    const updateData = mDeploy.update.mock.calls[0][0].data;
    expect(updateData.status).toBe("rolled_back");

    mDeploy.findUnique.mockResolvedValue({
      id: body.deploy.id,
      status: updateData.status,
      serverId: "srv-a",
      appId: "app-a",
      commitBefore: updateData.commitBefore,
      commitAfter: updateData.commitAfter,
      duration: null,
      log: updateData.log,
      triggeredBy: "panel",
      createdAt: new Date(),
      app: { name: "my-app" },
      server: { name: "my-server", userId: "user-a" },
    });
    const getRes = await appFor({ userId: "user-a", isAdmin: false }).request(`/deploy/${body.deploy.id}`);
    const polled = (await getRes.json()) as { deploy: { status: string } };
    expect(polled.deploy.status).toBe("rolled_back");
  });
});

// This route drives the deploy record itself (relayRequest, then a direct
// prisma.deploy.update) instead of going through streamDeploy, so its id
// used to never enter the active-deploy registry: the periodic stuck-sweep
// (recoverStuckDeploys, startup.ts) could finalize a rollback that was
// still genuinely in flight once it aged past the 2-minute threshold. See
// deploy-panel#130.
describe("v1 POST /rollback: active-deploy registration", () => {
  const deployRecord = { id: "rollback-guard-1", status: "running", serverId: "srv-a", appId: "app-a" };

  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveDeploys();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mDeploy.create.mockResolvedValue(deployRecord);
    mDeploy.update.mockResolvedValue({});
    mDeploy.updateMany.mockResolvedValue({ count: 1 });
    mDeploy.findFirst.mockResolvedValue(null);
  });

  it("registers the deploy id while relayRequest is in flight, and a concurrent stuck-sweep pass does not finalize it", async () => {
    let releaseRelay!: (v: unknown) => void;
    vi.mocked(relayRequest).mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseRelay = resolve;
        }),
    );

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });
    expect(res.status).toBe(202);

    await vi.waitFor(() => expect(relayRequest).toHaveBeenCalledOnce());
    expect(isActiveDeploy("rollback-guard-1")).toBe(true);

    // A concurrent stuck-sweep pass, run while the rollback is still
    // in-flight: simulate the real `notIn` filter recoverStuckDeploys
    // builds so the excluded id never even reaches the finalize step.
    mDeploy.findMany.mockImplementation(async (args: any) => {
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

    expect(mDeploy.updateMany).not.toHaveBeenCalled();

    releaseRelay({ success: true, commitBefore: "a", commitAfter: "b" });
    await new Promise((r) => setTimeout(r, 0));

    expect(isActiveDeploy("rollback-guard-1")).toBe(false);
  });

  // Pins the actual hand-off HIGH-1 added: recoverBrokenDeploy polls health
  // for up to ~60s after this handler has already returned its 202
  // response, so the deploy id must stay registered for that whole window.
  // The route now has NO `recovering` flag and a plain unconditional
  // try/finally (registerActiveDeploy at the top, releaseActiveDeploy in
  // finally): that is only safe because registration is refcounted AND
  // recoverBrokenDeploy holds its own independent registration on the same
  // id for the duration of its run. The mock below simulates that real
  // contract (registers when invoked, releases when its work settles)
  // rather than being a bare stub, since stubbing recoverBrokenDeploy away
  // here would otherwise erase the very overlap this test exists to pin. A
  // mutant that removes the route's own registerActiveDeploy at the top
  // (relying solely on recoverBrokenDeploy's hold) would surface in the
  // FIRST test in this describe block instead, whose success path has no
  // recoverBrokenDeploy hand-off to cover for it. recoverBrokenDeploy's own
  // self-registration is pinned separately, with the REAL function, in
  // deploy-recovery.test.ts's "self-registration" and "nested
  // register/release" tests.
  it("keeps the deploy id registered while recoverBrokenDeploy is still pending after a non-4xx error hand-off", async () => {
    vi.mocked(relayRequest).mockRejectedValue(new RelayError("Relay error (500): boom", 500));

    let settleRecover!: () => void;
    const controlled = new Promise<void>((resolve) => {
      settleRecover = resolve;
    });
    vi.mocked(recoverBrokenDeploy).mockImplementation((deployId: string) => {
      registerActiveDeploy(deployId);
      return controlled.then(() => releaseActiveDeploy(deployId));
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });
    expect(res.status).toBe(202);

    await vi.waitFor(() => expect(recoverBrokenDeploy).toHaveBeenCalledTimes(1));

    // The 202 response (and the background task's hand-off) has already
    // happened, and the route's own finally has released its own hold, but
    // recoverBrokenDeploy's own registration has not settled: the id must
    // still be registered.
    expect(isActiveDeploy("rollback-guard-1")).toBe(true);

    settleRecover();
    await controlled;
  });
});

// The background task's `recoverBrokenDeploy(...)` call is fire-and-forget
// (see the comment above the call site in v1.ts): the surrounding IIFE's
// own .catch does NOT cover it, since the call is neither awaited nor
// returned. recoverBrokenDeploy's internal prisma calls already each carry
// a trailing .catch, but a throw before any of them (e.g. verifyDeployHealth
// itself rejecting) used to become a genuinely separate unhandled rejection.
describe("v1 POST /rollback: recoverBrokenDeploy rejection is caught, not left unhandled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveDeploys();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue(appRecord);
    mDeploy.create.mockResolvedValue({ id: "guard-1", status: "running", serverId: "srv-a", appId: "app-a" });
    mDeploy.update.mockResolvedValue({});
  });

  it("logs and swallows a recoverBrokenDeploy rejection via its own .catch, instead of letting it propagate unhandled", async () => {
    vi.mocked(relayRequest).mockRejectedValue(new RelayError("Relay error (500): boom", 500));

    let rejectRecover!: (err: Error) => void;
    const controlled = new Promise<void>((_resolve, reject) => {
      rejectRecover = reject;
    });
    vi.mocked(recoverBrokenDeploy).mockReturnValue(controlled);

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });
    expect(res.status).toBe(202);

    await vi.waitFor(() => expect(recoverBrokenDeploy).toHaveBeenCalledTimes(1));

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

// ── Names the v1 guard lets through but the relay path builder refuses ───────
//
// The v1 routes guard `app` with APP_NAME_PATTERN (lib/app-name.ts), which
// allows dots; relayAppPath refuses what the relay refuses (no dots). So a
// dotted name passes the route guard and must still end in the route's own
// 400 invalid_app_name, with no relay call, no Deploy row and no connection-
// lost recovery (a refusal is not a lost connection).
describe("v1 routes: a name the relay path builder refuses answers 400 invalid_app_name", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue({ ...appRecord, name: "my.app" });
    mDeploy.create.mockResolvedValue({ id: "rollback-1", status: "running", serverId: "srv-a", appId: "app-a" });
    mDeploy.update.mockResolvedValue({});
  });

  const post = (path: string, body: object) =>
    appFor({ userId: "user-a", isAdmin: false }).request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  function expectNothingStartedOrRecovered() {
    expect(relayRequest).not.toHaveBeenCalled();
    expect(mDeploy.create).not.toHaveBeenCalled();
    expect(mDeploy.update).not.toHaveBeenCalled();
    expect(recoverBrokenDeploy).not.toHaveBeenCalled();
  }

  it.each(["my.app", "a.b", "v1.2"])("POST /rollback %j: 400, no Deploy row, no relay call, no recovery", async (name) => {
    const res = await post("/rollback", { server: "my-server", app: name });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_app_name");
    // Flush the fire-and-forget IIFE a leaked row would have started.
    await new Promise((r) => setTimeout(r, 0));
    expectNothingStartedOrRecovered();
  });

  it.each(["my.app", "a.b"])("GET /logs %j: 400, no relay call", async (name) => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(
      `/logs?server=my-server&app=${encodeURIComponent(name)}&lines=20`,
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_app_name");
    expectNothingStartedOrRecovered();
  });

  it.each(["my.app", "a.b"])("POST /preflight %j: 400, no relay call", async (name) => {
    const res = await post("/preflight", { server: "my-server", app: name });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_app_name");
    expectNothingStartedOrRecovered();
  });

  it("a relay-accepted name still reaches the relay on all three routes", async () => {
    mApp.findUnique.mockResolvedValue({ ...appRecord, requiredEnvKeys: [] });
    vi.mocked(relayRequest).mockResolvedValue({ success: true, passed: true });

    const logs = await appFor({ userId: "user-a", isAdmin: false }).request("/logs?server=my-server&app=my-app&lines=20");
    expect(logs.status).toBe(200);
    const pre = await post("/preflight", { server: "my-server", app: "my-app" });
    expect(pre.status).toBe(200);
    const rb = await post("/rollback", { server: "my-server", app: "my-app" });
    expect(rb.status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));

    expect(vi.mocked(relayRequest).mock.calls.map((c) => c[0].path)).toEqual([
      "/api/apps/my-app/logs?lines=20",
      "/api/apps/my-app/preflight",
      // The keyless preflight gate still reads the app's `.env` (the deploy
      // always reads it), so a second relay call follows the preflight one.
      "/api/apps/my-app/env",
      "/api/apps/my-app/rollback",
    ]);
  });
});

// ── POST /preflight for an app without required keys ──────────────────────────
//
// The deploy always reads the app's `.env` through the relay and is blocked on
// a relay 409 there. This route runs the REAL required-env gate (relay.js only
// stubs relayRequest), so a keyless app's preflight now reflects that one
// refusal and nothing else changes for it.
describe("v1 POST /preflight for an app without required keys", () => {
  const PREFLIGHT_ANSWER = { passed: true, checks: [{ name: "disk", passed: true, message: "ok" }] };

  const post = (body: object) =>
    appFor({ userId: "user-a", isAdmin: false }).request("/preflight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  /** Serve the fixed preflight answer; route every other relay call (the gate's env read) through `onEnv`. */
  function relayWithEnv(onEnv: () => Promise<unknown>) {
    vi.mocked(relayRequest).mockImplementation(async ({ path }: { path: string }) => {
      if (path.endsWith("/preflight")) return PREFLIGHT_ANSWER;
      return onEnv();
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mApp.findUnique.mockResolvedValue({ id: "app-a", requiredEnvKeys: [] });
  });

  it("reports the relay's 409 refusal as a failing required-env check (AC1)", async () => {
    const body = JSON.stringify({ error: "env_unreadable", message: "/apps/my-app/.env is a symlink, not a regular file" });
    relayWithEnv(() => Promise.reject(new RelayError(`Relay error (409): ${body}`, 409, body)));

    const res = await post({ server: "my-server", app: "my-app" });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.passed).toBe(false);
    expect(json.checks).toHaveLength(2);
    expect(json.checks[1]).toMatchObject({ name: "required-env", passed: false });
    expect(json.checks[1].message).toContain("Env file unreadable on the relay");
    expect(json.checks[1].message).toContain("symlink");
  });

  it("is the relay's own answer, no added check, when the env reads fine or the relay reports no file (AC2)", async () => {
    for (const env of [{ entries: [{ key: "A", value: "1" }] }, { entries: [] }, {}, undefined]) {
      relayWithEnv(() => Promise.resolve(env));
      const res = await post({ server: "my-server", app: "my-app" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(PREFLIGHT_ANSWER);
    }
  });

  it("adds no check and answers 200 for any other env-read failure (AC3)", async () => {
    for (const err of [
      new RelayError("Relay error (502): bad gateway", 502, "bad gateway"),
      new RelayError("Relay error (404): unknown app", 404, "unknown app"),
      RelayError.local("Server not found", 409),
      new Error("network down"),
      Object.assign(new Error("relay token could not be decrypted"), { name: "RelayTokenError" }),
    ]) {
      relayWithEnv(() => Promise.reject(err));
      const res = await post({ server: "my-server", app: "my-app" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(PREFLIGHT_ANSWER);
    }
  });

  it("does no env read at all for an app with no App row (AC5)", async () => {
    mApp.findUnique.mockResolvedValue(null);
    relayWithEnv(() => Promise.reject(new Error("the env read must not run for a row-less app")));

    const res = await post({ server: "my-server", app: "my-app" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(PREFLIGHT_ANSWER);
    expect(vi.mocked(relayRequest).mock.calls.map((c) => c[0].path)).toEqual(["/api/apps/my-app/preflight"]);
  });
});

// ── Preflight when the connect guard refuses the .env read ────────────────────
//
// The relay's own preflight call carries the actor, so an admin reaches it;
// the .env read carries no actor, so the row decides: an owned row whose id
// is not listed, on a private relayUrl, is refused for an admin too, and both
// routes must fail the check instead of answering green or 500.
describe.each([
  {
    route: "GET /api/servers/:serverId/apps/:name/preflight",
    request: async () => {
      const app = new Hono<ActorVars>();
      app.use("/*", async (c, next) => {
        c.set("isAdmin", true);
        c.set("authType", "panel");
        await next();
      });
      app.route("/servers/:serverId/apps", appsRouter as any);
      return app.request("/servers/srv-a/apps/my-app/preflight");
    },
  },
  {
    route: "POST /api/v1/preflight",
    request: async () =>
      appFor({ userId: null, isAdmin: true }).request("/preflight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ server: "my-server", app: "my-app" }),
      }),
  },
])("$route: connect-guard refusal of the .env read, admin on an owned unlisted row", ({ request }) => {
  const DISK = { name: "disk", passed: true, message: "ok" };
  const denied = (reason: ConnectDeniedError["reason"]) =>
    new TypeError("fetch failed", { cause: new ConnectDeniedError(reason, "denied: 10.9.8.7 http://127.0.0.1:8222/") });

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue({ ...ownedServer, relayUrl: "http://127.0.0.1:8222" });
    mServer.findUnique.mockResolvedValue({ ...ownedServer, relayUrl: "http://127.0.0.1:8222" });
    mSecretRows.mockResolvedValue([]);
    vi.mocked(relayRequest).mockImplementation(async ({ path }: { path: string }) => {
      if (path.endsWith("/preflight")) return { passed: true, checks: [DISK] };
      throw denied("literal");
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetSecretCryptoStateForTests();
    mSecretRows.mockResolvedValue([]);
  });

  // The full reason table lives in required-env-gate.test.ts; one row per
  // route proves the route wiring (with-keys refusal is covered by the
  // panel-secret test below).
  it("fails required-env when the .env read is refused (literal, no required keys)", async () => {
    mApp.findUnique.mockResolvedValue({ id: "app-a", requiredEnvKeys: [] });
    vi.mocked(relayRequest).mockImplementation(async ({ path }: { path: string }) => {
      if (path.endsWith("/preflight")) return { passed: true, checks: [DISK] };
      throw denied("literal");
    });

    const res = await request();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.passed).toBe(false);
    expect(json.checks).toHaveLength(2);
    expect(json.checks[1]).toMatchObject({ name: "required-env", passed: false });
    expect(json.checks[1].message).toContain("refused the connection for the .env read");
    expect(json.checks[1].message).toContain("A deploy will be refused too.");
    expect(json.checks[1].message).toContain("the relay address is a private or loopback address");
    expect(json.checks[1].message).toContain("Use a public relay address");
    expect(json.checks[1].message).toContain("TRUSTED_RELAY_SERVER_IDS");
    expect(json.checks[1].message).not.toContain("127.0.0.1");
    expect(json.checks[1].message).not.toContain("Missing required env key(s)");
  });

  it("does not report a required key stored as a panel secret as resolved when the read is refused", async () => {
    storeRows([{ appId: "app-a", key: "SESSION_KEY", valueCiphertext: sealedUnder("plain-value-5f1c9a", PANEL_KEY) }]);
    mApp.findUnique.mockResolvedValue({ id: "app-a", requiredEnvKeys: ["SESSION_KEY"] });

    const res = await request();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.passed).toBe(false);
    expect(json.checks).toHaveLength(2);
    expect(json.checks[1]).toMatchObject({ name: "required-env", passed: false });
    expect(json.checks[1].message).not.toContain("SESSION_KEY");
    expect(json.checks[1].message).not.toContain("All 1 required env key(s) resolve");
  });

  it("adds no check for a plain transport failure, without required keys", async () => {
    mApp.findUnique.mockResolvedValue({ id: "app-a", requiredEnvKeys: [] });
    vi.mocked(relayRequest).mockImplementation(async ({ path }: { path: string }) => {
      if (path.endsWith("/preflight")) return { passed: true, checks: [DISK] };
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    });

    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ passed: true, checks: [DISK] });
  });
});

// ── Preflight with stored app secrets, both preflight routes ──────────────────
//
// Real gate, real app-secrets store and real cipher: an undecryptable secret is
// a ciphertext that was really made under another key.
describe.each([
  {
    route: "GET /api/servers/:serverId/apps/:name/preflight",
    request: async () => {
      const app = new Hono<ActorVars>();
      app.use("/*", async (c, next) => {
        c.set("userId", "user-a");
        c.set("isAdmin", false);
        c.set("authType", "panel");
        await next();
      });
      app.route("/servers/:serverId/apps", appsRouter as any);
      return app.request("/servers/srv-a/apps/my-app/preflight");
    },
  },
  {
    route: "POST /api/v1/preflight",
    request: async () =>
      appFor({ userId: "user-a", isAdmin: false }).request("/preflight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ server: "my-server", app: "my-app" }),
      }),
  },
])("$route with stored app secrets", ({ request }) => {
  const DISK = { name: "disk", passed: true, message: "ok" };
  const PLAINTEXT = "plain-value-5f1c9a";

  const undecryptable = (keys: string) => ({
    name: "app-secrets",
    passed: false,
    message:
      `Cannot decrypt stored secret(s): ${keys}. Restore the APP_SECRETS_KEY they were stored under, ` +
      "or set each value again (production needs APP_SECRETS_KEY to be set).",
  });
  const resolved = { name: "required-env", passed: true, message: "All 1 required env key(s) resolve" };
  const missing = { name: "required-env", passed: false, message: "Missing required env key(s): SESSION_KEY" };
  const REFUSAL = JSON.stringify({ error: "env_unreadable", message: ".env is a symlink" });
  const refused = { name: "required-env", passed: false, message: expect.stringContaining("symlink") };

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mServer.findUnique.mockResolvedValue(ownedServer);
    vi.mocked(relayRequest).mockImplementation(async ({ path }: { path: string }) =>
      path.endsWith("/preflight") ? { passed: true, checks: [DISK] } : { entries: [] },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    __resetSecretCryptoStateForTests();
    mSecretRows.mockResolvedValue([]);
  });

  it.each<{
    name: string;
    required: string[];
    stored: Record<string, "readable" | "foreign">;
    /** Secrets of ANOTHER app (app-b), which this app's read must never see. */
    otherAppStored?: Record<string, "readable" | "foreign">;
    production?: boolean;
    envRefused?: boolean;
    added: Array<{ name: string; passed: boolean; message: string }>;
  }>([
    { name: "none stored", required: [], stored: {}, added: [] },
    {
      name: "all stored secrets decrypt",
      required: ["API_TOKEN"],
      stored: { API_TOKEN: "readable", DB_PASSWORD: "readable" },
      added: [resolved],
    },
    {
      name: "a required key only another app has stored is still missing",
      required: ["SESSION_KEY"],
      stored: {},
      otherAppStored: { SESSION_KEY: "readable" },
      added: [missing],
    },
    {
      name: "one of several does not decrypt, no required keys",
      required: [],
      stored: { API_TOKEN: "readable", DB_PASSWORD: "foreign", SMTP_PASSWORD: "readable" },
      added: [undecryptable("DB_PASSWORD")],
    },
    {
      name: "none decrypts, no required keys",
      required: [],
      stored: { API_TOKEN: "foreign", DB_PASSWORD: "foreign" },
      added: [undecryptable("API_TOKEN, DB_PASSWORD")],
    },
    {
      name: "an undecryptable required key still counts as present",
      required: ["API_TOKEN"],
      stored: { API_TOKEN: "foreign" },
      added: [resolved, undecryptable("API_TOKEN")],
    },
    {
      name: "undecryptable next to a missing required key",
      required: ["SESSION_KEY"],
      stored: { DB_PASSWORD: "foreign" },
      added: [missing, undecryptable("DB_PASSWORD")],
    },
    {
      name: "undecryptable next to a refused env file, no required keys",
      required: [],
      stored: { DB_PASSWORD: "foreign" },
      envRefused: true,
      added: [refused, undecryptable("DB_PASSWORD")],
    },
    {
      name: "undecryptable next to a refused env file, with required keys",
      required: ["SESSION_KEY"],
      stored: { DB_PASSWORD: "foreign" },
      envRefused: true,
      added: [refused, undecryptable("DB_PASSWORD")],
    },
    {
      name: "production without APP_SECRETS_KEY names every stored key",
      required: [],
      stored: { API_TOKEN: "readable", DB_PASSWORD: "readable" },
      production: true,
      added: [undecryptable("API_TOKEN, DB_PASSWORD")],
    },
  ])("$name", async ({ required, stored, otherAppStored, production, envRefused, added }) => {
    const sealed = {
      foreign: sealedUnder(PLAINTEXT, "an-earlier-key"),
      readable: sealedUnder(PLAINTEXT, PANEL_KEY),
    };
    // Stored in descending key order, next to another app's secrets: an
    // undecryptable one, plus (in one row) a key this app itself requires.
    const rows = Object.entries(stored)
      .reverse()
      .map(([key, kind]) => ({ appId: "app-a", key, valueCiphertext: sealed[kind] }));
    const other: Record<string, "readable" | "foreign"> = { OTHER_APP_TOKEN: "foreign", ...otherAppStored };
    const otherRows = Object.entries(other).map(([key, kind]) => ({
      appId: "app-b",
      key,
      valueCiphertext: sealed[kind],
    }));
    storeRows([...rows, ...otherRows]);
    mApp.findUnique.mockResolvedValue({ id: "app-a", requiredEnvKeys: required });
    if (envRefused) {
      vi.mocked(relayRequest).mockImplementation(async ({ path }: { path: string }) => {
        if (path.endsWith("/preflight")) return { passed: true, checks: [DISK] };
        throw new RelayError(`Relay error (409): ${REFUSAL}`, 409, REFUSAL);
      });
    }
    if (production) {
      vi.stubEnv("NODE_ENV", "production");
      useKey("");
    }
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );

    const res = await request();

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ passed: added.every((c) => c.passed), checks: [DISK, ...added] });
    const seen = text + logs.flatMap((spy) => spy.mock.calls.flat()).map(String).join("\n");
    for (const secret of [
      PLAINTEXT,
      ...[...rows, ...otherRows].flatMap((row) => row.valueCiphertext.split(":").slice(1)),
      "unable to authenticate",
      "must be set in production",
    ]) {
      expect(seen).not.toContain(secret);
    }
  });

  it("answers 500, naming no key as undecryptable, when the secret lookup itself fails", async () => {
    mSecretRows.mockRejectedValue(new Error("connection reset"));
    mApp.findUnique.mockResolvedValue({ id: "app-a", requiredEnvKeys: [] });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await request();

    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("app-secrets");
  });
});

// ── The masked listing is scoped to its own app ───────────────────────────────
//
// Same harness as above: real app-secrets module, real cipher, the store
// stand-in answers for every app at once. What the route puts in the response
// is the only thing observed, so a read that stopped filtering by app shows up
// here as a foreign key name in the body.
describe("GET /servers/:serverId/apps/:name/secrets — app scope of the masked read", () => {
  const APP_SECRET = "app-a-secret-value-2b8d";
  const FOREIGN_SECRET = "app-b-secret-value-7c41";

  beforeEach(() => {
    vi.clearAllMocks();
    mServer.findFirst.mockResolvedValue(ownedServer);
    mServer.findUnique.mockResolvedValue(ownedServer);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetSecretCryptoStateForTests();
    mSecretRows.mockResolvedValue([]);
  });

  it("names only the requested app's keys, though another app stores the same key it requires", async () => {
    storeRows([
      { appId: "app-b", key: "SESSION_KEY", valueCiphertext: sealedUnder(FOREIGN_SECRET, PANEL_KEY) },
      {
        appId: "app-a",
        key: "DB_PASSWORD",
        valueCiphertext: sealedUnder(APP_SECRET, PANEL_KEY),
        updatedAt: new Date("2026-06-01T00:00:00.000Z"),
      },
    ]);
    mApp.findUnique.mockResolvedValue({ id: "app-a", requiredEnvKeys: ["SESSION_KEY"] });

    const app = new Hono<ActorVars>();
    app.use("/*", async (c, next) => {
      c.set("userId", "user-a");
      c.set("isAdmin", false);
      c.set("authType", "panel");
      await next();
    });
    app.route("/servers/:serverId/apps", appsRouter as any);
    const res = await app.request("/servers/srv-a/apps/my-app/secrets");

    expect(res.status).toBe(200);
    const body = await res.json();
    // Exact: the stand-in answers with whole rows, so a stored value or a foreign key would show up here.
    expect(body).toEqual({
      secrets: [{ key: "DB_PASSWORD", set: true, updatedAt: "2026-06-01T00:00:00.000Z" }],
      requiredEnvKeys: ["SESSION_KEY"],
    });
  });
});

// ── The provisioning read decrypts only the deployed app's rows ───────────────
//
// provisionAndCheckAppSecrets is what a deploy runs (streamDeploy is stubbed
// in this file, so the provisioning step is called directly). The write at the
// relay mock is the outer boundary: the entries it receives, and the key names
// the result reports, must hold the deployed app's secrets and nothing else.
describe("provisionAndCheckAppSecrets — app scope of the decrypted read", () => {
  const APP_SECRET = "app-a-secret-value-2b8d";
  const FOREIGN_SECRET = "app-b-secret-value-7c41";

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(relayRequest).mockImplementation(async ({ method }: { method?: string }) =>
      method === "PUT" ? {} : { entries: [] },
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetSecretCryptoStateForTests();
    mSecretRows.mockResolvedValue([]);
  });

  it("provisions and reports only the deployed app's secrets, and still calls the other app's key missing", async () => {
    storeRows([
      { appId: "app-a", key: "DB_PASSWORD", valueCiphertext: sealedUnder(APP_SECRET, PANEL_KEY) },
      { appId: "app-b", key: "SESSION_KEY", valueCiphertext: sealedUnder(FOREIGN_SECRET, PANEL_KEY) },
    ]);

    const result = await provisionAndCheckAppSecrets({
      serverId: "srv-a",
      appId: "app-a",
      appName: "my-app",
      requiredKeys: ["DB_PASSWORD", "SESSION_KEY"],
    });

    expect(result).toEqual({
      provisionedKeys: ["DB_PASSWORD"],
      wrote: true,
      missing: ["SESSION_KEY"],
    });
    const put = vi.mocked(relayRequest).mock.calls.find((c) => c[0].method === "PUT")?.[0];
    expect(put?.path).toBe("/api/apps/my-app/env");
    expect(put?.body).toEqual({ entries: [{ key: "DB_PASSWORD", value: APP_SECRET }] });
  });
});

describe("v1 filters and ids with a NUL character", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["/deploys?app_id=a%00", 400, { error: "bad_request", message: "app_id must not contain a NUL character or an unpaired surrogate" }],
    ["/deploys?status=a%00", 400, { error: "bad_request", message: "status must not contain a NUL character or an unpaired surrogate" }],
    ["/deploy/a%00", 404, { error: "not_found", message: "Deploy not found" }],
  ])("GET %s: %i without a lookup", async (path, status, body) => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(path);

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(mDeploy.findMany).not.toHaveBeenCalled();
    expect(mDeploy.count).not.toHaveBeenCalled();
    expect(mDeploy.findUnique).not.toHaveBeenCalled();
  });
});
