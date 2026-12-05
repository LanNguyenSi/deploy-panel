// Every read site that turns `Server.relayToken` into a bearer header goes
// through openRelayToken (lib/relay-token.ts), one sealed-fixture test per
// site: relayRequest (lib/relay.ts), the relay health probe (lib/ghcr.ts) and the
// self-update record read (services/relay-self-update.ts). streamDeploy
// (lib/stream-deploy.ts) and the routes in routes/servers.ts are covered by
// their own suites (stream-deploy-deploy-id, server-probe-status,
// update-relay-image-route, relay-self-update-record, relay-token-routes).
//
// Contract pinned here: a sealed value is sent OPENED, and a stored value in
// ciphertext shape that does not decrypt fails the call with the named error
// WITHOUT issuing the fetch (the stored value never goes out as a bearer).
//
// The section appended at the end is the class postcondition over these call
// sites: a request whose URL path is exactly the public `/health` carries no
// `Authorization` header at all (it answers without a credential, so the
// stored token never goes to a public endpoint), while every authenticated
// relay path still carries the opened bearer.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/lib/guarded-fetch.js", () => ({
  guardedFetch: vi.fn((url: string, init?: RequestInit) => globalThis.fetch(url, init)),
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

// The route cases of the class postcondition below need the router, whose
// guard reads this module; the lib cases above never touch it.
vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    PORT: 3001,
    TRUSTED_RELAY_SERVER_IDS: [],
  },
  allowedGitHubLogins: [],
}));

// Status writes and SSH are stubbed so those cases see only the relay fetches;
// both are covered by their own suites (server-status, the ssh suites).
vi.mock("../src/services/server-status.js", async () => {
  const actual = await vi.importActual<typeof import("../src/services/server-status.js")>(
    "../src/services/server-status.js",
  );
  return { ...actual, setServerStatus: vi.fn().mockResolvedValue(true) };
});

vi.mock("../src/services/ssh-executor.js", async () => {
  const actual = await vi.importActual<typeof import("../src/services/ssh-executor.js")>(
    "../src/services/ssh-executor.js",
  );
  return {
    ...actual,
    executeSshCommand: vi.fn(async (opts: { command: string }) =>
      // The image-update preflight grep answers "no `build:` directive" (exit
      // 1) and the docker step exits 0, so the route reaches its health poll.
      opts.command.includes("grep -qE")
        ? { exitCode: 1, finished: true }
        : { exitCode: 0, finished: true },
    ),
  };
});

import { prisma } from "../src/lib/prisma.js";
import { serversRouter } from "../src/routes/servers.js";
import { relayRequest } from "../src/lib/relay.js";
import {
  fetchRelayHealth,
  GHCR_MANIFEST_URL,
  GHCR_TOKEN_URL,
  relayHealthEndpoint,
} from "../src/lib/ghcr.js";
import { readRelaySelfUpdateOutcome } from "../src/services/relay-self-update.js";
import { openRelayToken, RelayTokenDecryptError, sealRelayToken } from "../src/lib/relay-token.js";

const PLAIN = "bearer-under-key";
const SEALED = sealRelayToken(PLAIN);
/** Ciphertext shape, never decryptable: a fake `v1:` plaintext. */
const FAKE = "v1:AAA:BBB:CCC";
const LATEST_SHA = "6b2c7bb27d0db0f37b7abb9e3e8286cf44baa4a6";

/**
 * The `Authorization` value of a fetch init, read through `new Headers(...)`
 * the way fetch and guardedFetch normalize it, so a Headers instance, an
 * array of name/value pairs and a plain object all answer the same way.
 */
function bearerOf(init: RequestInit | undefined): string | undefined {
  return new Headers(init?.headers).get("authorization") ?? undefined;
}

/** Header names of a request (or of a `{ headers }` value), lowercased. */
function headerNamesOf(request: unknown): string[] {
  const headers = (request as { headers?: HeadersInit } | undefined)?.headers;
  return [...new Headers(headers).keys()];
}

/**
 * A request to the public `/health` carries no credential: no `Authorization`
 * under any name or in any shape, and no header value holding the stored
 * token (opened, as stored, or the unopenable ciphertext).
 */
