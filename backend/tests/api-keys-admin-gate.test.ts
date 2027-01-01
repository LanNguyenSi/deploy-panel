/**
 * /api/api-keys is admin-only, enforced where app.ts mounts it
 * (requireAuth + requirePanelAuth), through the real createApp.
 *
 * The hole this guards: a native GitHub OAuth `user_session` is
 * `authType "session"` with `isAdmin false`. The gate used to reject only
 * `authType "api_key"`, so such a user could POST a key. The new ApiKey row
 * has no userId, which requireAuth treats as a legacy admin key, so any
 * signed-in user could mint an admin credential, list every tenant's keys and
 * revoke any key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    apiKey: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    session: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    server: {
      findMany: vi.fn().mockResolvedValue([]),
      // A public address literal: the non-admin target guard looks nothing up.
      findUnique: vi.fn().mockResolvedValue({ id: "srv-1", userId: "user-9", name: "srv-1", relayUrl: "https://93.184.215.14" }),
      findFirst: vi.fn().mockResolvedValue({ id: "srv-1", userId: "user-9", name: "srv-1", relayUrl: "https://93.184.215.14" }),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    app: {
      findUnique: vi.fn().mockResolvedValue({ id: "app-1" }),
      upsert: vi.fn().mockResolvedValue({ id: "app-1" }),
    },
    appSecret: { findMany: vi.fn().mockResolvedValue([{ key: "API_TOKEN" }]) },
    envVarChange: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  },
}));

vi.mock("../src/lib/audit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/audit.js")>();
  return { ...actual, audit: vi.fn() };
});

vi.mock("../src/lib/relay.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/relay.js")>();
  const entries = [
    { key: "NODE_ENV", value: "production" },
    { key: "API_TOKEN", value: "stored-secret-value" },
  ];
  return { ...actual, relayRequest: vi.fn(async () => ({ entries })) };
});

vi.mock("../src/services/ssh-executor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/ssh-executor.js")>();
  return { ...actual, executeSshCommand: vi.fn() };
});

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    PORT: 3001,
    ALLOWED_GITHUB_LOGINS: "",
    TRUSTED_RELAY_SERVER_IDS: [] as string[],
  },
  allowedGitHubLogins: [],
}));

import { prisma } from "../src/lib/prisma.js";
import { audit } from "../src/lib/audit.js";
import { createApp } from "../src/app.js";
import { _resetLoginRateLimit } from "../src/lib/login-rate-limit.js";
import { createPanelSession } from "../src/lib/panel-session.js";
import { executeSshCommand } from "../src/services/ssh-executor.js";

const PANEL = "panel-token-must-be-16chars";

const mApiKey = prisma.apiKey as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};
const mSession = prisma.session as unknown as { findUnique: ReturnType<typeof vi.fn> };
const mServer = prisma.server as unknown as { findMany: ReturnType<typeof vi.fn> };

const app = createApp("http://localhost:3000");

type Creds = Record<string, string>;
const panelBearer: Creds = { Authorization: `Bearer ${PANEL}` };
// A browser on the panel: a session cookie changes state only with its Origin.
const fromPanel: Creds = { Origin: "http://localhost:3000" };
// A live admin session, as POST /api/auth/login issues it.
const panelCookie: Creds = { ...fromPanel, Cookie: `panel_session=${createPanelSession()}` };
// The raw PANEL_TOKEN is a Bearer credential only, not a session cookie.
const rawTokenCookie: Creds = { ...fromPanel, Cookie: `panel_session=${PANEL}` };
const userSession: Creds = { ...fromPanel, Cookie: "user_session=raw-user-session-token" };
const adminApiKey: Creds = { Authorization: "Bearer dp_legacyadminkey" };
const userApiKey: Creds = { Authorization: "Bearer dp_userboundkey" };

const list = (h: Creds) => app.request("/api/api-keys", { headers: h });
const create = (h: Creds) =>
  app.request("/api/api-keys", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...h },
    body: JSON.stringify({ name: "ci" }),
  });
const revoke = (h: Creds) => app.request("/api/api-keys/key-1", { method: "DELETE", headers: h });

beforeEach(() => {
  vi.clearAllMocks();
  mApiKey.findMany.mockResolvedValue([]);
  mApiKey.create.mockImplementation(async ({ data }: { data: { name: string; keyHash: string; keyPrefix: string } }) => ({
    id: "new-key",
    name: data.name,
    keyHash: data.keyHash,
    keyPrefix: data.keyPrefix,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  }));
  mApiKey.delete.mockResolvedValue({ id: "key-1", name: "victim", keyPrefix: "dp_abcdefgh" });
  mApiKey.findUnique.mockImplementation(async ({ where }: { where: { keyHash: string } }) => {
    // Resolve by presented key: hashApiKey is deterministic, so match on the
    // two fixtures by recomputing their hashes lazily.
    const { hashApiKey } = await import("../src/middleware/auth.js");
    if (where.keyHash === hashApiKey("dp_legacyadminkey")) {
      return { id: "k-admin", name: "legacy", keyHash: where.keyHash, userId: null, revokedAt: null };
    }
    if (where.keyHash === hashApiKey("dp_userboundkey")) {
      return { id: "k-user", name: "broker", keyHash: where.keyHash, userId: "user-9", revokedAt: null };
    }
    return null;
  });
  // A valid, unexpired non-admin OAuth session.
  mSession.findUnique.mockResolvedValue({ userId: "user-1", expiresAt: new Date(Date.now() + 60_000) });
});

describe("non-admin GitHub OAuth user_session is refused on every api-keys route", () => {
  it("GET: 403 forbidden, keys are not listed", async () => {
    const res = await list(userSession);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("forbidden");
    expect(body.message).toMatch(/admin/i);
    expect(mApiKey.findMany).not.toHaveBeenCalled();
  });

  it("POST: 403 forbidden, no key row is created and nothing is audited", async () => {
    const res = await create(userSession);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("forbidden");
    expect(mApiKey.create).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("DELETE: 403 forbidden, no key is deleted and nothing is audited", async () => {
    const res = await revoke(userSession);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("forbidden");
    expect(mApiKey.delete).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("the raw PANEL_TOKEN as panel_session cookie is refused on every api-keys route", () => {
  beforeEach(() => _resetLoginRateLimit());

  it("GET, POST and DELETE answer 401 and touch nothing", async () => {
    expect((await list(rawTokenCookie)).status).toBe(401);
    expect((await create(rawTokenCookie)).status).toBe(401);
    expect((await revoke(rawTokenCookie)).status).toBe(401);
    expect(mApiKey.findMany).not.toHaveBeenCalled();
    expect(mApiKey.create).not.toHaveBeenCalled();
    expect(mApiKey.delete).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("an API key's server list follows its binding", () => {
  // The api-keys routes refuse every API key by its type, so they cannot tell
  // whether a key counts as admin. An owner-scoped list can.
  const serverRows = [
    { id: "srv-user-9", userId: "user-9", name: "user-9-server", _count: { apps: 0 } },
    { id: "srv-user-2", userId: "user-2", name: "user-2-server", _count: { apps: 0 } },
  ];

  beforeEach(() => {
    // Answer like a store: keep only rows matching every `where` entry by
    // plain equality. No admin knowledge here; the route's `where` decides.
    mServer.findMany.mockImplementation(async ({ where = {} }: { where?: Record<string, unknown> }) =>
      serverRows.filter((row) =>
        Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value),
      ),
    );
  });

  afterEach(() => {
    // clearAllMocks keeps implementations, so put the default back.
    mServer.findMany.mockResolvedValue([]);
  });

  it.each([
    ["a key without a userId", adminApiKey, ["srv-user-9", "srv-user-2"]],
    ["a user-bound key", userApiKey, ["srv-user-9"]],
  ] as const)("%s: GET /api/servers returns the servers it may see and stays refused on the api-keys routes", async (_label, creds, expectedIds) => {
    const res = await app.request("/api/servers", { headers: creds });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { servers: { id: string }[] };
    expect(body.servers.map((server) => server.id)).toEqual([...expectedIds]);
    expect((await list(creds)).status).toBe(403);
  });
});

describe("API key auth stays refused (legacy admin key and user-bound key)", () => {
  it.each([
    ["legacy admin key", adminApiKey],
    ["user-bound key", userApiKey],
  ])("%s: GET, POST and DELETE answer 403 and touch nothing", async (_label, creds) => {
    expect((await list(creds)).status).toBe(403);
    expect((await create(creds)).status).toBe(403);
    expect((await revoke(creds)).status).toBe(403);
    expect(mApiKey.findMany).not.toHaveBeenCalled();
    expect(mApiKey.create).not.toHaveBeenCalled();
    expect(mApiKey.delete).not.toHaveBeenCalled();
  });

  it("the legacy admin key is refused with the panel-authentication message", async () => {
    const body = (await (await list(adminApiKey)).json()) as { message: string };
    expect(body.message).toMatch(/panel authentication/i);
  });
});

describe.each([
  ["panel token (Bearer)", panelBearer, "panel"],
  ["panel_session cookie", panelCookie, "session"],
])("%s is allowed", (_label, creds, expectedActor) => {
  it("GET: 200 with the key list", async () => {
    const res = await list(creds);
    expect(res.status).toBe(200);
    expect(mApiKey.findMany).toHaveBeenCalledOnce();
  });

  it("POST: 201, key stored without userId, audit actor is the real actor with no secret", async () => {
    const res = await create(creds);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { key: { secret: string } };
    expect(mApiKey.create).toHaveBeenCalledOnce();
    expect(mApiKey.create.mock.calls[0][0].data).not.toHaveProperty("userId");
    expect(audit).toHaveBeenCalledWith("api_key.create", "ci", expect.any(String), expectedActor, null);
    const detail = (audit as unknown as ReturnType<typeof vi.fn>).mock.calls[0][2] as string;
    expect(detail).not.toContain(body.key.secret);
  });

  it("DELETE: 200, key deleted, audit actor is the real actor", async () => {
    const res = await revoke(creds);
    expect(res.status).toBe(200);
    expect(mApiKey.delete).toHaveBeenCalledWith({ where: { id: "key-1" } });
    expect(audit).toHaveBeenCalledWith("api_key.revoke", "victim", "prefix: dp_abcdefgh", expectedActor, null);
  });
});

describe("unauthenticated", () => {
  it("no credential: 401 on every route", async () => {
    expect((await list({})).status).toBe(401);
    expect((await create({})).status).toBe(401);
    expect((await revoke({})).status).toBe(401);
  });
});

describe("requirePanelAuth on its own", () => {
  it("fails closed when no auth middleware set isAdmin", async () => {
    const { Hono } = await import("hono");
    const { requirePanelAuth } = await import("../src/middleware/auth.js");
    const app = new Hono();
    app.use("*", requirePanelAuth);
    app.get("/", (c) => c.json({ ok: true }));
    const res = await app.request("/");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "forbidden" });
  });
});

// The env routes through the real requireAuth: a key may write env values but
// is shown none of them, and the value of a managed key reaches no caller.
describe("env values per credential", () => {
  beforeEach(() => {
    _resetLoginRateLimit();
    // The user session and the user-bound key belong to the owner of srv-1.
    mSession.findUnique.mockResolvedValue({ userId: "user-9", expiresAt: new Date(Date.now() + 60_000) });
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ githubLogin: "owner" } as never);
  });

  const url = "/api/servers/srv-1/apps/web/env";
  const read = (h: Creds) => app.request(url, { headers: h });
  const write = (h: Creds) =>
    app.request(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...h },
      body: JSON.stringify({ entries: [{ key: "NODE_ENV", value: "production" }] }),
    });

  const shown = [
    { key: "NODE_ENV", value: "production", sensitive: false },
    { key: "API_TOKEN", value: null, sensitive: true, managed: true },
  ];
  const masked = [
    { key: "NODE_ENV", value: null, sensitive: false, masked: true },
    { key: "API_TOKEN", value: null, sensitive: true, managed: true, masked: true },
  ];

  it.each([
    ["PANEL_TOKEN", panelBearer, shown],
    ["an admin session", panelCookie, shown],
    ["a user session on its own server", userSession, shown],
    ["an admin API key", adminApiKey, masked],
    ["a user's API key", userApiKey, masked],
  ])("%s: GET and the answer of PUT", async (_label, creds, expected) => {
    const got = await read(creds);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({ entries: expected });

    const put = await write(creds);
    expect(put.status).toBe(200);
    expect((await put.json()).entries).toEqual(expected);
  });
});

// Where a server's relay is (host, relayUrl, the relay installer) is changed
// with a panel login or PANEL_TOKEN, never with an API key. Real requireAuth;
// every address is a public literal and SSH is a stub.
describe("a server's relay target per credential", () => {
  const STORED = { host: "93.184.215.14", relayUrl: "https://93.184.215.14" };
  const row = { id: "srv-1", userId: "user-9", name: "srv-1", ...STORED, relayToken: null, relayRole: "full" };
  // The field, what differs in the stored row, and the change.
  const moved = [
    ["host", {}, { host: "93.184.215.15" }],
    ["relayUrl", {}, { relayUrl: "https://93.184.215.15" }],
    ["relayRole", { relayRole: "metrics" }, { relayRole: "full" }],
    ["relayRole", { relayRole: null }, { relayRole: "full" }],
  ] as const;
  const store = (stored: object) =>
    db.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id ? { ...row, ...stored } : null);
  const keys = [
    ["an admin API key", adminApiKey],
    ["a user's API key", userApiKey],
  ] as const;
  const logins = [
    ["PANEL_TOKEN", panelBearer],
    ["an admin session", panelCookie],
    ["a user session on its own server", userSession],
  ] as const;

  const db = prisma.server as unknown as Record<
    "findUnique" | "create" | "update" | "delete",
    ReturnType<typeof vi.fn>
  >;

  beforeEach(() => {
    _resetLoginRateLimit();
    mSession.findUnique.mockResolvedValue({ userId: "user-9", expiresAt: new Date(Date.now() + 60_000) });
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ githubLogin: "owner" } as never);
    // The row by its id; no server has the host a POST asks for.
    db.findUnique.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? row : null));
    db.create.mockResolvedValue(row);
    db.update.mockResolvedValue(row);
    db.delete.mockResolvedValue(row);
    vi.mocked(executeSshCommand).mockRejectedValue(new Error("stubbed ssh"));
  });

  const send = (method: string, path: string, creds: Creds, body?: object) =>
    app.request(path, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...creds },
      body: body ? JSON.stringify(body) : undefined,
    });

  describe.each(keys)("%s", (_label, creds) => {
    it.each(moved)("PATCH that changes %s (stored %o) answers 403 and writes nothing", async (_field, stored, change) => {
      store(stored);
      const res = await send("PATCH", "/api/servers/srv-1", creds, { name: "renamed", ...change });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "panel_auth_required" });
      expect(db.update).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it("PATCH with the stored host, relayUrl and relayRole writes the other fields only", async () => {
      const res = await send("PATCH", "/api/servers/srv-1", creds, {
        ...STORED,
        relayRole: "full",
        name: "renamed",
        sshKeyPath: "/keys/a",
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalledOnce();
      expect(db.update.mock.calls[0][0].data).toStrictEqual({
        name: "renamed",
        sshKeyPath: "/keys/a",
        host: undefined,
        relayUrl: undefined,
        relayRole: undefined,
      });
    });

    it.each([
      ["install-relay", "/api/servers/install-relay", { name: "new", host: "93.184.215.15", sshPassword: "pw" }],
      ["re-install", "/api/servers/srv-1/install-relay", { sshPassword: "pw" }],
    ])("%s answers 403 before SSH, a row and the event stream", async (_route, path, body) => {
      const res = await send("POST", path, creds, body);

      expect(res.status).toBe(403);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toMatchObject({ error: "panel_auth_required" });
      expect(executeSshCommand).not.toHaveBeenCalled();
      expect(db.create).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it.each([
      ["create", "POST", "/api/servers", { name: "new", ...STORED }, 201],
      ["read", "GET", "/api/servers/srv-1", undefined, 200],
      ["test", "POST", "/api/servers/srv-1/test", undefined, 200],
      ["delete", "DELETE", "/api/servers/srv-1", undefined, 200],
    ] as const)("may still %s a server", async (_action, method, path, body, status) => {
      // Without a relayUrl the connection test answers without calling a relay.
      if (path.endsWith("/test")) db.findUnique.mockResolvedValue({ ...row, relayUrl: null });

      expect((await send(method, path, creds, body)).status).toBe(status);
    });
  });

  describe.each(logins)("%s", (_label, creds) => {
    it.each(moved)("PATCH changes %s (stored %o)", async (field, stored, change) => {
      store(stored);
      const res = await send("PATCH", "/api/servers/srv-1", creds, change);

      expect(res.status).toBe(200);
      expect(db.update.mock.calls[0][0].data[field]).toBe(Object.values(change)[0]);
    });

    it.each([
      ["install-relay", "/api/servers/install-relay", { name: "new", host: "93.184.215.15", sshPassword: "pw" }],
      ["re-install", "/api/servers/srv-1/install-relay", { sshPassword: "pw" }],
    ])("%s opens SSH", async (_route, path, body) => {
      const res = await send("POST", path, creds, body);

      expect(res.status).toBe(200);
      await res.text();
      expect(executeSshCommand).toHaveBeenCalledOnce();
    });
  });
});
