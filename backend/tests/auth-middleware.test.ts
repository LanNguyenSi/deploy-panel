import { describe, expect, it, vi, beforeEach } from "vitest";
import { Hono } from "hono";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    apiKey: { findUnique: vi.fn(), update: vi.fn().mockResolvedValue({}), delete: vi.fn(), deleteMany: vi.fn() },
    session: { findUnique: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
    user: { findUnique: vi.fn(), delete: vi.fn() },
  },
}));

// The parsed ALLOWED_GITHUB_LOGINS; each test fills it.
const allowlist = vi.hoisted(() => [] as string[]);

vi.mock("../src/config/index.js", () => ({
  allowedGitHubLogins: allowlist,
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    PORT: 3001,
  },
}));

import { prisma } from "../src/lib/prisma.js";
import { requireAuth } from "../src/middleware/auth.js";
import {
  UNKNOWN_CLIENT_KEY,
  _loginFailureCount,
  _lookupSlotsInFlight,
  _resetLoginRateLimit,
} from "../src/lib/login-rate-limit.js";
import { createPanelSession } from "../src/lib/panel-session.js";

const findUnique = prisma.apiKey.findUnique as unknown as ReturnType<typeof vi.fn>;

function probeApp() {
  const app = new Hono();
  app.use("*", requireAuth);
  app.get("/probe", (c) => c.json({ ok: true }));
  return app;
}

describe("requireAuth — ApiKey revoked handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetLoginRateLimit();
  });

  it("rejects a revoked dp_ API key with 401", async () => {
    findUnique.mockResolvedValue({
      id: "key-1",
      keyHash: "hash",
      name: "project-pilot",
      userId: "user-1",
      revokedAt: new Date("2026-01-01"),
    });

    const res = await probeApp().request("/probe", {
      headers: { Authorization: "Bearer dp_revokedkeyvalue123" },
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as { message: string };
    expect(body.message).toMatch(/invalid or revoked/i);
  });

  it("accepts an unrevoked dp_ API key", async () => {
    findUnique.mockResolvedValue({
      id: "key-1",
      keyHash: "hash",
      name: "project-pilot",
      userId: "user-1",
      revokedAt: null,
    });

    const res = await probeApp().request("/probe", {
      headers: { Authorization: "Bearer dp_validkeyvalue123" },
    });

    expect(res.status).toBe(200);
  });

  it("rejects dp_ keys with no matching row at all", async () => {
    findUnique.mockResolvedValue(null);

    const res = await probeApp().request("/probe", {
      headers: { Authorization: "Bearer dp_unknown" },
    });

    expect(res.status).toBe(401);
  });
});

// ALLOWED_GITHUB_LOGINS also gates the credentials a user already holds.

const mSessionFind = prisma.session.findUnique as unknown as ReturnType<typeof vi.fn>;
const mUserFind = prisma.user.findUnique as unknown as ReturnType<typeof vi.fn>;

/** The stored login of user-1; null means there is no user row. */
let storedLogin: string | null = "alice";
/** False turns the key into a revoked one and the session into a dead one. */
let credentialLive = true;

const userRow = () => (storedLogin === null ? null : { githubLogin: storedLogin });

/** Answer like the database: the key's user only when the query includes it. */
function seedDatabase(keyUserId: string | null = "user-1") {
  findUnique.mockImplementation(async ({ include }: { include?: { user?: unknown } }) => ({
    id: "key-1",
    name: "ci",
    userId: keyUserId,
    revokedAt: credentialLive ? null : new Date("2026-01-01"),
    ...(include?.user ? { user: keyUserId === null ? null : userRow() } : {}),
  }));
  mSessionFind.mockImplementation(async () =>
    credentialLive ? { userId: "user-1", expiresAt: new Date(Date.now() + 60_000) } : null,
  );
  mUserFind.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === "user-1" ? userRow() : null,
  );
}

