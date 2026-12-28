import { describe, expect, it, vi, beforeEach } from "vitest";

// Route-level coverage for the new app-secrets + required-env-keys surface
// (apps.ts) and its merge into GET .../preflight. Underlying crypto/store
// logic is unit-tested in app-secrets.test.ts / required-env-gate.test.ts;
// this file is scoped to HTTP status codes, validation, and — the
// non-negotiable one — that a secret value is NEVER present anywhere in an
// API response body.

vi.mock("../src/lib/relay.js", () => ({
  relayRequest: vi.fn(),
  RelayError: class RelayError extends Error {
    status: number;
    constructor(message: string, status = 500) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("../src/lib/ownership.js", () => ({
  getActorContext: vi.fn(() => ({ userId: "user-a", isAdmin: false })),
  findOwnedServer: vi.fn(async () => ({ id: "srv-a", userId: "user-a" })),
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    app: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    envVarChange: { createMany: vi.fn() },
  },
}));

vi.mock("../src/lib/audit.js", () => ({
  audit: vi.fn(),
  getActor: vi.fn(() => "panel"),
  getActorUserId: vi.fn(() => "user-a"),
}));

vi.mock("../src/lib/app-secrets.js", () => ({
  listMaskedAppSecrets: vi.fn(),
  listAppSecretKeys: vi.fn(),
  setAppSecret: vi.fn(),
  deleteAppSecret: vi.fn(),
}));

vi.mock("../src/lib/required-env-gate.js", () => ({
  evaluateRequiredEnv: vi.fn(),
}));

vi.mock("../src/lib/stream-deploy.js", () => ({ streamDeploy: vi.fn() }));
vi.mock("../src/lib/deploy-recovery.js", () => ({ recoverBrokenDeploy: vi.fn() }));

import { relayRequest } from "../src/lib/relay.js";
import { prisma } from "../src/lib/prisma.js";
import { listMaskedAppSecrets, listAppSecretKeys, setAppSecret, deleteAppSecret } from "../src/lib/app-secrets.js";
import { audit } from "../src/lib/audit.js";
import { evaluateRequiredEnv } from "../src/lib/required-env-gate.js";
import { appsRouter } from "../src/routes/apps.js";
import { Hono } from "hono";

const mRelay = relayRequest as unknown as ReturnType<typeof vi.fn>;
const mAppFindUnique = (prisma.app as any).findUnique as ReturnType<typeof vi.fn>;
const mAppUpsert = (prisma.app as any).upsert as ReturnType<typeof vi.fn>;
const mAppUpdate = (prisma.app as any).update as ReturnType<typeof vi.fn>;
const mListSecrets = listMaskedAppSecrets as unknown as ReturnType<typeof vi.fn>;
const mSetSecret = setAppSecret as unknown as ReturnType<typeof vi.fn>;
const mDeleteSecret = deleteAppSecret as unknown as ReturnType<typeof vi.fn>;
const mEvalRequiredEnv = evaluateRequiredEnv as unknown as ReturnType<typeof vi.fn>;
const mSecretKeys = listAppSecretKeys as unknown as ReturnType<typeof vi.fn>;
const mChanges = (prisma as any).envVarChange.createMany as ReturnType<typeof vi.fn>;
const mAudit = audit as unknown as ReturnType<typeof vi.fn>;

// `authType` is what requireAuth sets for the credential; left out, none is set,
// as in development without PANEL_TOKEN.
function app(authType?: string) {
  const a = new Hono<{ Variables: { authType: string } }>();
  if (authType) {
    a.use("*", async (c, next) => {
      c.set("authType", authType);
      await next();
    });
  }
  a.route("/servers/:serverId/apps", appsRouter as unknown as Hono);
  return a;
}

const SECRET_VALUE = "sk-super-secret-token-value-12345";

describe("apps router — secrets + required-env-keys", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mAppUpsert.mockResolvedValue({ id: "app-1" });
    mAppUpdate.mockResolvedValue({ requiredEnvKeys: [] });
  });

  describe("GET /:name/secrets", () => {
    it("returns masked entries — the response body never contains the secret value", async () => {
      mAppFindUnique.mockResolvedValue({ id: "app-1", requiredEnvKeys: ["METRICS_API_TOKEN"] });
      mListSecrets.mockResolvedValue([
        { key: "METRICS_API_TOKEN", set: true, updatedAt: "2026-06-01T00:00:00.000Z" },
      ]);

      const res = await app().request("/servers/srv-a/apps/thd/secrets");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({
        secrets: [{ key: "METRICS_API_TOKEN", set: true, updatedAt: "2026-06-01T00:00:00.000Z" }],
        requiredEnvKeys: ["METRICS_API_TOKEN"],
      });
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
    });

    it("returns an empty list for an app the panel hasn't seen yet, without creating one", async () => {
      mAppFindUnique.mockResolvedValue(null);
      const res = await app().request("/servers/srv-a/apps/never-deployed/secrets");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ secrets: [], requiredEnvKeys: [] });
      expect(mListSecrets).not.toHaveBeenCalled();
    });

    it("rejects an invalid app name before touching the store", async () => {
      const res = await app().request("/servers/srv-a/apps/bad.name/secrets");
      expect(res.status).toBe(400);
      expect(mListSecrets).not.toHaveBeenCalled();
    });
  });

  describe("PUT /:name/secrets/:key", () => {
    it("sets the secret and echoes back only the key name — never the value", async () => {
      const res = await app().request("/servers/srv-a/apps/thd/secrets/METRICS_API_TOKEN", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: SECRET_VALUE }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ key: "METRICS_API_TOKEN", set: true });
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
      expect(mSetSecret).toHaveBeenCalledWith("app-1", "METRICS_API_TOKEN", SECRET_VALUE);
    });

    it("rejects an empty value with 400 and does not call the store", async () => {
      const res = await app().request("/servers/srv-a/apps/thd/secrets/METRICS_API_TOKEN", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "" }),
      });
      expect(res.status).toBe(400);
      expect(mSetSecret).not.toHaveBeenCalled();
    });

    it("rejects a key that doesn't match the allowed pattern", async () => {
      const res = await app().request("/servers/srv-a/apps/thd/secrets/bad-key!", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: SECRET_VALUE }),
      });
      expect(res.status).toBe(400);
      expect(mSetSecret).not.toHaveBeenCalled();
    });

    it.each([
      ["a newline", "line-one\nline-two"],
      ["a NUL byte", "before\x00after"],
      ["a carriage return", "before\rafter"],
      ["a tab", "before\tafter"],
    ])("rejects a value containing %s — defense against .env corruption", async (_label, value) => {
      const res = await app().request("/servers/srv-a/apps/thd/secrets/METRICS_API_TOKEN", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value }),
      });
      expect(res.status).toBe(400);
      expect(mSetSecret).not.toHaveBeenCalled();
    });
  });

  describe("DELETE /:name/secrets/:key", () => {
    it("deletes an existing secret", async () => {
      mAppFindUnique.mockResolvedValue({ id: "app-1", requiredEnvKeys: [] });
      mDeleteSecret.mockResolvedValue(true);

      const res = await app().request("/servers/srv-a/apps/thd/secrets/METRICS_API_TOKEN", { method: "DELETE" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: true });
    });

    it("404s when the app is unknown to the panel", async () => {
      mAppFindUnique.mockResolvedValue(null);
      const res = await app().request("/servers/srv-a/apps/thd/secrets/METRICS_API_TOKEN", { method: "DELETE" });
      expect(res.status).toBe(404);
      expect(mDeleteSecret).not.toHaveBeenCalled();
    });
  });

  describe("PUT /:name/required-env-keys", () => {
    it("stores the declared keys", async () => {
      mAppUpdate.mockResolvedValue({ requiredEnvKeys: ["METRICS_API_TOKEN", "DB_PASSWORD"] });

      const res = await app().request("/servers/srv-a/apps/thd/required-env-keys", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keys: ["METRICS_API_TOKEN", "DB_PASSWORD"] }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ requiredEnvKeys: ["METRICS_API_TOKEN", "DB_PASSWORD"] });
      expect(mAppUpdate).toHaveBeenCalledWith({
        where: { id: "app-1" },
        data: { requiredEnvKeys: ["METRICS_API_TOKEN", "DB_PASSWORD"] },
      });
    });

    it("rejects a malformed body", async () => {
      const res = await app().request("/servers/srv-a/apps/thd/required-env-keys", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keys: "not-an-array" }),
      });
      expect(res.status).toBe(400);
      expect(mAppUpdate).not.toHaveBeenCalled();
    });

    it("rejects an invalid key", async () => {
      const res = await app().request("/servers/srv-a/apps/thd/required-env-keys", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keys: ["not a valid key!"] }),
      });
      expect(res.status).toBe(400);
      expect(mAppUpdate).not.toHaveBeenCalled();
    });
  });

  describe("GET /:name/preflight — required-env merge", () => {
    it("passes through the relay result unchanged when the app declares no required keys and its env reads fine", async () => {
      mRelay.mockResolvedValue({ passed: true, checks: [{ name: "compose", passed: true, message: "ok" }] });
      mAppFindUnique.mockResolvedValue({ id: "app-1", requiredEnvKeys: [] });
      // The gate now runs for a keyless app too (it reads the env for the
      // deploy-blocking 409), but returns a null check when the env reads fine
      // — the real 409 behaviour is proven through the real gate in
      // relay-body-limit-callers.test.ts. Here the gate is a stub, so this
      // only pins the route's merge: a null check adds nothing.
      mEvalRequiredEnv.mockResolvedValue({ requiredKeys: [], missing: [], check: null, secretsCheck: null });

      const res = await app().request("/servers/srv-a/apps/thd/preflight");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ passed: true, checks: [{ name: "compose", passed: true, message: "ok" }] });
      expect(mEvalRequiredEnv).toHaveBeenCalledWith({
        serverId: "srv-a",
        appId: "app-1",
        appName: "thd",
        requiredKeys: [],
      });
    });

    it("answers as before, with no gate call, for an app with no App row", async () => {
      mRelay.mockResolvedValue({ passed: true, checks: [{ name: "compose", passed: true, message: "ok" }] });
      mAppFindUnique.mockResolvedValue(null);

      const res = await app().request("/servers/srv-a/apps/thd/preflight");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ passed: true, checks: [{ name: "compose", passed: true, message: "ok" }] });
      expect(mEvalRequiredEnv).not.toHaveBeenCalled();
    });

    it("hard-fails preflight when a required env key is missing, even though the relay's own checks passed", async () => {
      mRelay.mockResolvedValue({ passed: true, checks: [{ name: "compose", passed: true, message: "ok" }] });
      mAppFindUnique.mockResolvedValue({ id: "app-1", requiredEnvKeys: ["METRICS_API_TOKEN"] });
      mEvalRequiredEnv.mockResolvedValue({
        requiredKeys: ["METRICS_API_TOKEN"],
        missing: ["METRICS_API_TOKEN"],
        check: { name: "required-env", passed: false, message: "Missing required env key(s): METRICS_API_TOKEN" },
        secretsCheck: null,
      });

      const res = await app().request("/servers/srv-a/apps/thd/preflight");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.passed).toBe(false);
      expect(body.checks).toEqual([
        { name: "compose", passed: true, message: "ok" },
        { name: "required-env", passed: false, message: "Missing required env key(s): METRICS_API_TOKEN" },
      ]);
    });

    it("stays passed when the required env key resolves", async () => {
      mRelay.mockResolvedValue({ passed: true, checks: [] });
      mAppFindUnique.mockResolvedValue({ id: "app-1", requiredEnvKeys: ["METRICS_API_TOKEN"] });
      mEvalRequiredEnv.mockResolvedValue({
        requiredKeys: ["METRICS_API_TOKEN"],
        missing: [],
        check: { name: "required-env", passed: true, message: "All 1 required env key(s) resolve" },
        secretsCheck: null,
      });

      const res = await app().request("/servers/srv-a/apps/thd/preflight");
      const body = await res.json();
      expect(body.passed).toBe(true);
    });
  });
});

