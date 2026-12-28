import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    scheduledDeploy: {
      findMany: vi.fn(),
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock("../src/lib/audit.js", () => ({
  audit: vi.fn(),
  getActor: vi.fn().mockReturnValue("panel"),
  getActorUserId: vi.fn().mockReturnValue(null),
}));

import { Prisma } from "@prisma/client";
import { prisma } from "../src/lib/prisma.js";
import { audit } from "../src/lib/audit.js";
import { scheduledRouter } from "../src/routes/scheduled.js";
import { Hono } from "hono";
import { serverStore, type StoredServer } from "./helpers/server-store.js";

type ActorVars = {
  Variables: {
    userId?: string;
    isAdmin?: boolean;
  };
};

const mServer = prisma.server as unknown as {
  findFirst: ReturnType<typeof vi.fn>;
  findMany: ReturnType<typeof vi.fn>;
};
const mScheduled = prisma.scheduledDeploy as unknown as {
  findMany: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  findUnique: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};

function appFor(actor: { userId: string | null; isAdmin: boolean }) {
  const app = new Hono<ActorVars>();
  app.use("/*", async (c, next) => {
    if (actor.userId) c.set("userId", actor.userId);
    c.set("isAdmin", actor.isAdmin);
    await next();
  });
  app.route("/", scheduledRouter as any);
  return app;
}

const ownedServer = {
  id: "srv-a",
  userId: "user-a",
  name: "my-server",
};

/** Puts `rows`, in this order, behind the server lookups. */
function useServers(...rows: StoredServer[]) {
  const store = serverStore(rows);
  mServer.findFirst.mockImplementation(store.findFirst);
  mServer.findMany.mockImplementation(store.findMany);
}

const futureDate = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const pastDate = new Date(Date.now() - 60 * 60 * 1000).toISOString();

// ── POST / — create ────────────────────────────────────────────────────────

describe("scheduled POST / — create", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("owned server + valid future date: creates row scoped to the actor's own server (ownership)", async () => {
    useServers(ownedServer);
    mScheduled.create.mockResolvedValue({
      id: "sched-1",
      serverId: "srv-a",
      appName: "my-app",
      scheduledFor: new Date(futureDate),
      force: false,
      status: "pending",
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app", scheduledFor: futureDate }),
    });

    expect(res.status).toBe(201);

    expect(mScheduled.create).toHaveBeenCalledOnce();
    const createData = mScheduled.create.mock.calls[0][0].data;
    // OWNERSHIP: the created row's serverId is the id of the server that
    // belongs to the acting actor (userId "user-a").
    expect(createData.serverId).toBe(ownedServer.id);
    expect(createData.appName).toBe("my-app");
    expect(createData.scheduledFor).toEqual(new Date(futureDate));
    expect(createData.force).toBe(false);

    expect(audit).toHaveBeenCalledWith(
      "schedule.create",
      "my-app on my-server",
      expect.stringContaining(new Date(futureDate).toISOString()),
      "panel",
      null,
    );
  });

  it("admin actor: can schedule on a server owned by a different user", async () => {
    mServer.findFirst.mockResolvedValue({ ...ownedServer, userId: "user-b" });
    mScheduled.create.mockResolvedValue({
      id: "sched-2",
      serverId: "srv-a",
      appName: "my-app",
      scheduledFor: new Date(futureDate),
      force: false,
      status: "pending",
    });

    const res = await appFor({ userId: null, isAdmin: true }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app", scheduledFor: futureDate }),
    });

    expect(res.status).toBe(201);
    expect(mScheduled.create).toHaveBeenCalledOnce();
  });

  it("non-owned server: 404, no row created", async () => {
    useServers({ ...ownedServer, userId: "user-b" });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app", scheduledFor: futureDate }),
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it("server not found: 404, no row created", async () => {
    mServer.findFirst.mockResolvedValue(null);
    mServer.findMany.mockResolvedValue([]);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "no-such-server", app: "my-app", scheduledFor: futureDate }),
    });

    expect(res.status).toBe(404);
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it("missing scheduledFor: 400, no server lookup or row created", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("bad_request");
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it("malformed scheduledFor (unparseable date): 400, no row created", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app", scheduledFor: "not-a-date" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("bad_request");
    expect(body.message).toBe("scheduledFor must be a future date");
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it("past scheduledFor: 400, no row created", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my-app", scheduledFor: pastDate }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("scheduledFor must be a future date");
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  // The scheduler later puts appName into an app row path
  // (`/home/deploy/apps/${appName}`) and into streamDeploy's relay deploy
  // call, so a name the v1 routes would reject must never be stored.
  it.each(["../x", "a/b"])("invalid app name %j: 400 invalid_app_name, no server lookup or row created", async (app) => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app, scheduledFor: futureDate }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_app_name");
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it("empty app name: 400, no row created", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "", scheduledFor: futureDate }),
    });

    expect(res.status).toBe(400);
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  // A non-string `app` must fail the presence check, not reach the name
  // regex (which coerces 123 to "123" and accepts it) and then Prisma,
  // which would 500 on a non-string appName.
  it("non-string app (123): 400 bad_request, no server lookup or row created", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: 123, scheduledFor: futureDate }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("bad_request");
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it("valid app name containing a dot: creates the row", async () => {
    mServer.findFirst.mockResolvedValue(ownedServer);
    mScheduled.create.mockResolvedValue({
      id: "sched-3",
      serverId: "srv-a",
      appName: "my.app",
      scheduledFor: new Date(futureDate),
      force: false,
      status: "pending",
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "my-server", app: "my.app", scheduledFor: futureDate }),
    });

    expect(res.status).toBe(201);
    expect(mScheduled.create).toHaveBeenCalledOnce();
    expect(mScheduled.create.mock.calls[0][0].data.appName).toBe("my.app");
  });
});