const USER_CREDENTIALS = [
  { credential: "user_session cookie", headers: { Cookie: "user_session=raw-token" } as Record<string, string> },
  { credential: "dp_ key with a userId", headers: { Authorization: "Bearer dp_userbound" } as Record<string, string> },
];

/** What a caller sees of one request, the failure count included. */
async function answer(headers: Record<string, string>) {
  _resetLoginRateLimit();
  const res = await probeApp().request("/probe", { headers });
  return {
    status: res.status,
    body: await res.json(),
    cookies: res.headers.getSetCookie(),
    failures: _loginFailureCount(UNKNOWN_CLIENT_KEY),
  };
}

function expectNothingDeleted() {
  for (const write of [
    prisma.apiKey.delete,
    prisma.apiKey.deleteMany,
    prisma.session.delete,
    prisma.session.deleteMany,
    prisma.user.delete,
  ]) {
    expect(write).not.toHaveBeenCalled();
  }
}

describe("requireAuth: user-bound credentials follow ALLOWED_GITHUB_LOGINS", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetLoginRateLimit();
    allowlist.length = 0;
    storedLogin = "alice";
    credentialLive = true;
    seedDatabase();
  });

  const CASES = [
    { name: "a listed login", list: ["bob", "alice"], login: "alice", served: true },
    { name: "a listed login in another casing", list: ["alice"], login: "ALice", served: true },
    { name: "a login that is not listed", list: ["bob"], login: "alice", served: false },
    { name: "an empty stored login", list: ["alice"], login: "", served: false },
    { name: "a missing user row", list: ["alice"], login: null, served: false },
    { name: "any login with an empty list", list: [], login: "alice", served: true },
    { name: "a missing user row with an empty list", list: [], login: null, served: true },
  ];

  describe.each(USER_CREDENTIALS)("$credential", ({ headers }) => {
    it.each(CASES)("$name: served $served", async ({ list, login, served }) => {
      // The reference answer: the same credential, revoked or dead.
      credentialLive = false;
      const dead = await answer(headers);
      expect(dead).toMatchObject({ status: 401, failures: 1 });
      credentialLive = true;
      vi.clearAllMocks();

      allowlist.push(...list);
      storedLogin = login;
      const got = await answer(headers);

      if (served) {
        expect(got).toMatchObject({ status: 200, cookies: [], failures: 0 });
      } else {
        expect(got).toEqual(dead);
        expect(prisma.apiKey.update).not.toHaveBeenCalled();
      }
      expectNothingDeleted();
    });

    it("works again with the same credential once the login is back on the list", async () => {
      allowlist.push("bob");
      expect((await answer(headers)).status).toBe(401);
      allowlist.push("alice");
      expect((await answer(headers)).status).toBe(200);
      expectNothingDeleted();
    });
  });

  it.each([
    { credential: "PANEL_TOKEN", headers: () => ({ Authorization: "Bearer panel-token-must-be-16chars" }) },
    { credential: "the admin session cookie", headers: () => ({ Cookie: `panel_session=${createPanelSession()}` }) },
    { credential: "a dp_ key without a userId", headers: () => ({ Authorization: "Bearer dp_legacy" }) },
  ])("$credential is served whatever the list says", async ({ headers }) => {
    allowlist.push("bob");
    storedLogin = null;
    seedDatabase(null);
    expect(await answer(headers() as Record<string, string>)).toMatchObject({ status: 200, failures: 0 });
  });

  it("a user lookup that throws for a live session records nothing and frees its lookup slot", async () => {
    allowlist.push("alice");
    mUserFind.mockRejectedValue(new Error("db down"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await probeApp().request("/probe", { headers: USER_CREDENTIALS[0].headers });
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(_loginFailureCount(UNKNOWN_CLIENT_KEY)).toBe(0);
    expect(_lookupSlotsInFlight(UNKNOWN_CLIENT_KEY)).toBe(0);
  });
});
