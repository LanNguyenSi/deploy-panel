/**
 * Requests that change state under /api (middleware/request-origin.ts), through
 * the real createApp: with a session cookie only from the panel's own origin,
 * and a body only as JSON.
 */
import http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    apiKey: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), delete: vi.fn(), update: vi.fn() },
    server: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), delete: vi.fn() },
    session: { findUnique: vi.fn(), deleteMany: vi.fn() },
    user: { findUnique: vi.fn() },
    scheduledDeploy: { findUnique: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

vi.mock("../src/lib/audit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/audit.js")>();
  return { ...actual, audit: vi.fn() };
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
  },
  allowedGitHubLogins: [],
}));

import { config } from "../src/config/index.js";
import { prisma } from "../src/lib/prisma.js";
import { createApp, MAX_API_REQUEST_BODY_BYTES } from "../src/app.js";
import { _resetLoginRateLimit } from "../src/lib/login-rate-limit.js";
import { _resetPanelSessions, createPanelSession } from "../src/lib/panel-session.js";
import { startNodeServer, type RunningServer } from "./helpers/node-server.js";

const PANEL = "panel-token-must-be-16chars";
const OWN = "https://panel.example.com";
const SIBLING = "https://blog.example.com";

// A padded and slashed entry, a second one, and a blank one.
const app = createApp(` ${OWN}/ ,http://localhost:3000,`);

type Headers = Record<string, string>;
type Mock = ReturnType<typeof vi.fn>;

const panelCookie = (): Headers => ({ Cookie: `panel_session=${createPanelSession()}` });
const userCookie = (): Headers => ({ Cookie: "user_session=raw-user-session-token" });

/** A request with a text/plain body, as a form or a `no-cors` fetch sends one. */
const sendText = (method: string, path: string, headers: Headers) =>
  app.request(path, {
    method,
    headers: { "Content-Type": "text/plain", "Content-Length": "2", ...headers },
    body: "{}",
  });
