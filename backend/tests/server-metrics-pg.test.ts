import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import type { PrismaClient } from "@prisma/client";

/**
 * The parts of the metric history that a fake Prisma cannot show: the SQL of
 * `GET /api/servers/:id/metrics` that averages the buckets, whether it can
 * average what the sampler stores, what the committed migrations do to a
 * server (its defaults and the cascade to its samples), the alerts' queries and
 * stored state, and the writes that store a relay's role. A separate file because, like
 * deploy-recovery-pg.test.ts, it needs a REAL Postgres.
 *
 * Gated on DEPLOY_PANEL_PG_TEST_URL, a Postgres connection URL for a database
 * the test may create and drop a schema in; without it the suite is skipped.
 * To run it locally:
 *
 *   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=postgres postgres:16
 *   DEPLOY_PANEL_PG_TEST_URL=postgresql://postgres:postgres@localhost:55432/postgres \
 *     npx vitest run tests/server-metrics-pg.test.ts      (from backend/)
 */

const baseUrl = process.env.DEPLOY_PANEL_PG_TEST_URL;
const enabled = typeof baseUrl === "string" && baseUrl.length > 0;
if (!enabled) {
  console.warn(
    "[server-metrics-pg] skipped: DEPLOY_PANEL_PG_TEST_URL is not set, so the metric history SQL was not run against a real Postgres",
  );
}

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const schemaPath = path.join(repoRoot, "backend/prisma/schema.prisma");

const NOW = new Date("2026-03-10T12:02:30.000Z");

