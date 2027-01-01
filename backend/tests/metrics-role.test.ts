// A server whose relay only reports metrics (`relayRole` "metrics"): which
// routes and background jobs refuse it, what the shared relay call still asks
// for, and when the stored role changes. A new file because the route suites
// each fake one slice of the app; this one needs every route of createApp over
// one fake database, so that a route nobody classified here fails.
//
// No test reaches a network: `fetch` is a fake relay and SSH is a stub.
import dns from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "panel-token-must-be-16chars";

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    PORT: 3001,
    TRUSTED_RELAY_SERVER_IDS: [],
    NTFY_URL: "",
    NTFY_TOPIC: "",
    NTFY_TOKEN: "",
  },
  allowedGitHubLogins: [],
}));

/** What went over the connect-guarded transport, which a server with an owner needs. */
const guarded = vi.hoisted(() => [] as string[]);
vi.mock("../src/lib/guarded-fetch.js", () => ({
  guardedFetch: (url: string, init?: RequestInit) => {
    guarded.push(`${new URL(url).pathname} ${new Headers(init?.headers).get("authorization")}`);
    return globalThis.fetch(url, init);
  },
}));

vi.mock("../src/services/ssh-executor.js", async () => {
  const actual = await vi.importActual<typeof import("../src/services/ssh-executor.js")>(
    "../src/services/ssh-executor.js",
  );
  return {
    ...actual,
    // The compose-file check of the image update answers "no `build:`".
    executeSshCommand: vi.fn(async (opts: { command: string }) =>
      opts.command.includes("grep -qE") ? { exitCode: 1, finished: true } : { exitCode: 0, finished: true },
    ),
  };
});

vi.mock("../src/lib/prisma.js", () => {
  const model = () => ({
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  });
  return {
    prisma: {
      server: model(),
      app: model(),
      deploy: model(),
      scheduledDeploy: model(),
      appSecret: model(),
      envVarChange: model(),
      auditLog: model(),
      serverMetricSample: model(),
      serverAlertState: model(),
      $queryRaw: vi.fn(async () => []),
    },
  };
});

import { createApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { relayRequest } from "../src/lib/relay.js";
import { checkScheduled } from "../src/lib/scheduler.js";
import { recoverStuckDeploys } from "../src/lib/startup.js";
import { startMetricsSampler } from "../src/lib/metrics-sampler.js";
import { executeSshCommand } from "../src/services/ssh-executor.js";
import { activeInstalls } from "../src/services/active-installs.js";

const app = createApp("http://localhost:3000");

// ── The fake database ───────────────────────────────────────────────────────

type Row = Record<string, unknown>;

const serverRow = (overrides: Row = {}): Row => ({
  id: "srv-1",
  name: "box",
  host: "box.example.test",
  relayUrl: "https://relay.example.test",
  relayToken: "relay-token",
  sshKeyPath: null,
  hostKeySha256: null,
  relayMode: null,
  relayDir: null,
  relayComposeFile: null,
  userId: null,
  user: null,
  status: "online",
  alertsEnabled: true,
  alertUnreachable: true,
  relayRole: "full",
  platform: null,
  ...overrides,
});

let server: Row;
/** How many app rows the server has; the one named "web" is the one the routes find. */
let appCount: number;

/** The part of Prisma's `where` the server writes use: equality, `OR`, and `apps: { none: {} }`. */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR") return (value as Row[]).some((w) => matches(row, w));
    if (key === "apps") return appCount === 0;
    return row[key] === value;
  });
}

const appRow = () => ({ id: "app-1", serverId: "srv-1", name: "web", status: "healthy", tag: null, requiredEnvKeys: [] });
const deployRow = () => ({
  id: "dep-1",
  serverId: "srv-1",
  appId: "app-1",
  status: "running",
  log: null,
  createdAt: new Date(Date.now() - 60 * 60 * 1000),
  app: { name: "web", repoUrl: null, branch: "main" },
  server: { ...server },
});

const db = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;