function expectNoCredential(init: RequestInit | undefined): void {
  const h = new Headers(init?.headers);
  expect(h.has("authorization")).toBe(false);
  for (const value of h.values()) {
    expect(value).not.toContain(PLAIN);
    expect(value).not.toContain(SEALED);
    expect(value).not.toContain(FAKE);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("relayRequest (lib/relay.ts)", () => {
  it("sends the OPENED token when the stored value is ciphertext", async () => {
    vi.mocked(prisma.server.findUnique).mockResolvedValue({
      id: "srv",
      relayUrl: "http://relay.example",
      relayToken: SEALED,
    } as never);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));

    await relayRequest({ serverId: "srv", path: "/api/x" });

    expect(bearerOf(fetchSpy.mock.calls[0][1] as RequestInit)).toBe(`Bearer ${PLAIN}`);
    fetchSpy.mockRestore();
  });

  it("a stored value that does not open fails the call and never issues the fetch", async () => {
    vi.mocked(prisma.server.findUnique).mockResolvedValue({
      id: "srv",
      relayUrl: "http://relay.example",
      relayToken: FAKE,
    } as never);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));

    await expect(relayRequest({ serverId: "srv", path: "/api/x" })).rejects.toBeInstanceOf(
      RelayTokenDecryptError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("fetchRelayHealth (lib/ghcr.ts)", () => {
  const server = {
    id: "srv",
    userId: "user-a",
    relayUrl: "http://relay.example",
    relayToken: SEALED,
  };

  it("probes /api/health with the OPENED token", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ status: "ok", revision: "abc1234" }));

    const probe = await fetchRelayHealth(server);

    expect(probe.online).toBe(true);
    expect(String(fetchSpy.mock.calls[0][0])).toBe("http://relay.example/api/health");
    expect(bearerOf(fetchSpy.mock.calls[0][1])).toBe(`Bearer ${PLAIN}`);
    fetchSpy.mockRestore();
  });

  it("a stored value that does not open reports a failed probe and never issues the fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));

    const probe = await fetchRelayHealth({ ...server, relayToken: FAKE });

    expect(probe.online).toBe(false);
    expect(probe.failureStatus).toBe("unknown");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("readRelaySelfUpdateOutcome (services/relay-self-update.ts)", () => {
  const baseOpts = {
    previousRevision: null,
    targetRevision: null,
    mode: "window" as const,
    notBefore: Date.now(),
  };

  it("reads the record with the OPENED token", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ state: null }), { status: 200 }));

    await readRelaySelfUpdateOutcome({
      ...baseOpts,
      server: { id: "srv", userId: "user-a", relayUrl: "http://relay.example", relayToken: SEALED },
    });

    expect(bearerOf(fetchSpy.mock.calls[0][1])).toBe(`Bearer ${PLAIN}`);
    fetchSpy.mockRestore();
  });

  it("a stored value that does not open maps to none and never issues the fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));

    const outcome = await readRelaySelfUpdateOutcome({
      ...baseOpts,
      server: { id: "srv", userId: "user-a", relayUrl: "http://relay.example", relayToken: FAKE },
    });

    expect(outcome).toEqual({ kind: "none" });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// Sanity for the fixtures themselves: the sealed value opens (so the "opened"
// assertions above are not passing on an accident), and null stays null.
describe("fixtures", () => {
  it("the sealed fixture opens and the fake does not", () => {
    expect(openRelayToken(SEALED)).toBe(PLAIN);
    expect(() => openRelayToken(FAKE)).toThrow(RelayTokenDecryptError);
  });
});

// ---------------------------------------------------------------------------
// The class postcondition over the relay call sites: no request to a relay's
// public `/health` carries the relay token, and every authenticated relay path
// still carries the opened bearer.
//
// Three sites can reach the public `/health`: `relayHealthEndpoint` when no
// token is stored (the one endpoint decision), the `POST /:id/test` probe with
// no stored token, and the `POST /:id/update-relay-image` post-update liveness
// poll, which does have a stored token and must still send no bearer. Nothing
// about the stored value decides this: the poll is unauthenticated for every
// stored shape (absent, empty, legacy plaintext, sealed, unopenable), which is
// the precedence each case below names.
//
// The authenticated paths keep their opened bearer: `/api/health` through
// `relayHealthEndpoint` with a stored token (proved for the route here and for
// the probe above), `/api/system` (here), the `/api/self-update` record read
// (above) and `relayRequest` (above); the `POST /api/self-update` trigger
// (servers.ts) is pinned in tests/relay-self-update.test.ts.
// ---------------------------------------------------------------------------

type ActorVars = { Variables: { userId?: string; isAdmin?: boolean; authType?: string } };

const mServerFind = prisma.server.findUnique as ReturnType<typeof vi.fn>;

function adminApp() {
  const app = new Hono<ActorVars>();
  app.use("/*", async (c, next) => {
    c.set("isAdmin", true);
    await next();
  });
  app.route("/servers", serversRouter as unknown as Hono<ActorVars>);
  return app;
}

function serverRow(over: Record<string, unknown> = {}) {
  return {
    id: "srv",
    userId: null,
    name: "a",
    host: "203.0.113.10",
    status: "online",
    relayUrl: "http://relay.example",
    relayToken: SEALED,
    sshKeyPath: null,
    hostKeySha256: null,
    relayMode: null,
    relayDir: null,
    relayComposeFile: null,
    lastSeenAt: null,
    ...over,
  } as never;
}

/**
 * Mock fetch: GHCR lookups answer from a canned manifest, every other URL is
 * recorded with its init and answered 200 `{ status: "ok" }`.
 */
function recordedFetch() {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === GHCR_TOKEN_URL) return Response.json({ token: "anon" });
      if (url === GHCR_MANIFEST_URL) {
        return Response.json({
          annotations: { "org.opencontainers.image.revision": LATEST_SHA },
        });
      }
      calls.push({ url, init });
      return Response.json({ status: "ok", uptime: 1 });
    }),
  );
  return calls;
}