// ── POST / — server identifier ───────────────────────────────────────────────

describe("scheduled POST / — server identifier", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mScheduled.create.mockResolvedValue({ id: "sched-1" });
  });

  const userA = { userId: "user-a", isAdmin: false };
  const userB = { userId: "user-b", isAdmin: false };
  const admin = { userId: null, isAdmin: true };
  const mine = { id: "srv-a", name: "prod", userId: "user-a" };
  const theirs = { id: "srv-b", name: "prod", userId: "user-b" };

  const schedule = async (actor: Parameters<typeof appFor>[0], override: Record<string, unknown>) =>
    appFor(actor).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "prod", app: "my-app", scheduledFor: futureDate, ...override }),
    });

  it.each<[string, StoredServer[], typeof userA | typeof admin, string, string | number]>([
    ["own row first: user-a", [mine, theirs], userA, "prod", "srv-a"],
    ["own row last: user-a", [theirs, mine], userA, "prod", "srv-a"],
    ["own row first: user-b", [theirs, mine], userB, "prod", "srv-b"],
    ["own row last: user-b", [mine, theirs], userB, "prod", "srv-b"],
    ["admin, shared name", [mine, theirs], admin, "prod", 409],
    ["admin, by id", [mine, theirs], admin, "srv-b", "srv-b"],
  ])("%s", async (_case, rows, actor, server, expected) => {
    useServers(...rows);

    const res = await schedule(actor, { server });

    if (typeof expected === "number") {
      expect(res.status).toBe(expected);
      expect(((await res.json()) as { error: string }).error).toBe("ambiguous_server");
      expect(mScheduled.create).not.toHaveBeenCalled();
    } else {
      expect(res.status).toBe(201);
      expect(mScheduled.create.mock.calls[0][0].data.serverId).toBe(expected);
    }
  });

  it.each([
    ["name", "theirs", "nobodys"],
    ["id", "srv-b", "srv-z"],
  ])("a foreign server and a missing one get the same 404, by %s", async (_by, foreign, missing) => {
    useServers({ ...theirs, name: "theirs" });

    const answers = [];
    for (const server of [foreign, missing]) {
      const res = await schedule(userA, { server });
      answers.push({ status: res.status, body: (await res.text()).replace(server, "<server>") });
    }

    expect(answers[0].status).toBe(404);
    expect(answers[0]).toEqual(answers[1]);
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it.each<[Record<string, unknown>, string]>([
    [{ server: { startsWith: "srv-" } }, "server and app must be strings"],
    [{ server: { equals: "nobodys" } }, "server and app must be strings"],
    [{ server: ["srv-a"] }, "server and app must be strings"],
    [{ server: 7 }, "server and app must be strings"],
    [{ server: "s".repeat(256) }, "server and app must be at most 255 characters"],
    [{ scheduledFor: Date.parse(futureDate) }, "scheduledFor must be a string"],
    [{ force: "true" }, "force must be a boolean"],
  ])("%j: 400 before any server lookup, no row created", async (override, message) => {
    useServers(mine);

    const res = await schedule(userA, override);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message });
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mServer.findMany).not.toHaveBeenCalled();
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["number", 42],
    ["string", "prod"],
    ["array", ["prod"]],
    ["boolean true", true],
    ["boolean false", false],
  ])("POST / with a %s body: 400 before any server lookup, no row created", async (_shape, body) => {
    useServers(mine);

    const res = await appFor(userA).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request", message: "Request body must be a JSON object" });
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mServer.findMany).not.toHaveBeenCalled();
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it.each<[string, string]>([
    ["a NUL character", "bad\u0000name"],
    ["a lone high surrogate at the end", "\ud800"],
    ["a lone low surrogate", "\udc00"],
    ["a high surrogate before an ordinary character", "\ud800x"],
    ["a lone high surrogate at the top of the range", "\udbff"],
    ["an unpaired surrogate after an ordinary character", "x\udc00"],
    ["an unpaired surrogate between two pairs", "\u{1F680}\ud800\u{1F680}"],
  ])("POST /: a server value with %s answers 404 like an unknown server, without a lookup", async (_case, server) => {
    useServers(mine);

    const res = await schedule(userA, { server });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", message: `Server "${server}" not found` });
    expect(mServer.findFirst).not.toHaveBeenCalled();
    expect(mServer.findMany).not.toHaveBeenCalled();
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it("POST /: a normal unknown server name still runs the lookup and answers 404", async () => {
    useServers(mine);

    const res = await schedule(userA, { server: "nobodys" });

    expect(res.status).toBe(404);
    expect(mServer.findFirst).toHaveBeenCalled();
    expect(mScheduled.create).not.toHaveBeenCalled();
  });
});

// ── GET / — ownership filtering ──────────────────────────────────────────────

describe("scheduled GET / — ownership filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("admin actor: no server filter", async () => {
    mScheduled.findMany.mockResolvedValue([]);
    await appFor({ userId: null, isAdmin: true }).request("/");
    const where = mScheduled.findMany.mock.calls[0][0].where;
    expect(where.server).toBeUndefined();
  });

  it("non-admin actor: filtered through server ownership", async () => {
    mScheduled.findMany.mockResolvedValue([]);
    await appFor({ userId: "user-a", isAdmin: false }).request("/");
    const where = mScheduled.findMany.mock.calls[0][0].where;
    expect(where.server).toEqual({ userId: "user-a" });
  });
});