describe.skipIf(!enabled)("metric history on a real Postgres", () => {
  // A generated name made of hex digits only, so quoting it into DDL is safe.
  const schema = `dp_pg_test_${randomBytes(6).toString("hex")}`;
  let admin: PrismaClient;
  let db: PrismaClient;
  const app = new Hono();

  beforeAll(async () => {
    const { PrismaClient: Client } = await import("@prisma/client");
    const url = new URL(baseUrl as string);
    url.searchParams.set("schema", schema);
    // A session time zone far from UTC: the stored timestamps hold UTC, and no
    // result may depend on the zone the database is set to.
    url.searchParams.set("options", "-c TimeZone=Pacific/Chatham");
    const scratchUrl = url.toString();
    execFileSync(path.join(repoRoot, "node_modules/.bin/prisma"), ["migrate", "deploy", "--schema", schemaPath], {
      env: { ...process.env, DATABASE_URL: scratchUrl },
      stdio: "pipe",
    });
    admin = new Client({ datasourceUrl: baseUrl });
    db = new Client({ datasourceUrl: scratchUrl });
    // lib/prisma.ts builds its client from DATABASE_URL on first import.
    process.env.DATABASE_URL = scratchUrl;
    // config/index.ts reads these on first import. Every test that samples
    // stubs `fetch`, so nothing is sent to this address.
    process.env.NTFY_URL = "http://127.0.0.1:9/";
    process.env.NTFY_TOPIC = "alerts";
    const { serversRouter } = await import("../src/routes/servers.js");
    app.use("/*", async (c, next) => {
      (c as unknown as { set: (k: string, v: unknown) => void }).set("isAdmin", true);
      await next();
    });
    app.route("/servers", serversRouter);
  }, 120_000);

  afterAll(async () => {
    try {
      await admin?.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin?.$disconnect();
      await db?.$disconnect();
      const { prisma } = await import("../src/lib/prisma.js");
      await prisma.$disconnect();
    }
  });

  /** A server inserted the way a release without `alertsEnabled` does it. */
  async function insertServer(id: string) {
    await db.$executeRawUnsafe(
      `INSERT INTO "${schema}".servers (id, name, host, status, "updatedAt") VALUES ('${id}', '${id}', '${id}.example.test', 'unknown', now())`,
    );
  }

  const sample = (serverId: string, takenAt: string, values: Record<string, number>) => ({
    serverId,
    takenAt: new Date(takenAt),
    reachable: Object.keys(values).length > 0,
    ...values,
  });

  it("averages each value per bucket, the memory percentage from used and total of one sample", async () => {
    await insertServer("srv-a");
    await insertServer("srv-b");
    await db.serverMetricSample.createMany({
      data: [
        // The first bucket of the 24h range starts here.
        sample("srv-a", "2026-03-09T12:00:00.000Z", { cpuPercent: 7 }),
        sample("srv-a", "2026-03-09T11:59:59.999Z", { cpuPercent: 99 }),
        // One bucket, 11:55 up to 12:00.
        sample("srv-a", "2026-03-10T11:55:00.000Z", { cpuPercent: 10, memoryUsedMb: 1000, memoryTotalMb: 2000, diskPercent: 40 }),
        sample("srv-a", "2026-03-10T11:59:59.999Z", { cpuPercent: 30, memoryUsedMb: 3000, memoryTotalMb: 4000, diskPercent: 50 }),
        sample("srv-a", "2026-03-10T11:57:00.000Z", {}),
        sample("srv-a", "2026-03-10T11:58:00.000Z", { memoryUsedMb: 500 }),
        // The next bucket, and one that holds only a failed sample.
        sample("srv-a", "2026-03-10T12:00:00.000Z", { cpuPercent: 90 }),
        sample("srv-a", "2026-03-10T11:00:00.000Z", {}),
        // Another server in the same bucket.
        sample("srv-b", "2026-03-10T11:56:00.000Z", { cpuPercent: 100, diskPercent: 100 }),
      ],
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    let res: Response;
    try {
      res = await app.request("/servers/srv-a/metrics?range=24h");
    } finally {
      vi.useRealTimers();
    }
    expect(res.status).toBe(200);
    const { buckets } = (await res.json()) as { buckets: Array<{ start: string } & Record<string, number | null>> };
    const empty = { cpuPercent: null, memoryPercent: null, memoryUsedMb: null, memoryTotalMb: null, diskPercent: null };

    expect(buckets.filter((b) => b.cpuPercent !== null || b.memoryUsedMb !== null || b.diskPercent !== null)).toEqual([
      { start: "2026-03-09T12:00:00.000Z", ...empty, cpuPercent: 7 },
      {
        start: "2026-03-10T11:55:00.000Z",
        cpuPercent: 20,
        // (50 % + 75 %) / 2, not the averaged used over the averaged total.
        memoryPercent: 62.5,
        memoryUsedMb: 1500,
        memoryTotalMb: 3000,
        diskPercent: 45,
      },
      { start: "2026-03-10T12:00:00.000Z", ...empty, cpuPercent: 90 },
    ]);
    expect(buckets.find((b) => b.start === "2026-03-10T11:00:00.000Z")).toEqual({
      start: "2026-03-10T11:00:00.000Z",
      ...empty,
    });
  });

  it("answers the history of a relay that reports values far below 1", async () => {
    await insertServer("srv-tiny");
    await db.server.update({ where: { id: "srv-tiny" }, data: { relayUrl: "https://tiny.example.test" } });
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ cpu: { usage: 5e-324 }, memory: { usedMb: 1e-323, totalMb: 4096 } })),
    );
    // Only the interval and the date are faked: the database needs real timeouts.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(NOW);
    let res: Response;
    try {
      const { startMetricsSampler } = await import("../src/lib/metrics-sampler.js");
      startMetricsSampler();
      await vi.waitFor(async () => {
        expect(await db.serverMetricSample.count({ where: { serverId: "srv-tiny" } })).toBe(1);
      });
      res = await app.request("/servers/srv-tiny/metrics?range=24h");
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }

    // The CPU value reached the column as the relay sent it, not as 0.
    const stored = await db.serverMetricSample.findFirstOrThrow({ where: { serverId: "srv-tiny" } });
    expect(stored.cpuPercent).toBeGreaterThan(0);
    expect(res.status).toBe(200);
    const { buckets } = (await res.json()) as { buckets: Array<Record<string, unknown>> };
    expect(buckets.at(-1)).toMatchObject({ memoryPercent: 0, memoryUsedMb: 0, memoryTotalMb: 4096 });
  });

  it("gives a server inserted without the later columns their defaults and drops its samples with it", async () => {
    await insertServer("srv-old");
    await insertServer("srv-kept");
    await db.serverMetricSample.createMany({
      data: [
        sample("srv-old", "2026-03-10T11:00:00.000Z", {}),
        sample("srv-kept", "2026-03-10T11:00:00.000Z", {}),
      ],
    });
    const { server } = (await (await app.request("/servers/srv-old")).json()) as { server: Record<string, unknown> };
    expect(server).toMatchObject({ alertsEnabled: true, alertUnreachable: true, relayRole: null, platform: null });

    await db.server.delete({ where: { id: "srv-old" } });
    expect(await db.serverMetricSample.count({ where: { serverId: "srv-old" } })).toBe(0);
    expect(await db.serverMetricSample.count({ where: { serverId: "srv-kept" } })).toBe(1);
  });

  it("stores open alerts across a restart and forgets them when alerts are turned off", async () => {
    for (const id of ["srv-full", "srv-down"]) {
      await insertServer(id);
      await db.server.update({ where: { id }, data: { relayUrl: `https://${id}.example.test` } });
    }
    const full = { memoryUsedMb: 950, memoryTotalMb: 1000 };
    await db.serverMetricSample.createMany({
      data: [
        ...["11:58:30", "11:59:30", "12:00:30", "12:01:30"].map((time) =>
          sample("srv-full", `2026-03-10T${time}.000Z`, full),
        ),
        // Not counted: a failed sample from during an install.
        { ...sample("srv-full", "2026-03-10T12:01:00.000Z", {}), duringInstall: true },
        sample("srv-down", "2026-03-10T12:00:30.000Z", {}),
        sample("srv-down", "2026-03-10T12:01:30.000Z", {}),
      ],
    });

    let disk = "90%";
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.startsWith("http://127.0.0.1:9/")) {
        sent.push((JSON.parse(String(init?.body)) as { title: string }).title);
        return new Response("{}");
      }
      if (url.includes("srv-down")) throw new TypeError("fetch failed");
      // A server an earlier test left behind: nothing to report.
      if (!url.includes("srv-full")) return new Response("{}");
      return new Response(JSON.stringify({ memory: { usedMb: 950, totalMb: 1000 }, disk: { percent: disk } }));
    });
    const states = async () =>
      (await db.serverAlertState.findMany({ orderBy: [{ serverId: "asc" }, { kind: "asc" }] })).map(
        (s) => `${s.serverId} ${s.kind} ${s.phase}`,
      );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(new Date("2026-03-10T12:02:30.000Z"));
    try {
      const { startMetricsSampler } = await import("../src/lib/metrics-sampler.js");
      startMetricsSampler();
      await vi.waitFor(
        async () =>
          expect(await states()).toEqual(["srv-down unreachable open", "srv-full disk open", "srv-full memory open"]),
        { timeout: 5_000 },
      );
      expect([...sent].sort()).toEqual(["srv-down: unreachable", "srv-full: RAM high", "srv-full: disk full"]);

      // A restart: only the database knows which messages are out.
      vi.clearAllTimers();
      vi.setSystemTime(new Date("2026-03-10T12:03:30.000Z"));
      sent.length = 0;
      disk = "10%";
      startMetricsSampler();
      await vi.waitFor(
        async () => expect(await states()).toEqual(["srv-down unreachable open", "srv-full memory open"]),
        { timeout: 5_000 },
      );
      expect(sent).toEqual(["srv-full: disk back to normal"]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }

    const patch = (alertsEnabled: boolean) =>
      app.request("/servers/srv-full", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ alertsEnabled }),
      });
    expect((await patch(true)).status).toBe(200);
    expect(await states()).toEqual(["srv-down unreachable open", "srv-full memory open"]);
    expect((await patch(false)).status).toBe(200);
    expect(await states()).toEqual(["srv-down unreachable open"]);
    expect((await patch(true)).status).toBe(200);
    expect(await states()).toEqual(["srv-down unreachable open"]);

    await db.server.delete({ where: { id: "srv-down" } });
    expect(await states()).toEqual([]);
  }, 30_000);

  it.each([
    { name: "without apps", id: "srv-role-empty", apps: 0, stored: "metrics", mismatch: undefined },
    { name: "with an app", id: "srv-role-apps", apps: 1, stored: null, mismatch: { stored: null, reported: "metrics" } },
  ])("stores the metrics role of a server $name as $stored", async ({ id, apps, stored, mismatch }) => {
    await insertServer(id);
    await db.server.update({ where: { id }, data: { relayUrl: `https://${id}.example.test`, relayToken: "relay-token" } });
    if (apps > 0) await db.app.create({ data: { serverId: id, name: "web", path: "/opt/web" } });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ status: "ok", role: "metrics", platform: "win32" })));
    try {
      const res = await app.request(`/servers/${id}/test`, { method: "POST" });
      expect(((await res.json()) as { roleMismatch?: unknown }).roleMismatch).toEqual(mismatch);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(await db.server.findUnique({ where: { id } })).toMatchObject({
      relayRole: stored,
      platform: stored ? "win32" : null,
      alertUnreachable: stored === null,
    });
  });

  it("refuses a sample of a server that is gone with P2003, which the sampler treats as no error", async () => {
    await expect(
      db.serverMetricSample.create({ data: sample("srv-deleted", "2026-03-10T11:00:00.000Z", {}) }),
    ).rejects.toMatchObject({ code: "P2003" });
  });
});
