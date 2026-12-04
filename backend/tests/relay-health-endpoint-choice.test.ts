// Which relay health endpoint the panel asks, and what it reads there.
//
// Precedence, one case per combination (the winning source is named in each
// expectation): a stored relay token means the probe is the authenticated
// `GET /api/health`, which is the ONLY source of the relay's build revision and
// version; without a token the probe is the public `GET /health`, a liveness
// answer only, so such a probe reports the relay online with revision null even
// when that body still lists a revision (an older relay). The panel never reads
// a revision or a version from the public endpoint.
//
// Every case asserts the exact relay URLs the panel requested (only relay URLs
// are recorded; the GHCR lookups of the revision comparison answer from the
// canned manifest below), so a probe that also asked `/health`, or asked only
// that, cannot pass.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// The guarded transport is covered in connect-guard.test.ts; forward it here.
vi.mock("../src/lib/guarded-fetch.js", () => ({
  guardedFetch: vi.fn((url: string, init?: RequestInit) => globalThis.fetch(url, init)),
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  },
}));

// setServerStatus is stubbed (its coordination logic is covered by
// server-status.test.ts); the probe classifiers stay real.
vi.mock("../src/services/server-status.js", async () => {
  const actual = await vi.importActual<typeof import("../src/services/server-status.js")>(
    "../src/services/server-status.js",
  );
  return { ...actual, setServerStatus: vi.fn().mockResolvedValue(true) };
});

import { prisma } from "../src/lib/prisma.js";
import { serversRouter } from "../src/routes/servers.js";
import { setServerStatus } from "../src/services/server-status.js";
import {
  fetchRelayHealth,
  GHCR_MANIFEST_URL,
  GHCR_TOKEN_URL,
  relayHealthEndpoint,
} from "../src/lib/ghcr.js";
import { sealRelayToken } from "../src/lib/relay-token.js";

const mServer = prisma.server as unknown as { findUnique: ReturnType<typeof vi.fn> };
const mSetStatus = vi.mocked(setServerStatus);

const RELAY = "https://relay.example.test";
const OLD_SHA = "89b3f8b920be3ae58617395fddb4d73fe5138f72";
const NEW_SHA = "6b2c7bb27d0db0f37b7abb9e3e8286cf44baa4a6";
const OTHER_SHA = "ffffffffffffffffffffffffffffffffffffffff";
/** Ciphertext shape that never decrypts: a stored value that does not open. */
const UNOPENABLE = "v1:AAA:BBB:CCC";

function row(over: Record<string, unknown> = {}) {
  return {
    id: "srv-1",
    userId: null,
    name: "prod-vps",
    host: "203.0.113.10",
    status: "unknown",
    relayUrl: RELAY,
    relayToken: "secret-relay-token",
    sshKeyPath: null,
    hostKeySha256: null,
    relayMode: null,
    relayDir: null,
    relayComposeFile: null,
    lastSeenAt: null,
    ...over,
  };
}

type Call = { url: string; bearer: string | null };

/**
 * Mock global fetch. Every relay URL is recorded in call order; GHCR answers
 * `:latest` with NEW_SHA so `relayOutdated` is deterministic.
 */
function serve(handler: (url: string, bearer: string | null) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const bearer = headers["Authorization"] ?? null;
      if (url.startsWith(RELAY)) calls.push({ url, bearer });
      if (url === GHCR_TOKEN_URL) return json({ token: "anon" });
      if (url === GHCR_MANIFEST_URL) {
        return json({ annotations: { "org.opencontainers.image.revision": NEW_SHA } });
      }
      return handler(url, bearer);
    }),
  );
  return calls;
}

/** The relay URLs that were requested, in order (GHCR lookups excluded). */
function urls(calls: Call[]): string[] {
  return calls.map((c) => c.url);
}

function refusedError() {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 203.0.113.10:443"), {
      code: "ECONNREFUSED",
    }),
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type ActorVars = { Variables: { userId?: string; isAdmin?: boolean; authType?: string } };