// ── DELETE /:id — cancel ─────────────────────────────────────────────────────

describe("scheduled DELETE /:id — cancel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("success: cancels a pending schedule owned by the actor", async () => {
    mScheduled.findUnique.mockResolvedValue({
      id: "sched-1",
      status: "pending",
      appName: "my-app",
      server: { userId: "user-a" },
    });
    mScheduled.update.mockResolvedValue({ id: "sched-1", appName: "my-app", status: "cancelled" });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/sched-1", { method: "DELETE" });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { cancelled: boolean };
    expect(body.cancelled).toBe(true);
    expect(mScheduled.update).toHaveBeenCalledWith({
      where: { id: "sched-1", status: "pending" },
      data: { status: "cancelled" },
    });
    expect(audit).toHaveBeenCalledWith("schedule.cancel", "my-app", undefined, "panel", null);
  });

  it("not found (no such row): 404, update not called", async () => {
    mScheduled.findUnique.mockResolvedValue(null);

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/no-such-id", { method: "DELETE" });

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not_found");
    expect(body.message).toBe("Scheduled deploy not found or already triggered");
    expect(mScheduled.update).not.toHaveBeenCalled();
  });

  it("already triggered (status !== pending): 404, update not called", async () => {
    mScheduled.findUnique.mockResolvedValue({
      id: "sched-1",
      status: "triggered",
      appName: "my-app",
      server: { userId: "user-a" },
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/sched-1", { method: "DELETE" });

    expect(res.status).toBe(404);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Scheduled deploy not found or already triggered");
    expect(mScheduled.update).not.toHaveBeenCalled();
  });

  it("non-owned schedule (foreign server): 404, update not called", async () => {
    mScheduled.findUnique.mockResolvedValue({
      id: "sched-1",
      status: "pending",
      appName: "my-app",
      server: { userId: "user-b" },
    });

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/sched-1", { method: "DELETE" });

    expect(res.status).toBe(404);
    expect(mScheduled.update).not.toHaveBeenCalled();
  });

  it("update races (row changed between findUnique and update, e.g. already triggered by the scheduler): P2025 -> 404", async () => {
    mScheduled.findUnique.mockResolvedValue({
      id: "sched-1",
      status: "pending",
      appName: "my-app",
      server: { userId: "user-a" },
    });
    // A genuine race — the `where: { id, status: "pending" }` update matches no
    // row because the scheduler already flipped status — surfaces from Prisma as
    // P2025 ("record to update not found"), which stays a benign 404.
    mScheduled.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Record to update not found.", {
        code: "P2025",
        clientVersion: "5.22.0",
      }),
    );

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/sched-1", { method: "DELETE" });

    expect(res.status).toBe(404);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Scheduled deploy not found or already triggered");
  });

  it("a real DB/infra error (non-P2025) on cancel is NOT masked as 404 — surfaces as 500", async () => {
    // The catch used to be unconditional, so a dropped connection during the
    // cancel update was reported identically to "already triggered" (404),
    // hiding a real failure. Only a genuine P2025 maps to 404; anything else
    // must rethrow and surface as a 500.
    mScheduled.findUnique.mockResolvedValue({
      id: "sched-1",
      status: "pending",
      appName: "my-app",
      server: { userId: "user-a" },
    });
    mScheduled.update.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:5432"));

    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/sched-1", { method: "DELETE" });

    expect(res.status).toBe(500);
    expect(res.status).not.toBe(404);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("scheduled — residual edge coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("POST / with a malformed JSON body falls back to {} and returns 400 (create NOT called)", async () => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{ not valid json",
    });

    expect(res.status).toBe(400);
    expect(mScheduled.create).not.toHaveBeenCalled();
  });

  it("GET /?status=all drops the status filter (admin: no server filter either)", async () => {
    mScheduled.findMany.mockResolvedValue([]);

    // admin isolates the status ternary: status=all -> where has no `status`,
    // and isAdmin skips the server-ownership filter -> where is {}.
    await appFor({ userId: "admin-1", isAdmin: true }).request("/?status=all");

    const where = mScheduled.findMany.mock.calls[0][0].where;
    expect(where).not.toHaveProperty("status");
    expect(where).not.toHaveProperty("server");
  });

  it("GET / with a custom status filters by that exact status", async () => {
    mScheduled.findMany.mockResolvedValue([]);

    await appFor({ userId: "admin-1", isAdmin: true }).request("/?status=cancelled");

    const where = mScheduled.findMany.mock.calls[0][0].where;
    expect(where.status).toBe("cancelled");
  });
});

describe("scheduled filter and id with a NUL character", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["GET", "/?status=a%00", 400, { error: "bad_request", message: "status must not contain a NUL character or an unpaired surrogate" }],
    ["DELETE", "/a%00", 404, { error: "not_found", message: "Scheduled deploy not found or already triggered" }],
  ])("%s %s: %i without a lookup", async (method, path, status, body) => {
    const res = await appFor({ userId: "user-a", isAdmin: false }).request(path, { method });

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    for (const call of Object.values(mScheduled)) expect(call).not.toHaveBeenCalled();
  });
});