/** The recorded URLs whose path is exactly the public `/health`. */
function publicHealthOf(calls: Array<{ url: string }>): string[] {
  return calls.filter((c) => new URL(c.url).pathname === "/health").map((c) => c.url);
}

async function postTest() {
  const res = await adminApp().request("/servers/srv/test", { method: "POST" });
  await res.text();
}

async function getSystem() {
  const res = await adminApp().request("/servers/srv/system");
  await res.text();
}

async function postUpdateImage() {
  const res = await adminApp().request("/servers/srv/update-relay-image", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sshUser: "root", sshPort: 22, sshPassword: "hunter2" }),
  });
  // Drains the SSE stream so the route runs to its end.
  await res.text();
}

describe("class: no credential on the public /health", () => {
  it("relayHealthEndpoint without a stored token returns no header for /health (absent and empty both win the public path)", () => {
    for (const relayToken of [null, ""]) {
      const endpoint = relayHealthEndpoint({ relayUrl: "http://relay.example", relayToken });
      expect(endpoint.path).toBe("/health");
      expect(headerNamesOf(endpoint)).toEqual([]);
    }
  });

  it("POST /:id/test with no stored token asks /health with no Authorization header", async () => {
    mServerFind.mockResolvedValue(serverRow({ relayToken: null }));
    const calls = recordedFetch();

    await postTest();

    expect(calls.map((c) => c.url)).toEqual(["http://relay.example/health"]);
    expect(publicHealthOf(calls)).toEqual(["http://relay.example/health"]);
    for (const call of calls) {
      expect(headerNamesOf(call)).not.toContain("authorization");
      expectNoCredential(call.init);
    }
  });

  it("POST /:id/update-relay-image polls /health with no Authorization for every stored token shape (absent, empty, legacy plaintext, sealed, unopenable)", async () => {
    for (const relayToken of [null, "", "plain-legacy", SEALED, FAKE]) {
      mServerFind.mockResolvedValue(serverRow({ relayToken }));
      const calls = recordedFetch();

      await postUpdateImage();

      expect(publicHealthOf(calls)).toEqual(["http://relay.example/health"]);
      for (const call of calls.filter((c) => new URL(c.url).pathname === "/health")) {
        // The poll sends no headers at all, in any shape or spelling.
        expect([...new Headers(call.init?.headers).keys()]).toEqual([]);
        expect(headerNamesOf(call)).not.toContain("authorization");
        expectNoCredential(call.init);
      }
      vi.unstubAllGlobals();
    }
  });
});

describe("class: authenticated relay paths keep the opened bearer", () => {
  it("POST /:id/test with a sealed stored token asks /api/health with the opened bearer, and never the public path", async () => {
    mServerFind.mockResolvedValue(serverRow());
    const calls = recordedFetch();

    await postTest();

    expect(calls.map((c) => c.url)).toEqual(["http://relay.example/api/health"]);
    expect(publicHealthOf(calls)).toEqual([]);
    expect(bearerOf(calls[0]!.init)).toBe(`Bearer ${PLAIN}`);
  });

  it("GET /:id/system sends the opened bearer to /api/system", async () => {
    mServerFind.mockResolvedValue(serverRow());
    const calls = recordedFetch();

    await getSystem();

    expect(calls.map((c) => c.url)).toEqual(["http://relay.example/api/system"]);
    expect(bearerOf(calls[0]!.init)).toBe(`Bearer ${PLAIN}`);
  });
});