// The env routes over a relay that holds a .env: what a PUT resolves, refuses
// and records. What each real credential gets to see is pinned in
// api-keys-admin-gate.test.ts.
describe("apps router — env values and managed secrets", () => {
  const ENV_PATH = "/servers/srv-a/apps/thd/env";
  const STORED = [
    { key: "NODE_ENV", value: "production" },
    { key: "METRICS_API_TOKEN", value: SECRET_VALUE },
    { key: "DB_PASSWORD", value: "plain-password" },
    { key: "EMPTY", value: "" },
  ];
  let relayEnv: { key: string; value: string }[];

  // The panel's rows answer for this server, app name and app id only, so a
  // lookup for anything else finds no app and no stored secret.
  type AppWhere = { where: { serverId_name: { serverId: string; name: string } } };
  const storeAppRow = () =>
    mAppFindUnique.mockImplementation(async ({ where }: AppWhere) =>
      where.serverId_name.serverId === "srv-a" && where.serverId_name.name === "thd" ? { id: "app-1" } : null,
    );
  const storeSecretKeys = (...keys: string[]) =>
    mSecretKeys.mockImplementation(async (appId: string) => new Set(appId === "app-1" ? keys : []));

  beforeEach(() => {
    vi.clearAllMocks();
    relayEnv = STORED.map((e) => ({ ...e }));
    mAppUpsert.mockImplementation(async ({ where, create }: AppWhere & { create: { serverId: string; name: string } }) => ({
      id: [where.serverId_name, create].every((a) => a.serverId === "srv-a" && a.name === "thd") ? "app-1" : "app-other",
    }));
    storeAppRow();
    storeSecretKeys("METRICS_API_TOKEN");
    mRelay.mockImplementation(async ({ method, body }: { method: string; body?: { entries: typeof relayEnv } }) => {
      if (method === "PUT") relayEnv = body!.entries;
      return { entries: relayEnv };
    });
  });

  const putEntries = (entries: unknown[], authType?: string) =>
    app(authType).request(ENV_PATH, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries }),
    });
  const relayWrites = () => mRelay.mock.calls.filter((c) => c[0].method === "PUT");
  const changeRows = () =>
    (mChanges.mock.calls[0]?.[0].data ?? []).map(
      (r: { appId: string; key: string; changeType: string }) => `${r.appId} ${r.changeType}:${r.key}`,
    );

  it.each([undefined, "panel", "session", "api_key"])(
    "a GET answer sent back unchanged changes nothing (authType %s)",
    async (authType) => {
      const read = await (await app(authType).request(ENV_PATH)).json();
      const res = await putEntries(read.entries, authType);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ entries: read.entries, changes: 0, needsRedeploy: false });
      expect(relayEnv).toEqual(STORED);
      expect(mChanges).not.toHaveBeenCalled();
      expect(mAudit).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["GET", () => app("session").request(ENV_PATH)],
    ["PUT", () => putEntries([{ key: "METRICS_API_TOKEN", value: null }], "session")],
  ])("%s hides a secret stored while the relay was being read", async (_method, call) => {
    storeSecretKeys();
    mRelay.mockImplementation(async () => {
      storeSecretKeys("METRICS_API_TOKEN");
      return { entries: STORED };
    });

    const res = await call();

    expect((await res.json()).entries).toContainEqual({
      key: "METRICS_API_TOKEN",
      value: null,
      sensitive: true,
      managed: true,
    });
  });

  it("hides nothing as managed for an app the panel has no row for", async () => {
    mAppFindUnique.mockResolvedValue(null);

    const res = await app("session").request(ENV_PATH);

    expect((await res.json()).entries[1]).toEqual({ key: "METRICS_API_TOKEN", value: SECRET_VALUE, sensitive: true });
  });

  it("refuses null for a key the relay does not have and writes nothing", async () => {
    const res = await putEntries([...STORED.slice(0, 1), { key: "NEW_KEY", value: null }]);

    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/^NEW_KEY: null keeps/);
    expect(mAppUpsert).not.toHaveBeenCalled();
    expect(relayWrites()).toEqual([]);
    expect(mChanges).not.toHaveBeenCalled();
    expect(mAudit).not.toHaveBeenCalled();
  });

  it("refuses an entry without a value and writes nothing", async () => {
    const res = await putEntries([{ key: "NODE_ENV" }]);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "key must be a string and value a string or null" });
    expect(mRelay).not.toHaveBeenCalled();
  });

  it("records a change of an empty stored value as an update", async () => {
    const res = await putEntries(
      STORED.map(({ key }) => ({ key, value: key === "EMPTY" ? "now-set" : null })),
      "session",
    );

    expect(res.status).toBe(200);
    expect(changeRows()).toEqual(["app-1 update:EMPTY"]);
  });

  it.each([
    ["the stored value", SECRET_VALUE],
    ["another value", "something-else"],
    ["an empty value", ""],
  ])("refuses %s as a string for a managed key, with the same answer and no write", async (_label, value) => {
    const res = await putEntries([STORED[0], { key: "METRICS_API_TOKEN", value }], "api_key");

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "bad_request",
      message:
        "METRICS_API_TOKEN is managed by an app secret: change it in the app secrets, and send null here to keep its line",
    });
    expect(mAppUpsert).not.toHaveBeenCalled();
    expect(relayWrites()).toEqual([]);
    expect(mChanges).not.toHaveBeenCalled();
  });

  it("keeps a managed line left out of the body, and builds the history from the resolved set", async () => {
    const res = await putEntries(
      [
        { key: "NODE_ENV", value: "staging" },
        { key: "NEW_KEY", value: "v" },
      ],
      "session",
    );

    expect(res.status).toBe(200);
    expect(relayEnv).toEqual([
      { key: "NODE_ENV", value: "staging" },
      { key: "NEW_KEY", value: "v" },
      { key: "METRICS_API_TOKEN", value: SECRET_VALUE },
    ]);
    const body = await res.json();
    expect(body.entries[2]).toEqual({ key: "METRICS_API_TOKEN", value: null, sensitive: true, managed: true });
    expect(body.changes).toBe(4);
    expect(changeRows()).toEqual([
      "app-1 update:NODE_ENV",
      "app-1 create:NEW_KEY",
      "app-1 delete:DB_PASSWORD",
      "app-1 delete:EMPTY",
    ]);
    expect(mAudit.mock.calls[0][2]).toBe(
      "4 key(s): update:NODE_ENV, create:NEW_KEY, delete:DB_PASSWORD, delete:EMPTY",
    );
  });

  it.each([
    ["api_key", "the stored value", "plain-password", ["update:DB_PASSWORD"]],
    ["api_key", "another value", "rotated", ["update:DB_PASSWORD"]],
    ["session", "the stored value", "plain-password", []],
    ["session", "another value", "rotated", ["update:DB_PASSWORD"]],
    ["panel", "the stored value", "plain-password", []],
    [undefined, "the stored value", "plain-password", []],
  ])("authType %s sending %s records %j", async (authType, _label, value, rows) => {
    const res = await putEntries(
      [{ key: "NODE_ENV", value: null }, { key: "DB_PASSWORD", value }, { key: "EMPTY", value: null }],
      authType as string | undefined,
    );

    expect(res.status).toBe(200);
    expect((await res.json()).changes).toBe(rows.length);
    expect(changeRows()).toEqual(rows.map((row) => `app-1 ${row}`));
    expect(relayEnv).toContainEqual({ key: "DB_PASSWORD", value });
    expect(relayEnv).toContainEqual({ key: "NODE_ENV", value: "production" });
  });
});