function fakeDatabase() {
  for (const methods of Object.values(db).filter((m) => typeof m === "object")) {
    for (const fn of Object.values(methods)) fn.mockReset().mockResolvedValue(null);
    methods.findMany!.mockResolvedValue([]);
    methods.count!.mockResolvedValue(0);
    for (const write of ["updateMany", "deleteMany", "createMany"]) methods[write]!.mockResolvedValue({ count: 0 });
  }
  const s = db.server!;
  const found = async ({ where }: { where: Row }) => (matches(server, where) ? { ...server } : null);
  s.findUnique!.mockImplementation(found);
  s.findFirst!.mockImplementation(found);
  s.findMany!.mockImplementation(async () => [{ ...server, _count: { apps: appCount } }]);
  s.create!.mockImplementation(async ({ data }: { data: Row }) => serverRow({ ...data, id: "srv-new" }));
  s.update!.mockImplementation(async ({ data }: { data: Row }) => {
    for (const [key, value] of Object.entries(data)) if (value !== undefined) server[key] = value;
    return { ...server };
  });
  s.updateMany!.mockImplementation(async ({ where, data }: { where: Row; data: Row }) => {
    if (!matches(server, where)) return { count: 0 };
    Object.assign(server, data);
    return { count: 1 };
  });
  s.delete!.mockImplementation(async () => ({ ...server }));

  db.app!.findUnique!.mockImplementation(async () => appRow());
  db.app!.upsert!.mockImplementation(async () => appRow());
  db.app!.update!.mockImplementation(async () => appRow());
  db.app!.updateMany!.mockResolvedValue({ count: 1 });
  db.deploy!.create!.mockImplementation(async () => deployRow());
  db.deploy!.update!.mockImplementation(async () => deployRow());
  db.deploy!.updateMany!.mockResolvedValue({ count: 1 });
  db.deploy!.findUnique!.mockImplementation(async () => deployRow());
  db.deploy!.findFirst!.mockImplementation(async () => null);
  db.scheduledDeploy!.create!.mockImplementation(async ({ data }: { data: Row }) => ({ id: "sch-1", ...data }));
  db.scheduledDeploy!.findUnique!.mockImplementation(async () => ({ id: "sch-1", status: "pending", server }));
  db.scheduledDeploy!.update!.mockImplementation(async () => ({ id: "sch-1", appName: "web" }));
  db.auditLog!.create!.mockResolvedValue({});
}

// ── The fake relay ──────────────────────────────────────────────────────────

/** Every request to the relay, as `METHOD /path?query`. */
let asked: string[];
let health: Row | "down";
let healthStatus: number;
/** Runs while `/api/health` is being asked, before the answer. */
let whileAsked: (() => void) | undefined;

function fakeFetch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  // The registry lookup of the latest relay image: not the relay.
  if (url.hostname !== "relay.example.test") return Promise.resolve(new Response("", { status: 404 }));
  const method = init?.method ?? "GET";
  asked.push(`${method} ${url.pathname}${url.search}`);
  const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
  if (url.pathname === "/api/health") {
    whileAsked?.();
    return health === "down" ? json({}, 502) : json(health, healthStatus);
  }
  if (url.pathname === "/health" || url.pathname === "/api/system") return json({ status: "ok" });
  if (url.pathname === "/api/apps") return json({ apps: [] });
  if (url.pathname.endsWith("/env")) return json({ entries: [] });
  if (url.pathname.endsWith("/preflight")) return json({ passed: true, checks: [] });
  if (url.pathname.endsWith("/logs")) return json({ logs: "" });
  // Everything that changes something is refused at once, so that no
  // background work outlives its test.
  return json({ error: "refused" }, 404);
}

