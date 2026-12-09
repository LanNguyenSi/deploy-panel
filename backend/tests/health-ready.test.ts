/**
 * Readiness probe: GET /api/health/ready (backend/src/routes/health.ts).
 *
 * /api/health stays the liveness probe (process is up, no database); the new
 * route runs one trivial query and answers 200 {status:"ready"} or
 * 503 {status:"not_ready"}. It is public, so it is bounded: concurrent
 * requests share one in-flight query and a query older than the timeout is
 * not awaited again. Timeouts run on fake timers, no case waits in real time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const queryRaw = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    $queryRaw: queryRaw,
    server: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    apiKey: { findUnique: vi.fn(), update: vi.fn() },
    user: { upsert: vi.fn() },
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

import { Hono } from "hono";
import { createApp } from "../src/app.js";
import { READY_TIMEOUT_MS, createHealthRouter } from "../src/routes/health.js";

const SECRET_MESSAGE = "connect ECONNREFUSED postgres://panel:hunter2@db.internal:5432/panel";

function routerApp(timeoutMs?: number) {
  const app = new Hono();
  app.route("/api/health", createHealthRouter({ timeoutMs }));
  return app;
}

/** A query whose settlement the test controls. */
function deferredQuery() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  queryRaw.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GET /api/health/ready", () => {
  it("answers 200 {status:ready} without auth when the query resolves", async () => {
    queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    const res = await createApp("http://localhost:3000").request("/api/health/ready");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready" });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("answers 503 {status:not_ready} without error text when the query rejects", async () => {
    queryRaw.mockRejectedValue(new Error(SECRET_MESSAGE));
    const res = await createApp("http://localhost:3000").request("/api/health/ready");
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: "not_ready" });
    expect(text).not.toContain("ECONNREFUSED");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("db.internal");
  });

  it("answers 503 when the query does not settle within the injected timeout", async () => {
    vi.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => {}));
    const pending = routerApp(50).request("/api/health/ready");
    await vi.advanceTimersByTimeAsync(50);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not_ready" });
  });

  it("uses a 2 s default timeout", async () => {
    expect(READY_TIMEOUT_MS).toBe(2000);
    vi.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => {}));
    const app = new Hono();
    app.route("/api/health", createHealthRouter());
    let settled = false;
    const pending = Promise.resolve(app.request("/api/health/ready")).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).status).toBe(503);
  });

  it("answers 200 when the query resolves just before the timeout", async () => {
    vi.useFakeTimers();
    const q = deferredQuery();
    queryRaw.mockReturnValue(q.promise);
    const pending = routerApp(50).request("/api/health/ready");
    await vi.advanceTimersByTimeAsync(49);
    q.resolve([]);
    const res = await pending;
    expect(res.status).toBe(200);
    // The request's own timeout timer is cleared once the query wins.
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("readiness single-flight", () => {
  it("ten concurrent requests during one slow query issue exactly one query", async () => {
    const q = deferredQuery();
    queryRaw.mockReturnValue(q.promise);
    const app = routerApp(1000);
    const responses = Array.from({ length: 10 }, () => app.request("/api/health/ready"));
    await Promise.resolve();
    q.resolve([]);
    const results = await Promise.all(responses);
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("clears the slot when the query settles: the next request issues a fresh query", async () => {
    queryRaw.mockResolvedValue([]);
    const app = routerApp(1000);
    expect((await app.request("/api/health/ready")).status).toBe(200);
    expect((await app.request("/api/health/ready")).status).toBe(200);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("a hung query is not awaited or stacked by later requests", async () => {
    vi.useFakeTimers();
    const q = deferredQuery();
    queryRaw.mockReturnValue(q.promise);
    const app = routerApp(100);

    const first = app.request("/api/health/ready");
    await vi.advanceTimersByTimeAsync(100);
    expect((await first).status).toBe(503);

    // Later requests answer 503 at once and issue no new query.
    const later = await Promise.all([
      app.request("/api/health/ready"),
      app.request("/api/health/ready"),
    ]);
    expect(later.map((r) => r.status)).toEqual([503, 503]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    // The immediate 503 arms no timer.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a timeout once, at the first 503, not for later immediate 503s", async () => {
    vi.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => {}));
    const app = routerApp(100);

    const first = app.request("/api/health/ready");
    await vi.advanceTimersByTimeAsync(100);
    expect((await first).status).toBe(503);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain("readiness failed: timeout");

    await app.request("/api/health/ready");
    await app.request("/api/health/ready");
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("a query that settles late is not credited to a later request", async () => {
    vi.useFakeTimers();
    const slow = deferredQuery();
    queryRaw.mockReturnValueOnce(slow.promise);
    const app = routerApp(100);

    const first = app.request("/api/health/ready");
    await vi.advanceTimersByTimeAsync(100);
    expect((await first).status).toBe(503);

    slow.resolve([]);
    await vi.advanceTimersByTimeAsync(0);

    // Slot is free again: the next request runs its own query, which fails.
    queryRaw.mockRejectedValueOnce(new Error(SECRET_MESSAGE));
    const next = await app.request("/api/health/ready");
    expect(next.status).toBe(503);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("a request joining a running query waits only for what is left of the timeout", async () => {
    vi.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => {}));
    const app = routerApp(100);

    const first = app.request("/api/health/ready");
    await vi.advanceTimersByTimeAsync(60);
    let joinedSettled = false;
    const joined = Promise.resolve(app.request("/api/health/ready")).then((r) => {
      joinedSettled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(39);
    expect(joinedSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await joined).status).toBe(503);
    expect((await first).status).toBe(503);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    // Both the first request's and the joined request's timers are cleared.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a wall-clock step does not change when a joined request answers", async () => {
    vi.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => {}));
    const app = routerApp(100);

    const first = app.request("/api/health/ready");
    await vi.advanceTimersByTimeAsync(60);
    // The wall clock jumps back an hour while the query is running: a join
    // that measured age with Date.now() would wait the full timeout again.
    vi.setSystemTime(new Date(Date.now() - 3_600_000));
    let joinedSettled = false;
    const joined = Promise.resolve(app.request("/api/health/ready")).then((r) => {
      joinedSettled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(39);
    expect(joinedSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(joinedSettled).toBe(true);
    expect((await joined).status).toBe(503);
    expect((await first).status).toBe(503);
  });
});

describe("readiness logging", () => {
  it("logs the error class only, once per transition, never the message", async () => {
    const app = routerApp(1000);
    queryRaw.mockRejectedValue(new Error(SECRET_MESSAGE));
    await app.request("/api/health/ready");
    await app.request("/api/health/ready");
    expect(console.error).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain("Error");
    expect(logged).not.toContain("hunter2");
    expect(logged).not.toContain("ECONNREFUSED");

    queryRaw.mockResolvedValue([]);
    await app.request("/api/health/ready");
    await app.request("/api/health/ready");
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});

describe("GET /api/health stays liveness", () => {
  it("answers 200 {status:ok, version} without touching Prisma while the query rejects", async () => {
    queryRaw.mockRejectedValue(new Error(SECRET_MESSAGE));
    const res = await createApp("http://localhost:3000").request("/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; version: string };
    expect(body.status).toBe("ok");
    expect(typeof body.version).toBe("string");
    expect(Object.keys(body).sort()).toEqual(["status", "version"]);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