function adminApp() {
  const app = new Hono<ActorVars>();
  app.use("/*", async (c, next) => {
    c.set("isAdmin", true);
    await next();
  });
  app.route("/servers", serversRouter as unknown as Hono<ActorVars>);
  return app;
}

/** Answers of the route under test; a thrown error is Hono's plain-text 500. */
async function postTest() {
  const res = await adminApp().request("/servers/srv-1/test", { method: "POST" });
  const text = await res.text();
  const body = (res.headers.get("content-type") ?? "").includes("json")
    ? (JSON.parse(text) as Record<string, any>)
    : {};
  return { status: res.status, body };
}

async function relayStatus() {
  const res = await adminApp().request("/servers/srv-1/relay-status");
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

beforeEach(() => {
  vi.clearAllMocks();
  mServer.findUnique.mockResolvedValue(row() as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("relayHealthEndpoint (the one endpoint decision)", () => {
  it("a sealed stored token chooses /api/health with the OPENED bearer", () => {
    const endpoint = relayHealthEndpoint({
      relayUrl: RELAY,
      relayToken: sealRelayToken("bearer-under-key"),
    });
    expect(endpoint).toEqual({
      path: "/api/health",
      headers: { Authorization: "Bearer bearer-under-key" },
      reportsBuild: true,
    });
  });

  it("a plaintext stored token (legacy row) chooses /api/health and is sent as is", () => {
    expect(relayHealthEndpoint({ relayUrl: RELAY, relayToken: "plain" })).toMatchObject({
      path: "/api/health",
      headers: { Authorization: "Bearer plain" },
      reportsBuild: true,
    });
  });

  it("no stored token chooses the public /health with no header and no build fields", () => {
    expect(relayHealthEndpoint({ relayUrl: RELAY, relayToken: null })).toEqual({
      path: "/health",
      headers: {},
      reportsBuild: false,
    });
    expect(relayHealthEndpoint({ relayUrl: RELAY, relayToken: "" })).toEqual({
      path: "/health",
      headers: {},
      reportsBuild: false,
    });
  });

  it("a stored value that does not open throws before any request", () => {
    expect(() => relayHealthEndpoint({ relayUrl: RELAY, relayToken: UNOPENABLE })).toThrow();
  });
});

describe("fetchRelayHealth: the precedence matrix", () => {
  it("(1) token, /api/health 200 with a revision: online, revision from /api/health", async () => {
    const calls = serve((url) =>
      url === `${RELAY}/api/health`
        ? json({ status: "ok", version: "0.6.0", revision: OLD_SHA })
        : json({ status: "ok", revision: OTHER_SHA }),
    );

    const probe = await fetchRelayHealth(row(), 5000, false);

    expect(probe.online).toBe(true);
    expect(probe.revision).toBe(OLD_SHA);
    expect(probe.version).toBe("0.6.0");
    expect(probe.failureStatus).toBeNull();
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
    expect(calls[0].bearer).toBe("Bearer secret-relay-token");
  });

  it("(2) token, 200 without a revision: online, revision null, /health never asked", async () => {
    const calls = serve(() => json({ status: "ok", version: "0.6.0" }));

    const probe = await fetchRelayHealth(row(), 5000, false);

    expect(probe.online).toBe(true);
    expect(probe.revision).toBeNull();
    expect(probe.version).toBe("0.6.0");
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it.each([401, 403])(
    "(3) token, %i from /api/health: not online, auth, revision null",
    async (status) => {
      const calls = serve(() => new Response("nope", { status }));

      const probe = await fetchRelayHealth(row(), 5000, false);

      expect(probe.online).toBe(false);
      expect(probe.status).toBe(status);
      expect(probe.failureStatus).toBe("auth");
      expect(probe.revision).toBeNull();
      expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
    },
  );

  it.each([404, 503])("(4) token, %i from /api/health: unknown, revision null", async (status) => {
    const calls = serve(() => new Response("nope", { status }));

    const probe = await fetchRelayHealth(row(), 5000, false);

    expect(probe.online).toBe(false);
    expect(probe.failureStatus).toBe("unknown");
    expect(probe.revision).toBeNull();
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it("(5) token, network error: offline, revision null", async () => {
    const calls = serve(() => Promise.reject(refusedError()));

    const probe = await fetchRelayHealth(row(), 5000, false);

    expect(probe.online).toBe(false);
    expect(probe.failureStatus).toBe("offline");
    expect(probe.revision).toBeNull();
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it("(6) token, unparseable /api/health body: the fail-soft answer, /health never asked", async () => {
    // An answer this probe cannot parse is "online with no data" (pinned by
    // relay-body-limit.test.ts; the probe never writes Server.status). What is
    // pinned here is that the panel does not fall back to the public endpoint
    // looking for a revision.
    const calls = serve(() => new Response("<html>ok</html>", { status: 200 }));

    const probe = await fetchRelayHealth(row(), 5000, false);

    expect(probe.online).toBe(true);
    expect(probe.data).toBeNull();
    expect(probe.revision).toBeNull();
    expect(probe.version).toBeNull();
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it("(7) token that does not open: no fetch at all, failure status", async () => {
    const calls = serve(() => json({ status: "ok", revision: OLD_SHA }));

    const probe = await fetchRelayHealth(row({ relayToken: UNOPENABLE }), 5000, false);

    expect(probe.online).toBe(false);
    expect(probe.failureStatus).toBe("unknown");
    expect(probe.revision).toBeNull();
    expect(calls).toEqual([]);
  });

  it("(8) no token, /health 200 with a revision: online, revision null (liveness only)", async () => {
    const calls = serve(() => json({ status: "ok", version: "0.6.0", revision: OLD_SHA }));

    const probe = await fetchRelayHealth(row({ relayToken: null }), 5000, false);

    expect(probe.online).toBe(true);
    expect(probe.status).toBe(200);
    expect(probe.revision).toBeNull();
    expect(probe.version).toBeNull();
    expect(urls(calls)).toEqual([`${RELAY}/health`]);
    expect(calls[0].bearer).toBeNull();
  });

  it("(9) no token, /health 200 without a revision (a relay after the change): online, null", async () => {
    const calls = serve(() => json({ status: "ok", uptime: 1234 }));

    const probe = await fetchRelayHealth(row({ relayToken: null }), 5000, false);

    expect(probe.online).toBe(true);
    expect(probe.revision).toBeNull();
    expect(urls(calls)).toEqual([`${RELAY}/health`]);
  });

  it("(10) no relay URL: no-relay, no request", async () => {
    const calls = serve(() => json({ status: "ok" }));

    const probe = await fetchRelayHealth(row({ relayUrl: null }), 5000, false);

    expect(probe.online).toBe(false);
    expect(probe.failureStatus).toBe("no-relay");
    expect(probe.revision).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("POST /servers/:id/test: the same matrix, written through setServerStatus", () => {
  it("(1) token, /api/health 200 with a revision: online, revision and version from /api/health", async () => {
    const calls = serve((url) =>
      url === `${RELAY}/api/health`
        ? json({ status: "ok", version: "0.6.0", revision: OLD_SHA, uptime: 4321 })
        : json({ status: "ok", revision: OTHER_SHA }),
    );

    const { status, body } = await postTest();

    expect(status).toBe(200);
    expect(body.status).toBe("online");
    expect(body.relayRevision).toBe(OLD_SHA);
    expect(body.latestRevision).toBe(NEW_SHA);
    expect(body.relayOutdated).toBe(true);
    expect(body.relay).toEqual({ status: "ok", version: "0.6.0", revision: OLD_SHA });
    expect(mSetStatus).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv-1", status: "online", source: "probe" }),
    );
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it("(2) token, 200 without a revision: online, revision null, /health never asked", async () => {
    const calls = serve(() => json({ status: "ok", version: "0.6.0" }));

    const { body } = await postTest();

    expect(body.status).toBe("online");
    expect(body.relayRevision).toBeNull();
    expect(body.relayOutdated).toBeNull();
    expect(body.relay).toEqual({ status: "ok", version: "0.6.0", revision: null });
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it.each([401, 403])("(3) token, %i: auth written, no revision", async (code) => {
    const calls = serve(() => new Response("nope", { status: code }));

    const { body } = await postTest();

    expect(body.status).toBe("auth");
    expect(body.message).toContain("check the relay token");
    expect(body.relayRevision).toBeNull();
    expect(mSetStatus).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv-1", status: "auth" }),
    );
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it.each([404, 503])("(4) token, %i: unknown written, no revision", async (code) => {
    const calls = serve(() => new Response("nope", { status: code }));

    const { body } = await postTest();

    expect(body.status).toBe("unknown");
    expect(mSetStatus).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv-1", status: "unknown" }),
    );
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it("(5) token, network error: offline written", async () => {
    const calls = serve(() => Promise.reject(refusedError()));

    const { body } = await postTest();

    expect(body.status).toBe("offline");
    expect(mSetStatus).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv-1", status: "offline" }),
    );
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it("(6) token, unparseable /api/health body: unknown written, the message names the endpoint", async () => {
    const calls = serve(() => new Response("<html>ok</html>", { status: 200 }));

    const { body } = await postTest();

    expect(body.status).toBe("unknown");
    expect(body.message).toContain("Relay answered /api/health");
    expect(body.message).toContain("could not be parsed");
    expect(mSetStatus).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv-1", status: "unknown" }),
    );
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it("(7) token that does not open: 500, no request, no status write", async () => {
    mServer.findUnique.mockResolvedValue(row({ relayToken: UNOPENABLE }) as never);
    const calls = serve(() => json({ status: "ok", revision: OLD_SHA }));

    const { status } = await postTest();

    expect(status).toBe(500);
    expect(calls).toEqual([]);
    expect(mSetStatus).not.toHaveBeenCalled();
  });

  it("(8) no token, /health 200 with a revision: online, revision null", async () => {
    mServer.findUnique.mockResolvedValue(row({ relayToken: null }) as never);
    const calls = serve(() =>
      json({ status: "ok", version: "0.6.0", revision: OLD_SHA, uptime: 4321 }),
    );

    const { body } = await postTest();

    expect(body.status).toBe("online");
    expect(body.relayRevision).toBeNull();
    expect(body.relayOutdated).toBeNull();
    expect(body.relay).toEqual({ status: "ok", version: null, revision: null });
    expect(mSetStatus).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv-1", status: "online" }),
    );
    expect(urls(calls)).toEqual([`${RELAY}/health`]);
    expect(calls[0].bearer).toBeNull();
  });

  it("(9) no token, /health 200 without a revision: online, revision null", async () => {
    mServer.findUnique.mockResolvedValue(row({ relayToken: null }) as never);
    const calls = serve(() => json({ status: "ok", uptime: 4321 }));

    const { body } = await postTest();

    expect(body.status).toBe("online");
    expect(body.relayRevision).toBeNull();
    expect(body.relay).toEqual({ status: "ok", version: null, revision: null });
    expect(urls(calls)).toEqual([`${RELAY}/health`]);
  });

  it("(10) no relay URL: no-relay written, no request", async () => {
    mServer.findUnique.mockResolvedValue(row({ relayUrl: null }) as never);
    const calls = serve(() => json({ status: "ok" }));

    const { body } = await postTest();

    expect(body.status).toBe("no-relay");
    expect(mSetStatus).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv-1", status: "no-relay" }),
    );
    expect(calls).toEqual([]);
  });
});

describe("GET /servers/:id/relay-status uses the same decision", () => {
  it("a stored token reads the revision on /api/health and never asks /health", async () => {
    const calls = serve((url) =>
      url === `${RELAY}/health`
        ? json({ status: "ok", revision: OTHER_SHA })
        : json({ status: "ok", version: "0.6.0", revision: OLD_SHA }),
    );

    const { body } = await relayStatus();

    expect(body).toEqual({
      relayRevision: OLD_SHA,
      latestRevision: NEW_SHA,
      relayOutdated: true,
      state: "outdated",
    });
    expect(urls(calls)).toEqual([`${RELAY}/api/health`]);
  });

  it("without a token the public /health answers liveness only", async () => {
    mServer.findUnique.mockResolvedValue(row({ relayToken: null }) as never);
    const calls = serve(() => json({ status: "ok", revision: OLD_SHA }));

    const { body } = await relayStatus();

    expect(body).toEqual({
      relayRevision: null,
      latestRevision: NEW_SHA,
      relayOutdated: null,
      state: "unknown",
    });
    expect(urls(calls)).toEqual([`${RELAY}/health`]);
  });
});

describe("both relay shapes: today's public /health and the liveness-only one", () => {
  /** A relay that keeps its build fields behind the bearer, whatever it serves publicly. */
  function fakeRelay(publicBody: Record<string, unknown>) {
    return (url: string, bearer: string | null) => {
      if (url === `${RELAY}/api/health`) {
        return bearer === "Bearer secret-relay-token"
          ? json({ status: "ok", version: "0.6.0", revision: OLD_SHA })
          : new Response("unauthorized", { status: 401 });
      }
      if (url === `${RELAY}/health`) return json(publicBody);
      return new Response("not found", { status: 404 });
    };
  }

  const shapes: Array<[string, Record<string, unknown>]> = [
    [
      "the public /health that still reports revision and version",
      { status: "ok", version: "0.6.0", revision: OLD_SHA, uptime: 4321 },
    ],
    ["the public /health that reports status only", { status: "ok", uptime: 4321 }],
  ];

  describe.each(shapes)("%s", (_label, publicBody) => {
    it("with a token the panel reports the same revision and the same outdated verdict", async () => {
      const calls = serve(fakeRelay(publicBody));

      const probe = await fetchRelayHealth(row(), 5000, false);
      expect(probe.online).toBe(true);
      expect(probe.revision).toBe(OLD_SHA);

      const status = await relayStatus();
      expect(status.body.relayRevision).toBe(OLD_SHA);
      expect(status.body.relayOutdated).toBe(true);
      expect(status.body.state).toBe("outdated");

      const post = await postTest();
      expect(post.body.status).toBe("online");
      expect(post.body.relayRevision).toBe(OLD_SHA);
      expect(post.body.relayOutdated).toBe(true);
      expect(post.body.relay).not.toHaveProperty("uptime");

      expect(urls(calls)).toEqual(Array.from({ length: 3 }, () => `${RELAY}/api/health`));
    });

    it("without a token the panel reports liveness and no revision", async () => {
      mServer.findUnique.mockResolvedValue(row({ relayToken: null }) as never);
      const calls = serve(fakeRelay(publicBody));

      const probe = await fetchRelayHealth(row({ relayToken: null }), 5000, false);
      expect(probe.online).toBe(true);
      expect(probe.revision).toBeNull();

      const status = await relayStatus();
      expect(status.body.relayRevision).toBeNull();
      expect(status.body.relayOutdated).toBeNull();
      expect(status.body.state).toBe("unknown");

      const post = await postTest();
      expect(post.body.status).toBe("online");
      expect(post.body.relayRevision).toBeNull();

      expect(urls(calls)).toEqual(Array.from({ length: 3 }, () => `${RELAY}/health`));
      expect(calls.every((c) => c.bearer === null)).toBe(true);
    });
  });
});
