import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    apiKey: {
      findMany: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

// Keep the real getActor/getActorUserId (they only read the request context);
// only the DB-writing audit() is replaced.
vi.mock("../src/lib/audit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/audit.js")>();
  return { ...actual, audit: vi.fn() };
});

// api-keys.ts pulls in ../middleware/auth.js for the real hashApiKey() —
// that module imports config/index.js, which validates process.env and
// calls process.exit(1) on failure. Mock config the same way the v1-api
// exemplar does so the real (unmocked) hashApiKey still runs.
vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    PORT: 3001,
  },
}));

import { Prisma } from "@prisma/client";
import { prisma } from "../src/lib/prisma.js";
import { audit } from "../src/lib/audit.js";
import { hashApiKey } from "../src/middleware/auth.js";
import { apiKeysRouter } from "../src/routes/api-keys.js";
import { Hono } from "hono";

const mApiKey = prisma.apiKey as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

function appFor() {
  const app = new Hono();
  app.route("/", apiKeysRouter as any);
  return app;
}

describe("api-keys POST / — key creation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the plaintext secret exactly once, stores the HASH (not the plaintext), and uses the dp_ prefix", async () => {
    mApiKey.create.mockImplementation(async ({ data }: { data: { name: string; keyHash: string; keyPrefix: string } }) => ({
      id: "key-1",
      name: data.name,
      keyHash: data.keyHash,
      keyPrefix: data.keyPrefix,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    }));

    const res = await appFor().request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "github-actions-prod" }),
    });

    expect(res.status).toBe(201);
    const rawBody = await res.text();
    const body = JSON.parse(rawBody) as {
      key: { id: string; name: string; secret: string; prefix: string };
      warning: string;
    };

    // dp_ prefix on the returned secret.
    expect(body.key.secret.startsWith("dp_")).toBe(true);

    // The plaintext secret appears exactly once in the whole response body —
    // it must never be echoed back a second time (e.g. duplicated into a
    // "prefix" or log-style field).
    const occurrences = rawBody.split(body.key.secret).length - 1;
    expect(occurrences).toBe(1);

    // prisma.apiKey.create must have been called with the HASH, never the
    // plaintext secret.
    expect(mApiKey.create).toHaveBeenCalledOnce();
    const createArgs = mApiKey.create.mock.calls[0][0];
    expect(createArgs.data.name).toBe("github-actions-prod");
    expect(createArgs.data.keyHash).toBe(hashApiKey(body.key.secret));
    expect(createArgs.data.keyHash).not.toBe(body.key.secret);
    expect(createArgs.data.keyPrefix).toBe(body.key.secret.slice(0, 10));
    expect(createArgs.data).not.toHaveProperty("key");
    expect(createArgs.data).not.toHaveProperty("secret");

    expect(audit).toHaveBeenCalledWith(
      "api_key.create",
      "github-actions-prod",
      expect.stringContaining(createArgs.data.keyPrefix),
      "panel",
      null,
    );
  });

  it("trims the name before persisting", async () => {
    mApiKey.create.mockImplementation(async ({ data }: { data: { name: string; keyHash: string; keyPrefix: string } }) => ({
      id: "key-2",
      name: data.name,
      keyHash: data.keyHash,
      keyPrefix: data.keyPrefix,
      createdAt: new Date(),
    }));

    await appFor().request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "  spaced-name  " }),
    });

    expect(mApiKey.create.mock.calls[0][0].data.name).toBe("spaced-name");
  });

  it("missing name: 400, prisma.apiKey.create NOT called", async () => {
    const res = await appFor().request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("bad_request");
    expect(mApiKey.create).not.toHaveBeenCalled();
  });

  it("empty/whitespace-only name: 400, prisma.apiKey.create NOT called", async () => {
    const res = await appFor().request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "   " }),
    });

    expect(res.status).toBe(400);
    expect(mApiKey.create).not.toHaveBeenCalled();
  });
});

describe("api-keys GET / — list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns keys without secret/hash fields in the select", async () => {
    mApiKey.findMany.mockResolvedValue([]);
    const res = await appFor().request("/");
    expect(res.status).toBe(200);
    const select = mApiKey.findMany.mock.calls[0][0].select;
    expect(select).toEqual({
      id: true,
      name: true,
      keyPrefix: true,
      lastUsedAt: true,
      createdAt: true,
      user: { select: { githubLogin: true } },
    });
  });
});