const DEVICE_PATHS = ["GET /health", "GET /api/health", "GET /api/system"];
const beyondDevicePaths = () => asked.filter((request) => !DEVICE_PATHS.includes(request));

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  fakeDatabase();
  server = serverRow();
  appCount = 1;
  asked = [];
  guarded.length = 0;
  healthStatus = 200;
  whileAsked = undefined;
  health = { status: "ok", version: "1.0.0", revision: "a".repeat(40), role: "full", platform: "linux" };
  activeInstalls.clear();
  vi.mocked(executeSshCommand).mockClear();
  vi.stubGlobal("fetch", fakeFetch);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await settle();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const call = async (method: string, url: string, body?: unknown) => {
  const res = await app.request(url, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  // Drained, so that a streamed route has finished and released its lock.
  const text = await res.text();
  await settle();
  let json: Row = {};
  try {
    json = JSON.parse(text) as Row;
  } catch {
    // An event stream.
  }
  return { status: res.status, body: json };
};

// ── Every route ─────────────────────────────────────────────────────────────

const ssh = { sshPassword: "pw" };
const inOneDay = () => new Date(Date.now() + 86_400_000).toISOString();
const target = { server: "srv-1", app: "web" };
const APPS = "/api/servers/:serverId/apps";
const appsUrl = "/api/servers/srv-1/apps";

interface RouteCase {
  /** `METHOD path` as the router registers it. */
  route: string;
  url: string;
  body?: () => unknown;
}

/** Refused for a device with 409 `metrics_only`. */
const REFUSED: RouteCase[] = [
  { route: `POST ${APPS}/:name/deploy`, url: `${appsUrl}/web/deploy`, body: () => ({}) },
  { route: `POST ${APPS}/bulk-deploy`, url: `${appsUrl}/bulk-deploy`, body: () => ({ apps: ["web"] }) },
  { route: `POST ${APPS}/:name/rollback`, url: `${appsUrl}/web/rollback`, body: () => ({}) },
  { route: `GET ${APPS}/:name/logs`, url: `${appsUrl}/web/logs` },
  { route: `GET ${APPS}/:name/preflight`, url: `${appsUrl}/web/preflight` },
  { route: `GET ${APPS}/:name/env`, url: `${appsUrl}/web/env` },
  { route: `PUT ${APPS}/:name/env`, url: `${appsUrl}/web/env`, body: () => ({ entries: [{ key: "A", value: "1" }] }) },
  { route: `GET ${APPS}/:name/env/history`, url: `${appsUrl}/web/env/history` },
  { route: `GET ${APPS}/:name/secrets`, url: `${appsUrl}/web/secrets` },
  { route: `PUT ${APPS}/:name/secrets/:key`, url: `${appsUrl}/web/secrets/A`, body: () => ({ value: "1" }) },
  { route: `DELETE ${APPS}/:name/secrets/:key`, url: `${appsUrl}/web/secrets/A` },
  { route: `PUT ${APPS}/:name/required-env-keys`, url: `${appsUrl}/web/required-env-keys`, body: () => ({ keys: ["A"] }) },
  { route: `PATCH ${APPS}/:name/tag`, url: `${appsUrl}/web/tag`, body: () => ({ tag: null }) },
  { route: `PATCH ${APPS}/:name/live-url`, url: `${appsUrl}/web/live-url`, body: () => ({ liveUrl: "" }) },
  { route: `DELETE ${APPS}/:name`, url: `${appsUrl}/web` },
  { route: `GET ${APPS}/:name/deploys/:deployId`, url: `${appsUrl}/web/deploys/dep-1` },
  { route: "POST /api/servers/:serverId/sync", url: "/api/servers/srv-1/sync" },
  { route: "POST /api/servers/:id/install-relay", url: "/api/servers/srv-1/install-relay", body: () => ssh },
  { route: "POST /api/servers/:id/update-relay-image", url: "/api/servers/srv-1/update-relay-image", body: () => ssh },
  { route: "POST /api/servers/:id/relay-self-update", url: "/api/servers/srv-1/relay-self-update" },
  { route: "POST /api/servers/probe-vps", url: "/api/servers/probe-vps", body: () => ({ host: "box.example.test", ...ssh }) },
  { route: "POST /api/v1/deploy", url: "/api/v1/deploy", body: () => target },
  { route: "POST /api/v1/rollback", url: "/api/v1/rollback", body: () => target },
  { route: "GET /api/v1/logs", url: "/api/v1/logs?server=srv-1&app=web" },
  { route: "POST /api/v1/preflight", url: "/api/v1/preflight", body: () => target },
  { route: "POST /api/scheduled", url: "/api/scheduled", body: () => ({ ...target, scheduledFor: inOneDay() }) },
];

/** Keeps working for a device, without SSH and with health and system values only. */
const OPEN: RouteCase[] = [
  { route: "GET /api/servers", url: "/api/servers" },
  { route: "POST /api/servers", url: "/api/servers", body: () => ({ name: "other", host: "other.example.test" }) },
  { route: "GET /api/servers/:id", url: "/api/servers/srv-1" },
  { route: "PATCH /api/servers/:id", url: "/api/servers/srv-1", body: () => ({ name: "renamed" }) },
  { route: "DELETE /api/servers/:id", url: "/api/servers/srv-1" },
  { route: "POST /api/servers/:id/test", url: "/api/servers/srv-1/test" },
  { route: "GET /api/servers/:id/relay-status", url: "/api/servers/srv-1/relay-status" },
  { route: "GET /api/servers/:id/system", url: "/api/servers/srv-1/system" },
  { route: "GET /api/servers/:id/metrics", url: "/api/servers/srv-1/metrics?range=24h" },
  { route: `GET ${APPS}`, url: appsUrl },
  { route: `GET ${APPS}/upstream`, url: `${appsUrl}/upstream` },
  { route: "GET /api/v1/servers", url: "/api/v1/servers" },
  { route: "GET /api/v1/apps", url: "/api/v1/apps" },
  { route: "GET /api/v1/deploys", url: "/api/v1/deploys" },
  { route: "GET /api/v1/deploy/:id", url: "/api/v1/deploy/dep-1" },
  { route: "GET /api/scheduled", url: "/api/scheduled" },
  { route: "DELETE /api/scheduled/:id", url: "/api/scheduled/sch-1" },
];

/** Sets up a new server, so it has no stored role to guard; its own test is below. */
const FIRST_INSTALL = "POST /api/servers/install-relay";

describe("a device through every route", () => {
  it("has every server, v1 and scheduled route classified here", () => {
    const registered = app.routes
      .filter((r) => r.method !== "ALL" && /^\/api\/(servers|v1|scheduled)(\/|$)/.test(r.path))
      .map((r) => `${r.method} ${r.path.replace(/(?<=.)\/$/, "")}`);
    expect([...new Set(registered)].sort()).toEqual([...REFUSED, ...OPEN].map((c) => c.route).concat(FIRST_INSTALL).sort());
  });

  const method = (c: RouteCase) => c.route.split(" ")[0]!;

  it.each(REFUSED)("$route is refused, before a relay call, SSH or a row", async (c) => {
    server = serverRow({ relayRole: "metrics" });
    const res = await call(method(c), c.url, c.body?.());
    expect([res.status, res.body.error]).toEqual([409, "metrics_only"]);
    expect(res.body.message).toContain("only reports metrics");
    expect(asked).toEqual([]);
    expect(executeSshCommand).not.toHaveBeenCalled();
    for (const write of [db.deploy!.create, db.app!.create, db.app!.upsert, db.app!.update, db.scheduledDeploy!.create]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  // The control for the rows above: the role alone refuses them.
  it.each(REFUSED)("$route is not refused for a full server", async (c) => {
    const res = await call(method(c), c.url, c.body?.());
    expect(res.body.error).not.toBe("metrics_only");
    expect([401, 403]).not.toContain(res.status);
  });

  it.each(OPEN)("$route keeps working", async (c) => {
    server = serverRow({ relayRole: "metrics" });
    const res = await call(method(c), c.url, c.body?.());
    expect(res.body.error).not.toBe("metrics_only");
    expect(res.status).toBeLessThan(500);
    expect([401, 403]).not.toContain(res.status);
    expect(beyondDevicePaths()).toEqual([]);
    expect(executeSshCommand).not.toHaveBeenCalled();
  });

  it("refuses a first install on a device's host before SSH, as on any registered host", async () => {
    server = serverRow({ relayRole: "metrics" });
    const res = await call("POST", "/api/servers/install-relay", { name: "n", host: "box.example.test", ...ssh });
    expect([res.status, res.body.error]).toEqual([409, "conflict"]);
    expect(executeSshCommand).not.toHaveBeenCalled();
  });
});

// ── Background jobs ─────────────────────────────────────────────────────────

describe("a device in the background jobs", () => {
  const due = () => [{ id: "sch-1", serverId: "srv-1", appName: "web", force: false, server: { ...server } }];

  it("cancels a scheduled deploy of a device without a row or a relay call", async () => {
    server = serverRow({ relayRole: "metrics" });
    db.scheduledDeploy!.findMany!.mockResolvedValue(due());
    await checkScheduled();
    await settle();
    expect(db.scheduledDeploy!.update!.mock.calls.map((c) => c[0].data)).toEqual([{ status: "cancelled" }]);
    expect(db.app!.upsert).not.toHaveBeenCalled();
    expect(db.deploy!.create).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    expect(db.auditLog!.create!.mock.calls.map((c) => c[0].data.detail)).toEqual([
      expect.stringContaining("metrics_only"),
    ]);
  });

  it("runs the scheduled deploy of a full server", async () => {
    db.scheduledDeploy!.findMany!.mockResolvedValue(due());
    await checkScheduled();
    await settle();
    expect(db.deploy!.create).toHaveBeenCalledOnce();
    expect(asked).toContain("GET /api/apps/web/env");
  });

  it("recovers a stuck deploy of a device without asking its relay for the app", async () => {
    server = serverRow({ relayRole: "metrics" });
    db.deploy!.findMany!.mockImplementation(async ({ where }: { where: { status: unknown } }) =>
      where.status === "running" ? [deployRow()] : []);
    await recoverStuckDeploys();
    expect(beyondDevicePaths()).toEqual([]);
    const [[write]] = db.deploy!.updateMany!.mock.calls as [[{ data: { status: string; log: string } }]];
    expect(write.data.status).toBe("interrupted");
    expect(write.data.log).toContain("check failed: metrics_only");
  });
});

// ── The shared relay call ───────────────────────────────────────────────────

describe("relayRequest", () => {
  it.each([
    "/api/apps",
    "/api/apps/web/env",
    "/api/apps/web/deploy",
    "/api/self-update",
    "/api/system?all=1",
    "/api/health/",
    "/api/health/../apps",
    "/mcp",
  ])("does not ask a device for %s", async (path) => {
    server = serverRow({ relayRole: "metrics" });
    await expect(relayRequest({ serverId: "srv-1", path })).rejects.toMatchObject({
      name: "RelayError",
      status: 409,
      message: "metrics_only",
    });
    expect(asked).toEqual([]);
  });

  it.each([
    { role: "metrics", path: "/health" },
    { role: "metrics", path: "/api/health" },
    { role: "metrics", path: "/api/system" },
    { role: "full", path: "/api/apps" },
    { role: null, path: "/api/apps" },
  ])("asks a server with role $role for $path", async ({ role, path }) => {
    server = serverRow({ relayRole: role });
    await relayRequest({ serverId: "srv-1", path });
    expect(asked).toEqual([`GET ${path}`]);
  });
});

// ── Detection ───────────────────────────────────────────────────────────────

describe("the stored role after a connection test", () => {
  interface Case {
    name: string;
    stored: Row;
    apps: number;
    reported: Row;
    /** The server points at another relay by the time this one answers. */
    moves?: boolean;
    after: { relayRole: string | null; platform: string | null; alertUnreachable: boolean };
    mismatch?: { stored: string | null; reported: string };
  }
  const unknown = { relayRole: null, platform: null, alertUnreachable: true };
  const full = { relayRole: "full", platform: "linux", alertUnreachable: true };
  const device = { relayRole: "metrics", platform: "darwin", alertUnreachable: false };
  const says = (role: unknown, platform: unknown = "darwin") => ({ status: "ok", role, platform });

  it.each<Case>([
    { name: "not known, reports full", stored: unknown, apps: 1, reported: says("full"), after: { ...unknown, relayRole: "full", platform: "darwin" } },
    { name: "not known without apps, reports metrics", stored: unknown, apps: 0, reported: says("metrics"), after: device },
    { name: "not known with apps, reports metrics", stored: unknown, apps: 1, reported: says("metrics"), after: unknown, mismatch: { stored: null, reported: "metrics" } },
    { name: "full without apps, reports metrics", stored: full, apps: 0, reported: says("metrics"), after: device },
    { name: "full with apps, reports metrics", stored: full, apps: 1, reported: says("metrics"), after: full, mismatch: { stored: "full", reported: "metrics" } },
    { name: "full, reports full with another platform", stored: full, apps: 1, reported: says("full"), after: { ...full, platform: "darwin" } },
    { name: "metrics without apps, reports full", stored: device, apps: 0, reported: says("full", "linux"), after: device, mismatch: { stored: "metrics", reported: "full" } },
    { name: "metrics with the alert turned on again, reports metrics", stored: { ...device, alertUnreachable: true }, apps: 0, reported: says("metrics", "linux"), after: { ...device, platform: "linux", alertUnreachable: true } },
    { name: "a platform that is not Node's", stored: full, apps: 1, reported: says("full", "Linux"), after: { ...full, platform: null } },
    { name: "a platform that is no text", stored: full, apps: 1, reported: says("full", ["linux"]), after: { ...full, platform: null } },
    { name: "no platform", stored: full, apps: 1, reported: { status: "ok", role: "full" }, after: { ...full, platform: null } },
    { name: "an older relay without a role", stored: full, apps: 0, reported: { status: "ok", platform: "darwin" }, after: full },
    { name: "an unknown role", stored: unknown, apps: 0, reported: says("builder"), after: unknown },
    { name: "moved: not known, reports full", stored: unknown, apps: 1, reported: says("full"), moves: true, after: unknown, mismatch: { stored: null, reported: "full" } },
    { name: "moved: not known without apps, reports metrics", stored: unknown, apps: 0, reported: says("metrics"), moves: true, after: unknown, mismatch: { stored: null, reported: "metrics" } },
    { name: "moved: full, reports full with another platform", stored: full, apps: 1, reported: says("full"), moves: true, after: full },
  ])("$name", async ({ stored, apps, reported, moves, after, mismatch }) => {
    server = serverRow(stored);
    appCount = apps;
    health = reported;
    if (moves) whileAsked = () => void (server.relayUrl = "https://other.example.test");
    const res = await call("POST", "/api/servers/srv-1/test");
    expect(res.body.status).toBe("online");
    expect(res.body.roleMismatch).toEqual(mismatch);
    expect({ relayRole: server.relayRole, platform: server.platform, alertUnreachable: server.alertUnreachable }).toEqual(after);
  });

  it("reads no role from the public health answer of a server without a token", async () => {
    server = serverRow({ relayToken: null, relayRole: null });
    appCount = 0;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(says("metrics"))));
    const res = await call("POST", "/api/servers/srv-1/test");
    expect(res.body.status).toBe("online");
    expect([server.relayRole, server.platform]).toEqual([null, null]);
  });
});

describe("the role the sampler asks for", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const healthRequests = () => asked.filter((request) => request === "GET /api/health").length;
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      await settle();
    }
  };
  const start = async () => {
    startMetricsSampler();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
  };

  it("is asked again only after an hour while it stays not known", async () => {
    server = serverRow({ relayRole: null });
    health = { status: "ok" }; // an older relay
    await start();
    expect(healthRequests()).toBe(1);
    await minutes(59);
    expect(healthRequests()).toBe(1);
    await minutes(1);
    expect(healthRequests()).toBe(2);
    expect(asked.filter((request) => request === "GET /api/system")).toHaveLength(61);
  });

  it("is asked over the connect-guarded transport, with the token, for a server with an owner", async () => {
    server = serverRow({ relayRole: null, userId: "user-a" });
    vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "203.0.113.7", family: 4 }] as never);
    await start();
    expect(guarded).toEqual(["/api/system Bearer relay-token", "/api/health Bearer relay-token"]);
    expect(server.relayRole).toBe("full");
  });

  it("is not stored from an answer that is not 2xx", async () => {
    server = serverRow({ relayRole: null });
    appCount = 0;
    health = { status: "ok", role: "metrics", platform: "win32" };
    healthStatus = 503;
    await start();
    expect(healthRequests()).toBe(1);
    expect([server.relayRole, server.platform]).toEqual([null, null]);
  });

  it("is stored and not asked for again", async () => {
    server = serverRow({ relayRole: null });
    appCount = 0;
    health = { status: "ok", role: "metrics", platform: "win32" };
    await start();
    expect([server.relayRole, server.platform, server.alertUnreachable]).toEqual(["metrics", "win32", false]);
    await minutes(120);
    expect(healthRequests()).toBe(1);
  });

  it.each<{ name: string; row: Row; system?: number }>([
    { name: "a full server", row: { relayRole: "full" } },
    { name: "a device", row: { relayRole: "metrics" } },
    { name: "a server without a token", row: { relayRole: null, relayToken: null } },
    { name: "a relay that does not answer the sample", row: { relayRole: null }, system: 502 },
  ])("is not asked for $name", async ({ row, system }) => {
    server = serverRow(row);
    if (system) {
      vi.stubGlobal("fetch", async (url: string) => {
        asked.push(`GET ${new URL(url).pathname}`);
        return new Response("", { status: system });
      });
    }
    await start();
    await minutes(2);
    expect(healthRequests()).toBe(0);
    expect(asked.length).toBeGreaterThan(0);
  });
});