const sendJson = (method: string, path: string, headers: Headers, body: unknown = {}) =>
  app.request(path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const answer = async (res: Response) => ({
  status: res.status,
  error: ((await res.json()) as { error?: string }).error,
});

const REFUSED = { status: 403, error: "origin_not_allowed" };
// Past the origin check, a text/plain body stops at the content type.
const PAST_ORIGIN = { status: 415, error: "unsupported_media_type" };

beforeEach(() => {
  vi.clearAllMocks();
  _resetLoginRateLimit();
  _resetPanelSessions();
  (prisma.apiKey.findMany as Mock).mockResolvedValue([]);
  (prisma.apiKey.findUnique as Mock).mockResolvedValue({ id: "k", name: "ci", userId: null, revokedAt: null });
  (prisma.apiKey.update as Mock).mockResolvedValue({});
  (prisma.apiKey.create as Mock).mockResolvedValue({ id: "new", name: "ci", createdAt: new Date() });
  (prisma.apiKey.delete as Mock).mockResolvedValue({ id: "key-1", name: "old", keyPrefix: "dp_abcdefgh" });
  (prisma.server.findUnique as Mock).mockResolvedValue(null);
  (prisma.server.findFirst as Mock).mockResolvedValue(null);
  (prisma.session.findUnique as Mock).mockResolvedValue({ userId: "user-1", expiresAt: new Date(Date.now() + 60_000) });
  (prisma.session.deleteMany as Mock).mockResolvedValue({ count: 1 });
  (prisma.scheduledDeploy.findUnique as Mock).mockResolvedValue({ status: "pending", server: { userId: null } });
  (prisma.scheduledDeploy.update as Mock).mockResolvedValue({ appName: "web" });
});

describe.each([
  // path, what the route answers to `{}` from an admin and from a user
  ["/api/api-keys", 400, 403],
  ["/api/v1/deploy", 400, 400],
  ["/api/v1/rollback", 400, 400],
  ["/api/scheduled", 400, 400],
  ["/api/servers/install-relay", 400, 400],
  ["/api/servers/s1/install-relay", 404, 404],
  ["/api/servers/s1/update-relay-image", 404, 404],
])("POST %s with a session cookie", (path, adminStatus, userStatus) => {
  describe.each([
    ["panel_session", panelCookie, adminStatus],
    ["user_session", userCookie, userStatus],
  ])("%s", (_cookie, cookie, routeStatus) => {
    it.each([
      ["a sibling subdomain", { Origin: SIBLING, "Sec-Fetch-Site": "same-site" }, REFUSED],
      ["neither header", {}, REFUSED],
      ["Origin: null", { Origin: "null" }, REFUSED],
      ["the panel's origin", { Origin: OWN }, PAST_ORIGIN],
      ["Sec-Fetch-Site: same-origin", { "Sec-Fetch-Site": "same-origin" }, PAST_ORIGIN],
    ])("from %s", async (_from, headers, expected) => {
      expect(await answer(await sendText("POST", path, { ...cookie(), ...headers }))).toEqual(expected);
    });

    it("as JSON from the panel's origin is answered by the route", async () => {
      const res = await sendJson("POST", path, { ...cookie(), Origin: OWN });
      expect(res.status).toBe(routeStatus);
    });
  });
});

describe("which origin headers pass with a session cookie", () => {
  it.each([
    ["the second entry", { Origin: "http://localhost:3000" }, PAST_ORIGIN],
    ["an entry followed by more", { Origin: "http://localhost:30001" }, REFUSED],
    ["the start of an entry", { Origin: "http://localhost:300" }, REFUSED],
    ["an entry as subdomain of another host", { Origin: `${OWN}.example.net` }, REFUSED],
    ["an entry with a trailing slash", { Origin: `${OWN}/` }, REFUSED],
    ["an entry under another scheme", { Origin: "http://panel.example.com" }, REFUSED],
    ["an empty Origin next to a blank entry", { Origin: "" }, REFUSED],
    [
      "an origin that only matches Host and X-Forwarded-Host",
      { Origin: SIBLING, Host: "blog.example.com", "X-Forwarded-Host": "blog.example.com" },
      REFUSED,
    ],
    ["Sec-Fetch-Site: same-site alone", { "Sec-Fetch-Site": "same-site" }, REFUSED],
    ["Sec-Fetch-Site: cross-site alone", { "Sec-Fetch-Site": "cross-site" }, REFUSED],
    ["Sec-Fetch-Site: none alone", { "Sec-Fetch-Site": "none" }, REFUSED],
    ["a listed Origin marked same-site", { Origin: OWN, "Sec-Fetch-Site": "same-site" }, PAST_ORIGIN],
    ["an unlisted Origin marked same-origin", { Origin: SIBLING, "Sec-Fetch-Site": "same-origin" }, PAST_ORIGIN],
  ])("%s", async (_name, headers, expected) => {
    expect(await answer(await sendText("POST", "/api/api-keys", { ...panelCookie(), ...headers }))).toEqual(expected);
  });
});

describe("what counts as carrying a session cookie, from another origin", () => {
  it.each([
    ["a stale panel_session", { Cookie: "panel_session=stale" }, REFUSED],
    ["an empty panel_session", { Cookie: "panel_session=" }, REFUSED],
    ["a malformed user_session", { Cookie: "user_session=%" }, REFUSED],
    ["a session cookie behind another cookie", { Cookie: "theme=dark; user_session=abc" }, REFUSED],
    ["a session cookie next to a Bearer token", { Cookie: "panel_session=x", Authorization: `Bearer ${PANEL}` }, REFUSED],
    ["only an unrelated cookie", { Cookie: "theme=dark" }, PAST_ORIGIN],
    ["no cookie", {}, PAST_ORIGIN],
  ])("%s", async (_name, headers, expected) => {
    expect(await answer(await sendText("POST", "/api/auth/login", { ...headers, Origin: SIBLING }))).toEqual(expected);
  });
});

describe("what counts as carrying a session cookie in production, from another origin", () => {
  beforeEach(() => {
    config.NODE_ENV = "production" as typeof config.NODE_ENV;
  });
  afterEach(() => {
    config.NODE_ENV = "test";
  });

  it.each([
    ["__Host-panel_session", { Cookie: "__Host-panel_session=x" }, REFUSED],
    ["__Host-user_session", { Cookie: "__Host-user_session=x" }, REFUSED],
    ["a plain panel_session", { Cookie: "panel_session=x" }, PAST_ORIGIN],
    ["a plain user_session", { Cookie: "user_session=x" }, PAST_ORIGIN],
    ["a no-break space before the admin name", { Cookie: "\u00a0__Host-panel_session=x" }, PAST_ORIGIN],
    ["a no-break space before the user name", { Cookie: "theme=dark; \u00a0__Host-user_session=x" }, PAST_ORIGIN],
  ])("%s", async (_name, headers, expected) => {
    expect(await answer(await sendText("POST", "/api/auth/login", { ...headers, Origin: SIBLING }))).toEqual(expected);
  });
});

describe("a Bearer token without a cookie is not checked for its origin", () => {
  it.each([
    ["panel token, no Origin", "/api/api-keys", PANEL, {}, 201],
    ["panel token, another Origin", "/api/api-keys", PANEL, { Origin: SIBLING }, 201],
    ["API key, no Origin", "/api/v1/deploy", "dp_key", {}, 400],
    ["API key, another Origin", "/api/v1/deploy", "dp_key", { Origin: SIBLING }, 400],
  ])("%s", async (_name, path, token, headers, status) => {
    const res = await sendJson("POST", path, { Authorization: `Bearer ${token}`, ...headers }, { name: "ci" });
    expect(res.status).toBe(status);
  });
});

describe("methods", () => {
  it.each([
    ["PUT", "/api/servers/s1/apps/web/env", 404],
    ["PATCH", "/api/servers/s1", 404],
    ["DELETE", "/api/api-keys/key-1", 200],
    ["DELETE", "/api/servers/s1", 404],
    ["DELETE", "/api/scheduled/sd-1", 200],
  ])("%s %s is checked", async (method, path, routeStatus) => {
    const cookie = panelCookie();
    expect(await answer(await sendJson(method, path, { ...cookie, Origin: SIBLING }))).toEqual(REFUSED);
    for (const write of [prisma.apiKey.delete, prisma.server.update, prisma.server.delete, prisma.scheduledDeploy.update]) {
      expect(write).not.toHaveBeenCalled();
    }
    expect((await sendJson(method, path, { ...cookie, Origin: OWN })).status).toBe(routeStatus);
  });

  it.each(["GET", "HEAD"])("%s is not checked", async (method) => {
    const res = await app.request("/api/api-keys", { method, headers: { ...panelCookie(), Origin: SIBLING } });
    expect(res.status).toBe(200);
  });
});

// The guard sits after CORS and before the body limit (app.ts).
describe("order among the other middleware", () => {
  it("a 415 to a listed origin carries the CORS header, so the panel can read it", async () => {
    const res = await sendText("POST", "/api/api-keys", { ...panelCookie(), Origin: OWN });
    expect(res.status).toBe(415);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(OWN);
  });

  it("an oversized body from another origin is refused for its origin, not its size", async () => {
    const headers = { ...panelCookie(), Origin: SIBLING, "Content-Length": String(MAX_API_REQUEST_BODY_BYTES + 1) };
    expect(await answer(await sendText("POST", "/api/api-keys", headers))).toEqual(REFUSED);
  });
});

describe("login and logout", () => {
  const stillLive = async (cookie: Headers) => (await app.request("/api/auth/check", { headers: cookie })).status;

  it.each([
    ["with a session cookie from another origin", panelCookie, SIBLING, 403],
    ["with a session cookie from the panel's origin", panelCookie, OWN, 200],
    ["without a cookie from another origin", (): Headers => ({}), SIBLING, 200],
  ])("login %s", async (_name, cookie, origin, status) => {
    const res = await sendJson("POST", "/api/auth/login", { ...cookie(), Origin: origin }, { token: PANEL });
    expect(res.status).toBe(status);
    expect(res.headers.getSetCookie()).toHaveLength(status === 200 ? 1 : 0);
  });

  it.each([
    ["from another origin leaves the session live", SIBLING, 403, 200],
    ["from the panel's origin ends the session", OWN, 200, 401],
  ])("logout %s", async (_name, origin, status, afterwards) => {
    const cookie = panelCookie();
    const res = await app.request("/api/auth/logout", { method: "POST", headers: { ...cookie, Origin: origin } });
    expect(res.status).toBe(status);
    expect(await stillLive(cookie)).toBe(afterwards);
  });
});

// The body is announced by the framing headers, which app.request() does not
// set, so these rows go over real HTTP through the Node adapter.
describe("content type of a body", () => {
  let server: RunningServer;
  beforeAll(async () => {
    server = await startNodeServer(app);
  });
  afterAll(async () => {
    await server.close();
  });

  /** Sends exactly the given headers and body chunks. */
  const send = (method: string, path: string, headers: Headers, body?: string) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(`${server.url}${path}`, { method, headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      });
      req.on("error", reject);
      // With no Content-Length set, the client sends a written body chunked.
      if (body !== undefined) req.write(body);
      req.end();
    });

  const BODY = JSON.stringify({ name: "ci" });
  const sized = { "Content-Length": String(BODY.length) };
  const chunked = { "Transfer-Encoding": "chunked" };
  const bearer = { Authorization: `Bearer ${PANEL}` };

  it.each([
    ["application/json", { "Content-Type": "application/json", ...sized }, 201],
    ["application/json with a charset", { "Content-Type": "application/json; charset=utf-8", ...sized }, 201],
    ["APPLICATION/JSON", { "Content-Type": "APPLICATION/JSON", ...sized }, 201],
    ["text/plain", { "Content-Type": "text/plain", ...sized }, 415],
    ["a form", { "Content-Type": "application/x-www-form-urlencoded", ...sized }, 415],
    ["multipart", { "Content-Type": "multipart/form-data; boundary=x", ...sized }, 415],
    ["a longer type name", { "Content-Type": "application/json-seq", ...sized }, 415],
    ["JSON only as a parameter", { "Content-Type": "text/plain; x=application/json", ...sized }, 415],
    ["no content type", { ...sized }, 415],
    ["chunked application/json", { "Content-Type": "application/json", ...chunked }, 201],
    ["chunked text/plain", { "Content-Type": "text/plain", ...chunked }, 415],
    ["chunked without a content type", { ...chunked }, 415],
  ])("a body sent as %s", async (_name, headers, status) => {
    expect(await send("POST", "/api/api-keys", { ...bearer, ...headers }, BODY)).toBe(status);
  });

  it.each([
    // The route's own answer to a missing name shows the request got there.
    ["a POST of length 0", "POST", "/api/api-keys", { ...bearer, "Content-Length": "0" }, 400],
    [
      "a POST of length 0 typed text/plain",
      "POST",
      "/api/api-keys",
      { ...bearer, "Content-Length": "0", "Content-Type": "text/plain" },
      400,
    ],
    ["a DELETE without framing headers", "DELETE", "/api/api-keys/key-1", bearer, 200],
    ["the panel's logout", "POST", "/api/auth/logout", { Cookie: "panel_session=x", Origin: OWN }, 200],
  ])("is not asked for without a body: %s", async (_name, method, path, headers, status) => {
    expect(await send(method, path, headers)).toBe(status);
  });

  it("is asked for on a DELETE with a body", async () => {
    const headers = { ...bearer, "Content-Type": "text/plain", ...sized };
    expect(await send("DELETE", "/api/api-keys/key-1", headers, BODY)).toBe(415);
    expect(prisma.apiKey.delete).not.toHaveBeenCalled();
  });
});
