/**
 * Failed credential presentations on GET /api/auth/check and in the
 * requireAuth middleware share the failure budget of POST /api/auth/login
 * (lib/login-rate-limit.ts). Without this, the 10-per-15-minutes limit on
 * /login could be bypassed by guessing PANEL_TOKEN as a Bearer header, or a
 * panel_session value as a cookie, on any requireAuth route or on /check.
 *
 * Rules pinned here:
 * - every failed presentation records one failure: a non-dp_ Bearer, a
 *   panel_session cookie that is not a live panel session (the raw
 *   PANEL_TOKEN included), an unknown or revoked dp_ key, a user_session
 *   cookie without a valid session; a failing Bearer next to a succeeding
 *   cookie still records one;
 * - a successful presentation never records and never clears other failures;
 * - a blocked key gets 429 rate_limited with Retry-After before any
 *   comparison or lookup, valid credentials included;
 * - a failed panel_session or user_session cookie is cleared with a
 *   Set-Cookie (also on the 429 when carried), a request without one or with
 *   a valid one gets no clearing header;
 * - a stale cookie (a session the server no longer holds, for example after a
 *   restart or a PANEL_TOKEN rotation) costs one failure per request (no
 *   dedupe), so one dashboard load with its two parallel requests costs 2.
 *
 * In production the cookies are named __Host-panel_session and
 * __Host-user_session; a cookie under the plain name is not read, cleared or
 * counted there.
 *
 * Direct app.request() calls have no socket, so every request here lands on
 * the shared "unknown" key (the key rule itself is tested in
 * login-rate-limit.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn().mockResolvedValue(null) },
    deploy: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    apiKey: { findUnique: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    session: { findUnique: vi.fn() },
    user: { upsert: vi.fn(), findUnique: vi.fn() },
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
    ALLOWED_GITHUB_LOGINS: "",
  },
  allowedGitHubLogins: [],
}));

import { prisma } from "../src/lib/prisma.js";
import { config } from "../src/config/index.js";
import { createApp } from "../src/app.js";
import { _resetPanelSessions, createPanelSession } from "../src/lib/panel-session.js";
import { hashSessionToken } from "../src/lib/session.js";
import {
  LOGIN_RATE_MAX,
  UNKNOWN_CLIENT_KEY,
  _loginFailureCount,
  _resetLoginRateLimit,
  recordLoginFailure,
} from "../src/lib/login-rate-limit.js";

const PANEL = "panel-token-must-be-16chars";
const STALE_SESSION = "0".repeat(64);
const CLEAR = "panel_session=; Path=/; HttpOnly; Max-Age=0";
// Attributes of the cookie the OAuth callback issues (buildUserSessionCookie),
// Secure only in production.
const CLEAR_USER = "user_session=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/";
// The same two in production, where the names carry the __Host- prefix.
const CLEAR_HOST = "__Host-panel_session=; Path=/; HttpOnly; Max-Age=0; Secure";
const CLEAR_HOST_USER = "__Host-user_session=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/; Secure";

const mApiKey = prisma.apiKey as unknown as { findUnique: ReturnType<typeof vi.fn> };
const mSession = prisma.session as unknown as { findUnique: ReturnType<typeof vi.fn> };

const app = createApp("http://localhost:3000");

// A live admin session, as POST /api/auth/login issues it.
let session = "";

const servers = (headers: Record<string, string>) => app.request("/api/servers", { headers });
const check = (headers: Record<string, string>) => app.request("/api/auth/check", { headers });
const failures = () => _loginFailureCount(UNKNOWN_CLIENT_KEY);
const setCookies = (res: Response) => res.headers.getSetCookie();
const block = () => {
  for (let i = 0; i < LOGIN_RATE_MAX; i++) recordLoginFailure(UNKNOWN_CLIENT_KEY);
};

beforeEach(() => {
  vi.clearAllMocks();
  config.PANEL_TOKEN = PANEL;
  config.NODE_ENV = "test";
  _resetLoginRateLimit();
  _resetPanelSessions();
  session = createPanelSession();
  mApiKey.findUnique.mockResolvedValue(null);
  mSession.findUnique.mockResolvedValue(null);
});

describe("GET /api/auth/check records failed presentations", () => {
  it("a wrong panel_session cookie answers 401, records one failure and clears the cookie", async () => {
    const res = await check({ Cookie: "panel_session=wrong" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([CLEAR]);
  });

  it("the correct panel_session cookie answers 200, records nothing and keeps the cookie", async () => {
    const res = await check({ Cookie: `panel_session=${session}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("the raw PANEL_TOKEN as cookie answers 401, records one failure and clears the cookie", async () => {
    const res = await check({ Cookie: `panel_session=${PANEL}` });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([CLEAR]);
  });

  it("a live panel session as Bearer answers 401 and records one failure", async () => {
    const res = await check({ Authorization: `Bearer ${session}` });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([]);
  });

  it("a wrong Bearer answers 401, records one failure and sets no cookie", async () => {
    const res = await check({ Authorization: "Bearer wrong" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([]);
  });

  it("the correct Bearer answers 200 and records nothing", async () => {
    const res = await check({ Authorization: `Bearer ${PANEL}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
  });

  it("a wrong Bearer next to the correct cookie answers 200 and still records one failure", async () => {
    const res = await check({ Authorization: "Bearer wrong", Cookie: `panel_session=${session}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([]);
  });

  it("a wrong Bearer and a wrong cookie record one failure each", async () => {
    const res = await check({ Authorization: "Bearer wrong", Cookie: "panel_session=wrong" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(2);
    expect(setCookies(res)).toEqual([CLEAR]);
  });

  it("a request without credentials answers 401 and records nothing", async () => {
    const res = await check({});
    expect(res.status).toBe(401);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("a blocked key answers 429 with Retry-After before comparing, also for the correct Bearer", async () => {
    block();
    const res = await check({ Authorization: `Bearer ${PANEL}` });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: "rate_limited" });
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(failures()).toBe(LOGIN_RATE_MAX);
    expect(setCookies(res)).toEqual([]);
  });

  it("a blocked key answers 429 and clears a carried user_session", async () => {
    block();
    const res = await check({ Cookie: "user_session=live" });
    expect(res.status).toBe(429);
    expect(setCookies(res)).toEqual([CLEAR_USER]);
  });

  it("a user_session is not evaluated on /check: 401, nothing recorded, nothing cleared", async () => {
    const res = await check({ Cookie: "user_session=gone" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
    expect(mSession.findUnique).not.toHaveBeenCalled();
  });

  it("a blocked key answers 429 for the correct cookie and clears it", async () => {
    block();
    const res = await check({ Cookie: `panel_session=${session}` });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).not.toBeNull();
    expect(setCookies(res)).toEqual([CLEAR]);
    expect(failures()).toBe(LOGIN_RATE_MAX);
  });
});

describe("requireAuth records failed presentations (GET /api/servers)", () => {
  it("a wrong Bearer answers 401 and records one failure", async () => {
    const res = await servers({ Authorization: "Bearer wrong" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([]);
  });

  it("the correct Bearer passes and records nothing", async () => {
    const res = await servers({ Authorization: `Bearer ${PANEL}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
  });

  it("a wrong panel_session cookie answers 401, records one failure and clears the cookie", async () => {
    const res = await servers({ Cookie: "panel_session=wrong" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([CLEAR]);
  });

  it("the correct panel_session cookie passes, records nothing and keeps the cookie", async () => {
    const res = await servers({ Cookie: `panel_session=${session}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("the raw PANEL_TOKEN as cookie answers 401, records one failure and clears the cookie", async () => {
    const res = await servers({ Cookie: `panel_session=${PANEL}` });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([CLEAR]);
  });

  it("a live panel session as Bearer answers 401 and records one failure, the session stays valid as cookie", async () => {
    const bearer = await servers({ Authorization: `Bearer ${session}` });
    expect(bearer.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(bearer)).toEqual([]);
    const cookie = await servers({ Cookie: `panel_session=${session}` });
    expect(cookie.status).toBe(200);
  });

  it("a wrong Bearer next to the correct cookie passes and still records one failure", async () => {
    const res = await servers({ Authorization: "Bearer wrong", Cookie: `panel_session=${session}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(1);
  });

  it("an unknown dp_ key answers 401 and records one failure", async () => {
    const res = await servers({ Authorization: "Bearer dp_unknown" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
  });

  it("a revoked dp_ key answers 401 and records one failure", async () => {
    mApiKey.findUnique.mockResolvedValue({ id: "k1", name: "ci", userId: null, revokedAt: new Date() });
    const res = await servers({ Authorization: "Bearer dp_revoked" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
  });

  it("a valid dp_ key passes and records nothing", async () => {
    mApiKey.findUnique.mockResolvedValue({ id: "k1", name: "ci", userId: null, revokedAt: null });
    const res = await servers({ Authorization: "Bearer dp_valid" });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
  });

  it("a user_session without a valid session answers 401, records one failure and clears the cookie", async () => {
    const res = await servers({ Cookie: "user_session=gone" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([CLEAR_USER]);
  });

  it("in production the user_session clearing cookie carries Secure, like the issued cookie", async () => {
    config.NODE_ENV = "production" as typeof config.NODE_ENV;
    const res = await servers({ Cookie: "__Host-user_session=gone" });
    expect(res.status).toBe(401);
    expect(setCookies(res)).toEqual([CLEAR_HOST_USER]);
  });

  it("a user_session lookup that throws records nothing and clears nothing", async () => {
    mSession.findUnique.mockRejectedValue(new Error("db down"));
    const res = await servers({ Cookie: "user_session=live" });
    expect(res.status).toBe(500);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("an expired user_session answers 401 and records one failure", async () => {
    mSession.findUnique.mockResolvedValue({ userId: "u1", expiresAt: new Date(Date.now() - 1000) });
    const res = await servers({ Cookie: "user_session=expired" });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([CLEAR_USER]);
  });

  it("a valid user_session passes and records nothing", async () => {
    mSession.findUnique.mockResolvedValue({ userId: "u1", expiresAt: new Date(Date.now() + 60_000) });
    const res = await servers({ Cookie: "user_session=live" });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("a wrong panel_session next to a valid user_session passes, records one failure and clears the panel cookie", async () => {
    mSession.findUnique.mockResolvedValue({ userId: "u1", expiresAt: new Date(Date.now() + 60_000) });
    const res = await servers({ Cookie: "panel_session=wrong; user_session=live" });
    expect(res.status).toBe(200);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([CLEAR]);
  });

  it("a request without credentials answers 401 and records nothing", async () => {
    const res = await servers({});
    expect(res.status).toBe(401);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("a successful presentation does not clear earlier failures", async () => {
    recordLoginFailure(UNKNOWN_CLIENT_KEY);
    recordLoginFailure(UNKNOWN_CLIENT_KEY);
    const res = await servers({ Authorization: `Bearer ${PANEL}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(2);
  });

  it("the tenth failure still answers 401, the next request 429", async () => {
    for (let i = 0; i < LOGIN_RATE_MAX; i++) {
      expect((await servers({ Authorization: "Bearer wrong" })).status).toBe(401);
    }
    const res = await servers({ Authorization: `Bearer ${PANEL}` });
    expect(res.status).toBe(429);
  });
});

describe("requireAuth on a blocked key answers 429 before any comparison", () => {
  beforeEach(() => block());

  it("the correct Bearer", async () => {
    const res = await servers({ Authorization: `Bearer ${PANEL}` });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: "rate_limited" });
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("the correct panel_session cookie, which is cleared", async () => {
    const res = await servers({ Cookie: `panel_session=${session}` });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).not.toBeNull();
    expect(setCookies(res)).toEqual([CLEAR]);
  });

  it("a valid dp_ key, without looking it up", async () => {
    mApiKey.findUnique.mockResolvedValue({ id: "k1", name: "ci", userId: null, revokedAt: null });
    const res = await servers({ Authorization: "Bearer dp_valid" });
    expect(res.status).toBe(429);
    expect(mApiKey.findUnique).not.toHaveBeenCalled();
  });

  it("a valid user_session, without looking it up, which is cleared", async () => {
    mSession.findUnique.mockResolvedValue({ userId: "u1", expiresAt: new Date(Date.now() + 60_000) });
    const res = await servers({ Cookie: "user_session=live" });
    expect(res.status).toBe(429);
    expect(mSession.findUnique).not.toHaveBeenCalled();
    expect(setCookies(res)).toEqual([CLEAR_USER]);
  });

  it("both carried cookies are cleared", async () => {
    const res = await servers({ Cookie: `panel_session=${session}; user_session=live` });
    expect(res.status).toBe(429);
    expect(setCookies(res)).toEqual([CLEAR, CLEAR_USER]);
  });

  it("does not record the blocked requests", async () => {
    await servers({ Authorization: "Bearer wrong" });
    await servers({ Cookie: "panel_session=wrong" });
    expect(failures()).toBe(LOGIN_RATE_MAX);
  });
});

describe("stale panel_session cookie (a session the server no longer holds)", () => {
  it("one dashboard load (two parallel requests) costs 2 failures, clears the cookie, and the next login succeeds", async () => {
    const cookie = { Cookie: `panel_session=${STALE_SESSION}` };
    const [a, b] = await Promise.all([
      app.request("/api/servers", { headers: cookie }),
      app.request("/api/deploys", { headers: cookie }),
    ]);
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(setCookies(a)).toEqual([CLEAR]);
    expect(setCookies(b)).toEqual([CLEAR]);
    expect(failures()).toBe(2);

    const login = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: PANEL }),
    });
    expect(login.status).toBe(200);
    expect(failures()).toBe(2);
  });
});

describe("stale user_session (revoked or expired GitHub session)", () => {
  // Minimal cookie jar: a Set-Cookie with Max-Age=0 drops the cookie.
  const applySetCookies = (jar: Map<string, string>, res: Response) => {
    for (const sc of setCookies(res)) {
      const [pair, ...attrs] = sc.split(";").map((p) => p.trim());
      const name = pair.slice(0, pair.indexOf("="));
      if (attrs.some((a) => a.toLowerCase() === "max-age=0")) jar.delete(name);
      else jar.set(name, pair.slice(name.length + 1));
    }
  };
  const header = (jar: Map<string, string>) =>
    [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

  it("the first dashboard load costs 2 failures and clears the cookie, the second sends none and costs nothing", async () => {
    const jar = new Map([["user_session", "revoked"]]);
    const load = () => {
      const h: Record<string, string> = jar.size ? { Cookie: header(jar) } : {};
      return Promise.all([
        app.request("/api/servers", { headers: h }),
        app.request("/api/deploys", { headers: h }),
      ]);
    };

    const first = await load();
    expect(first.map((r) => r.status)).toEqual([401, 401]);
    first.forEach((r) => expect(setCookies(r)).toEqual([CLEAR_USER]));
    expect(failures()).toBe(2);
    first.forEach((r) => applySetCookies(jar, r));
    expect(jar.has("user_session")).toBe(false);

    const second = await load();
    expect(second.map((r) => r.status)).toEqual([401, 401]);
    second.forEach((r) => expect(setCookies(r)).toEqual([]));
    expect(failures()).toBe(2);
  });
});

describe("client key: failures are counted per client, not globally", () => {
  // The node adapter's socket, as login-rate-limit.test.ts fakes it.
  const nodeEnv = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
  const A = "203.0.113.10";
  const B = "198.51.100.20";

  it("requireAuth: 10 failures from A block A only, B with a valid credential passes", async () => {
    for (let i = 0; i < LOGIN_RATE_MAX; i++) {
      const res = await app.request("/api/servers", { headers: { Authorization: "Bearer wrong" } }, nodeEnv(A));
      expect(res.status).toBe(401);
    }
    expect(_loginFailureCount(A)).toBe(LOGIN_RATE_MAX);
    expect(failures()).toBe(0);
    const b = await app.request("/api/servers", { headers: { Authorization: `Bearer ${PANEL}` } }, nodeEnv(B));
    expect(b.status).toBe(200);
    const a = await app.request("/api/servers", { headers: { Authorization: `Bearer ${PANEL}` } }, nodeEnv(A));
    expect(a.status).toBe(429);
  });

  it("/check: 10 failures from A block A only, B with a valid credential passes", async () => {
    for (let i = 0; i < LOGIN_RATE_MAX; i++) {
      const res = await app.request("/api/auth/check", { headers: { Cookie: "panel_session=wrong" } }, nodeEnv(A));
      expect(res.status).toBe(401);
    }
    expect(_loginFailureCount(A)).toBe(LOGIN_RATE_MAX);
    expect(failures()).toBe(0);
    const b = await app.request("/api/auth/check", { headers: { Cookie: `panel_session=${session}` } }, nodeEnv(B));
    expect(b.status).toBe(200);
    const a = await app.request("/api/auth/check", { headers: { Cookie: `panel_session=${session}` } }, nodeEnv(A));
    expect(a.status).toBe(429);
  });
});

describe("/check 429 in production", () => {
  it("clears a carried user_session with Secure, like the issued cookie", async () => {
    config.NODE_ENV = "production" as typeof config.NODE_ENV;
    block();
    const res = await check({ Cookie: "__Host-user_session=live" });
    expect(res.status).toBe(429);
    expect(setCookies(res)).toEqual([CLEAR_HOST_USER]);
  });
});

describe("session cookie names in production", () => {
  beforeEach(() => {
    config.NODE_ENV = "production" as typeof config.NODE_ENV;
    // Exactly one GitHub session exists: the one with the token "live".
    mSession.findUnique.mockImplementation(async ({ where }: { where: { tokenHash: string } }) =>
      where.tokenHash === hashSessionToken("live")
        ? { userId: "u1", expiresAt: new Date(Date.now() + 60_000) }
        : null,
    );
  });

  const SERVERS = "/api/servers";
  const CHECK = "/api/auth/check";
  // `LIVE` stands for the live admin session, STALE_SESSION is one the server
  // does not hold.
  it.each<[string, string, string, number, number, string[]]>([
    ["plain admin name alone", SERVERS, "panel_session=LIVE", 401, 0, []],
    ["plain user name alone", SERVERS, "user_session=live", 401, 0, []],
    ["plain admin name alone", CHECK, "panel_session=LIVE", 401, 0, []],
    ["prefixed admin name", SERVERS, "__Host-panel_session=LIVE", 200, 0, []],
    ["prefixed user name", SERVERS, "__Host-user_session=live", 200, 0, []],
    ["prefixed admin name", CHECK, "__Host-panel_session=LIVE", 200, 0, []],
    ["prefixed admin name, stale", SERVERS, `__Host-panel_session=${STALE_SESSION}`, 401, 1, [CLEAR_HOST]],
    ["prefixed admin name, stale", CHECK, `__Host-panel_session=${STALE_SESSION}`, 401, 1, [CLEAR_HOST]],
    ["prefixed user name, no session", SERVERS, "__Host-user_session=gone", 401, 1, [CLEAR_HOST_USER]],
    [
      "both admin names, the prefixed one stale",
      SERVERS,
      `panel_session=LIVE; __Host-panel_session=${STALE_SESSION}`,
      401,
      1,
      [CLEAR_HOST],
    ],
    [
      "both admin names, the prefixed one live",
      SERVERS,
      `panel_session=${STALE_SESSION}; __Host-panel_session=LIVE`,
      200,
      0,
      [],
    ],
    [
      "both user names, the prefixed one without a session",
      SERVERS,
      "user_session=live; __Host-user_session=gone",
      401,
      1,
      [CLEAR_HOST_USER],
    ],
    ["both user names, the prefixed one live", SERVERS, "user_session=gone; __Host-user_session=live", 200, 0, []],
    // Names that only resemble the session cookie name.
    ["a no-break space before the admin name", SERVERS, "\u00a0__Host-panel_session=LIVE", 401, 0, []],
    ["a no-break space before the admin name", CHECK, "\u00a0__Host-panel_session=LIVE", 401, 0, []],
    ["a no-break space before the user name", SERVERS, "theme=dark; \u00a0__Host-user_session=live", 401, 0, []],
    ["a vertical tab before the admin name", SERVERS, "\u000b__Host-panel_session=LIVE", 401, 0, []],
    ["a vertical tab before the user name", SERVERS, "theme=dark; \u000b__Host-user_session=live", 401, 0, []],
    [
      "a no-break space name ahead of the admin cookie",
      SERVERS,
      `\u00a0__Host-panel_session=${STALE_SESSION}; __Host-panel_session=LIVE`,
      200,
      0,
      [],
    ],
    [
      "a no-break space name ahead of the admin cookie",
      CHECK,
      `\u00a0__Host-panel_session=${STALE_SESSION}; __Host-panel_session=LIVE`,
      200,
      0,
      [],
    ],
    [
      "a no-break space name ahead of the user cookie",
      SERVERS,
      "theme=dark; \u00a0__Host-user_session=gone; __Host-user_session=live",
      200,
      0,
      [],
    ],
    ["a longer name ending in the admin name", SERVERS, "x__Host-panel_session=LIVE", 401, 0, []],
    ["the admin name inside another cookie's value", SERVERS, "theme=__Host-panel_session=LIVE", 401, 0, []],
    ["a lower-case admin prefix", SERVERS, "__host-panel_session=LIVE", 401, 0, []],
    ["a lower-case user prefix", SERVERS, "__host-user_session=live", 401, 0, []],
    ["the admin name behind a comma", SERVERS, "theme=1, __Host-panel_session=LIVE", 401, 0, []],
    ["the user name behind a comma", SERVERS, "theme=1, __Host-user_session=live", 401, 0, []],
    // What still counts as the cookie.
    ["a tab before the admin name", SERVERS, "theme=dark;\t__Host-panel_session=LIVE", 200, 0, []],
    ["a space after the user value", SERVERS, "__Host-user_session=live ; theme=dark", 200, 0, []],
    ["a tab after the user value", SERVERS, "__Host-user_session=live\t; theme=dark", 200, 0, []],
    ["two spaces before the admin name", SERVERS, "theme=dark;  __Host-panel_session=LIVE", 200, 0, []],
    ["two spaces after the user value", SERVERS, "__Host-user_session=live  ; theme=dark", 200, 0, []],
    // Any other character is part of the value.
    ["a no-break space after the user value", SERVERS, "__Host-user_session=live\u00a0; theme=dark", 401, 1, [CLEAR_HOST_USER]],
    ["an empty user cookie ahead of the real one", SERVERS, "__Host-user_session=; __Host-user_session=live", 200, 0, []],
    [
      "two admin cookies of the same name, the first one stale",
      SERVERS,
      `__Host-panel_session=${STALE_SESSION}; __Host-panel_session=LIVE`,
      401,
      1,
      [CLEAR_HOST],
    ],
    [
      "two user cookies of the same name, the first one without a session",
      SERVERS,
      "__Host-user_session=gone; __Host-user_session=live",
      401,
      1,
      [CLEAR_HOST_USER],
    ],
  ])("%s on %s", async (_name, route, cookie, status, recorded, cleared) => {
    const res = await app.request(route, { headers: { Cookie: cookie.replace("LIVE", session) } });
    expect(res.status).toBe(status);
    expect(failures()).toBe(recorded);
    expect(setCookies(res)).toEqual(cleared);
  });

  // The bound is far above what a linear reader needs, also on a slow machine,
  // and far below what one whose time grows with the square of the length does.
  it("answers a very long Cookie header within the time bound", async () => {
    const header = `theme=a${" ".repeat(100_000)}b`;
    const before = performance.now();
    const res = await app.request(SERVERS, { headers: { Cookie: header } });
    const elapsed = performance.now() - before;
    expect(res.status).toBe(401);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
    expect(elapsed).toBeLessThan(2000);
  }, 120_000);

  it.each<[string, string, string, string[]]>([
    ["plain names", SERVERS, "panel_session=x; user_session=live", []],
    ["plain names", CHECK, "panel_session=x; user_session=live", []],
    ["prefixed names", SERVERS, "__Host-panel_session=x; __Host-user_session=live", [CLEAR_HOST, CLEAR_HOST_USER]],
    ["prefixed names", CHECK, "__Host-panel_session=x; __Host-user_session=live", [CLEAR_HOST, CLEAR_HOST_USER]],
    ["look-alike names", SERVERS, "\u00a0__Host-panel_session=x; \u00a0__Host-user_session=live", []],
    ["look-alike names", CHECK, "\u00a0__Host-panel_session=x; \u00a0__Host-user_session=live", []],
  ])("the 429 of a blocked client with %s on %s clears only prefixed cookies", async (_name, route, cookie, cleared) => {
    block();
    const res = await app.request(route, { headers: { Cookie: cookie } });
    expect(res.status).toBe(429);
    expect(setCookies(res)).toEqual(cleared);
  });
});

describe("malformed user_session value (bad percent-encoding) never answers 500", () => {
  const BAD = "user_session=%";

  it("requireAuth: a valid Bearer next to it passes, records and clears nothing", async () => {
    const res = await servers({ Authorization: `Bearer ${PANEL}`, Cookie: BAD });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("requireAuth: a valid panel_session next to it passes, records and clears nothing", async () => {
    const res = await servers({ Cookie: `panel_session=${session}; ${BAD}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("requireAuth: alone it answers 401, records one failure, clears it and is not looked up", async () => {
    const res = await servers({ Cookie: BAD });
    expect(res.status).toBe(401);
    expect(failures()).toBe(1);
    expect(setCookies(res)).toEqual([CLEAR_USER]);
    expect(mSession.findUnique).not.toHaveBeenCalled();
  });

  it("requireAuth: a blocked key answers 429 and clears it", async () => {
    block();
    const res = await servers({ Cookie: BAD });
    expect(res.status).toBe(429);
    expect(setCookies(res)).toEqual([CLEAR_USER]);
  });

  it("/check: a valid Bearer next to it answers 200", async () => {
    const res = await check({ Authorization: `Bearer ${PANEL}`, Cookie: BAD });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("/check: a valid panel_session next to it answers 200", async () => {
    const res = await check({ Cookie: `panel_session=${session}; ${BAD}` });
    expect(res.status).toBe(200);
    expect(failures()).toBe(0);
  });

  it("/check: alone it answers 401 without recording or clearing (not evaluated there)", async () => {
    const res = await check({ Cookie: BAD });
    expect(res.status).toBe(401);
    expect(failures()).toBe(0);
    expect(setCookies(res)).toEqual([]);
  });

  it("/check: a blocked key answers 429 and clears it", async () => {
    block();
    const res = await check({ Cookie: BAD });
    expect(res.status).toBe(429);
    expect(setCookies(res)).toEqual([CLEAR_USER]);
  });
});

describe("without PANEL_TOKEN (development fallback)", () => {
  it("requireAuth and /check do not consult the limiter", async () => {
    config.PANEL_TOKEN = "" as unknown as typeof config.PANEL_TOKEN;
    block();
    expect((await servers({ Authorization: "Bearer wrong" })).status).toBe(200);
    expect((await check({ Cookie: "panel_session=wrong" })).status).toBe(200);
    expect(failures()).toBe(LOGIN_RATE_MAX);
  });
});