// ── PATCH ───────────────────────────────────────────────────────────────────

describe("PATCH of a device", () => {
  const back = "relayRole: metrics -> full";
  it.each<{ name: string; role: string | null; body: Row; after: boolean; detail: string[] }>([
    { name: "a device made full raises the alert again", role: "metrics", body: { relayRole: "full" }, after: true, detail: [`alertUnreachable: on, ${back}`] },
    { name: "a device made full with the alert off keeps it off", role: "metrics", body: { relayRole: "full", alertUnreachable: false }, after: false, detail: [back] },
    { name: "a device that stays one keeps it off", role: "metrics", body: { name: "renamed" }, after: false, detail: [] },
    { name: "a full server keeps it off", role: "full", body: { relayRole: "full" }, after: false, detail: [] },
    { name: "a server with no stored role keeps it off", role: null, body: { relayRole: "full" }, after: false, detail: ["relayRole: unknown -> full"] },
  ])("$name", async ({ role, body, after, detail }) => {
    server = serverRow({ relayRole: role, alertUnreachable: false });
    const res = await call("PATCH", "/api/servers/srv-1", body);
    expect(res.status).toBe(200);
    expect((res.body.server as Row).alertUnreachable).toBe(after);
    const recorded = db.auditLog!.create!.mock.calls.map((c) => c[0].data.detail).filter((d) => d.includes("relayRole"));
    expect(recorded).toEqual(detail);
  });

  it.each([{ relayRole: "metrics" }, { relayRole: null }])("does not take %o", async (body) => {
    server = serverRow({ relayRole: "full" });
    const res = await call("PATCH", "/api/servers/srv-1", body);
    expect(res.status).toBe(400);
    expect(db.server!.update).not.toHaveBeenCalled();
  });

  it.each<{ name: string; body: Row; forgets: unknown }>([
    { name: "the unreachable alert off", body: { alertUnreachable: false }, forgets: { deleteMany: { kind: "unreachable" } } },
    { name: "the unreachable alert on", body: { alertUnreachable: true }, forgets: undefined },
    { name: "all alerts off", body: { alertsEnabled: false, alertUnreachable: false }, forgets: { deleteMany: {} } },
  ])("turning $name forgets the matching open problems", async ({ body, forgets }) => {
    const res = await call("PATCH", "/api/servers/srv-1", body);
    expect(res.status).toBe(200);
    expect(db.server!.update!.mock.calls[0]![0].data.alertStates).toEqual(forgets);
  });
});