describe("api-keys DELETE /:id — revoke", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("success: deletes by id, audits, returns { deleted: true }", async () => {
    mApiKey.delete.mockResolvedValue({ id: "key-1", name: "github-actions-prod", keyPrefix: "dp_abcdefgh" });

    const res = await appFor().request("/key-1", { method: "DELETE" });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { deleted: boolean };
    expect(body.deleted).toBe(true);
    expect(mApiKey.delete).toHaveBeenCalledOnce();
    expect(mApiKey.delete).toHaveBeenCalledWith({ where: { id: "key-1" } });
    expect(audit).toHaveBeenCalledWith("api_key.revoke", "github-actions-prod", "prefix: dp_abcdefgh", "panel", null);
  });

  it("prisma rejects with P2025 (record not found): returns 404", async () => {
    mApiKey.delete.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Record to delete does not exist.", {
        code: "P2025",
        clientVersion: "5.22.0",
      }),
    );

    const res = await appFor().request("/does-not-exist", { method: "DELETE" });

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
    expect(audit).not.toHaveBeenCalled();
  });

  it("a real DB/infra error (non-P2025) is NOT masked as 404 — surfaces as 500", async () => {
    // Previously the DELETE handler's catch block was unconditional: it
    // caught every rejection from prisma.apiKey.delete, including infra
    // failures like a dropped connection, and reported them identically to
    // "key not found" (404). That hid real failures behind a benign
    // not-found. Only a genuine P2025 (record-to-delete-does-not-exist)
    // should map to 404; anything else must be rethrown and surface as a
    // 500, not a 404.
    mApiKey.delete.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:5432"));

    const res = await appFor().request("/key-1", { method: "DELETE" });

    expect(res.status).toBe(500);
    expect(res.status).not.toBe(404);
    expect(audit).not.toHaveBeenCalled();
  });

  it("a Prisma error with a different code (e.g. constraint violation) is NOT masked as 404 — surfaces as 500", async () => {
    mApiKey.delete.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Foreign key constraint failed.", {
        code: "P2003",
        clientVersion: "5.22.0",
      }),
    );

    const res = await appFor().request("/key-1", { method: "DELETE" });

    expect(res.status).toBe(500);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("api-keys — audit actor comes from the request context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The admin gate keeps non-admin actors away, so these inject the context
  // directly: the handlers must report the actor they were given, not a
  // hard-coded one.
  function appWithActor(vars: Record<string, string>) {
    const app = new Hono();
    app.use("*", async (c, next) => {
      for (const [k, v] of Object.entries(vars)) (c as any).set(k, v);
      await next();
    });
    app.route("/", apiKeysRouter as any);
    return app;
  }

  it("create: session actor and its user id are passed to audit", async () => {
    mApiKey.create.mockImplementation(async ({ data }: { data: { name: string; keyHash: string; keyPrefix: string } }) => ({
      id: "key-9", name: data.name, keyHash: data.keyHash, keyPrefix: data.keyPrefix, createdAt: new Date(),
    }));
    await appWithActor({ authType: "session", userId: "user-7" }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(audit).toHaveBeenCalledWith("api_key.create", "x", expect.any(String), "session", "user-7");
  });

  it("revoke: session actor and its user id are passed to audit", async () => {
    mApiKey.delete.mockResolvedValue({ id: "key-1", name: "n", keyPrefix: "dp_abcdefgh" });
    await appWithActor({ authType: "session", userId: "user-7" }).request("/key-1", { method: "DELETE" });
    expect(audit).toHaveBeenCalledWith("api_key.revoke", "n", "prefix: dp_abcdefgh", "session", "user-7");
  });
});

describe("api-keys — residual edge coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("POST / with a malformed JSON body falls back to {} and returns 400 (create NOT called)", async () => {
    // Exercises the `c.req.json().catch(() => ({}))` fallback: an unparseable
    // body becomes {}, which then fails the name guard -> 400.
    const res = await appFor().request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{ not valid json",
    });

    expect(res.status).toBe(400);
    expect(mApiKey.create).not.toHaveBeenCalled();
  });

  it("GET / answers each row with the owner's login, or null without a user", async () => {
    const row = (id: string, user: { githubLogin: string } | null) => ({
      id,
      name: "ci",
      keyPrefix: "dp_abcdefgh",
      lastUsedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      user,
    });
    mApiKey.findMany.mockResolvedValue([row("key-1", { githubLogin: "octocat" }), row("key-2", null)]);

    const res = await appFor().request("/");

    expect(res.status).toBe(200);
    const { user: _user, ...shared } = row("key-1", null);
    expect(await res.json()).toEqual({
      keys: [
        { ...shared, owner: "octocat" },
        { ...shared, id: "key-2", owner: null },
      ],
    });
  });
});

describe("api-keys: request values that are refused before any write", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mApiKey.create.mockImplementation(async ({ data }: { data: object }) => ({ id: "key-1", ...data }));
  });

  const post = (body: string) =>
    appFor().request("/", { method: "POST", headers: { "Content-Type": "application/json" }, body });

  const NOT_AN_OBJECT = "Request body must be a JSON object";
  const UNSTORABLE = "name must not contain a NUL character or an unpaired surrogate";

  it.each([
    ["", "name is required"],
    ["null", NOT_AN_OBJECT],
    ['["ci"]', NOT_AN_OBJECT],
    ["42", NOT_AN_OBJECT],
    ['"ci"', NOT_AN_OBJECT],
    ['{"name":7}', "name is required"],
    ['{"name":["ci"]}', "name is required"],
    ['{"name":"ci\\u0000"}', UNSTORABLE],
    ['{"name":"ci\\ud800"}', UNSTORABLE],
  ])("POST with body %s: 400, no key is created", async (body, message) => {
    const res = await post(body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message });
    expect(mApiKey.create).not.toHaveBeenCalled();
  });

  it("POST with a name holding an emoji, a valid surrogate pair, creates the key", async () => {
    const res = await post(JSON.stringify({ name: "ci \u{1F680}" }));

    expect(res.status).toBe(201);
    expect(mApiKey.create.mock.calls[0][0].data.name).toBe("ci \u{1F680}");
  });

  it("DELETE /:id with a NUL character answers 404 without a lookup", async () => {
    const res = await appFor().request("/a%00", { method: "DELETE" });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", message: "API key not found" });
    expect(mApiKey.delete).not.toHaveBeenCalled();
  });
});
