// The stored CPU/RAM/disk history: the sampler the boot sequence starts
// (lib/metrics-sampler.ts) and the route that reads it back
// (GET /api/servers/:id/metrics). A new file because no existing suite covers
// either. The database is a fake here; the SQL that averages the buckets and
// the migration run against a real Postgres in server-metrics-pg.test.ts.
//
// No test reaches a network: `fetch` is a stub, and the connect guard's
// resolver answers with a loopback address, which the guard refuses before
// any connection.
import dns, { type LookupAddress } from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: { findMany: vi.fn(), findUnique: vi.fn() },
    serverMetricSample: { create: vi.fn(), deleteMany: vi.fn() },
    $queryRaw: vi.fn(),
  },
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    PANEL_TOKEN: "panel-token-must-be-16chars",
    SESSION_SECRET: "session-secret-must-be-16chars",
    TRUSTED_RELAY_SERVER_IDS: ["srv-trusted"],
  },
  allowedGitHubLogins: [],
}));

import { prisma } from "../src/lib/prisma.js";
import { startMetricsSampler } from "../src/lib/metrics-sampler.js";
import { serversRouter } from "../src/routes/servers.js";
import { sealRelayToken } from "../src/lib/relay-token.js";
import { _setConnectResolver } from "../src/lib/connect-guard.js";

const NOW = new Date("2026-03-10T12:02:30.000Z");
const DAY = 24 * 60 * 60 * 1000;

type Server = { id: string; userId: string | null; relayUrl: string | null; relayToken: string | null };
type Sample = Record<string, unknown> & { serverId?: string; takenAt: Date };

const server = (id: string, overrides: Partial<Server> = {}): Server => ({
  id,
  userId: null,
  relayUrl: `https://${id}.example.test`,
  relayToken: null,
  ...overrides,
});

const GOOD = {
  cpu: { usage: 12.5 },
  memory: { usedMb: 1024, totalMb: 4096 },
  disk: { used: "50G", total: "200G", percent: "42%" },
};
const GOOD_VALUES = { cpuPercent: 12.5, memoryUsedMb: 1024, memoryTotalMb: 4096, diskPercent: 42 };
const NO_VALUES = { cpuPercent: null, memoryUsedMb: null, memoryTotalMb: null, diskPercent: null };

let servers: Server[];
let samples: Sample[];
let errors: ReturnType<typeof vi.spyOn>;
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const resolverMock = vi.fn();
const lookupMock = vi.fn<(host: string) => Promise<LookupAddress[]>>();

const answer = (body: unknown = GOOD) => async () => new Response(JSON.stringify(body));
const fetchesOf = (id: string) => fetchMock.mock.calls.filter(([url]) => url.startsWith(`https://${id}.`)).length;
const storedFor = (id: string) => samples.filter((s) => s.serverId === id);

/** Lets every pending continuation run without moving the fake clock. */
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}
async function start() {
  startMetricsSampler();
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  servers = [];
  samples = [];
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  fetchMock.mockImplementation(answer());
  vi.stubGlobal("fetch", fetchMock);
  lookupMock.mockResolvedValue([{ address: "203.0.113.7", family: 4 }]);
  vi.spyOn(dns.promises, "lookup").mockImplementation(((host: string) => lookupMock(host)) as never);
  resolverMock.mockImplementation((_host, callback) => callback(null, [{ address: "127.0.0.1", family: 4 }]));
  _setConnectResolver(resolverMock);

  vi.mocked(prisma.server.findMany).mockImplementation((async (args: { where: unknown }) => {
    expect(args.where).toEqual({ relayUrl: { not: null } });
    return servers.filter((s) => s.relayUrl !== null);
  }) as never);
  vi.mocked(prisma.serverMetricSample.create).mockImplementation((async ({ data }: { data: Sample }) => {
    samples.push(data);
    return data;
  }) as never);
  // Prisma's `lt` on a date column.
  vi.mocked(prisma.serverMetricSample.deleteMany).mockImplementation((async ({
    where,
  }: {
    where: { takenAt: { lt: Date } };
  }) => {
    expect(Object.keys(where.takenAt)).toEqual(["lt"]);
    const kept = samples.filter((s) => !(s.takenAt.getTime() < where.takenAt.lt.getTime()));
    const count = samples.length - kept.length;
    samples = kept;
    return { count };
  }) as never);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  _setConnectResolver(null);
});

describe("metrics sampler", () => {
  it("samples every server with a relay URL at start and then every minute, with the opened token", async () => {
    servers = [
      server("srv-a", { relayToken: sealRelayToken("token-a") }),
      server("srv-b"),
      server("srv-none", { relayUrl: null }),
    ];
    await start();
    expect(samples.map((s) => s.serverId).sort()).toEqual(["srv-a", "srv-b"]);
    expect(storedFor("srv-a")[0]).toEqual({ serverId: "srv-a", takenAt: NOW, reachable: true, ...GOOD_VALUES });
    const [urlA, initA] = fetchMock.mock.calls.find(([url]) => url.includes("srv-a"))!;
    expect(urlA).toBe("https://srv-a.example.test/api/system");
    expect(new Headers(initA?.headers).get("authorization")).toBe("Bearer token-a");
    const initB = fetchMock.mock.calls.find(([url]) => url.includes("srv-b"))![1];
    expect(new Headers(initB?.headers).has("authorization")).toBe(false);

    await advance(59_999);
    expect(samples).toHaveLength(2);
    await advance(1);
    expect(samples).toHaveLength(4);
    await advance(60_000);
    expect(samples).toHaveLength(6);
  });

  const withCpu = (usage: unknown) => ({ ...GOOD, cpu: { usage } });
  const withMemory = (usedMb: unknown, totalMb: unknown) => ({ ...GOOD, memory: { usedMb, totalMb } });
  const withDisk = (percent: unknown) => ({ ...GOOD, disk: { percent } });
  const MAX_MB = 2_147_483_647;

  it.each<{ name: string; body: unknown; expected: Partial<typeof NO_VALUES> }>([
    { name: "no section at all", body: {}, expected: NO_VALUES },
    { name: "sections that are null", body: { cpu: null, memory: null, disk: null }, expected: NO_VALUES },
    { name: "a missing CPU value", body: { ...GOOD, cpu: {} }, expected: { cpuPercent: null } },
    { name: "a null CPU value", body: withCpu(null), expected: { cpuPercent: null } },
    { name: "a CPU value that is text", body: withCpu("12"), expected: { cpuPercent: null } },
    { name: "a negative CPU value", body: withCpu(-0.1), expected: { cpuPercent: null } },
    { name: "a CPU value above 100", body: withCpu(100.1), expected: { cpuPercent: null } },
    { name: "a CPU value of 0", body: withCpu(0), expected: { cpuPercent: 0 } },
    { name: "a CPU value of 100", body: withCpu(100), expected: { cpuPercent: 100 } },
    { name: "a negative used memory", body: withMemory(-1, 4096), expected: { memoryUsedMb: null } },
    { name: "a null used memory", body: withMemory(null, 4096), expected: { memoryUsedMb: null } },
    { name: "more memory used than there is", body: withMemory(4097, 4096), expected: { memoryUsedMb: null } },
    { name: "all memory used", body: withMemory(4096, 4096), expected: { memoryUsedMb: 4096 } },
    { name: "a total of 0", body: withMemory(1024, 0), expected: { memoryUsedMb: null, memoryTotalMb: null } },
    { name: "the relay's 0 of 0", body: withMemory(0, 0), expected: { memoryUsedMb: null, memoryTotalMb: null } },
    { name: "a total that rounds to 0", body: withMemory(0, 1e-323), expected: { memoryUsedMb: null, memoryTotalMb: null } },
    { name: "a used value far below 1 MB", body: withMemory(1e-323, 4096), expected: { memoryUsedMb: 0 } },
    { name: "a fractional used value", body: withMemory(1023.5, 4096), expected: { memoryUsedMb: 1024 } },
    { name: "a fractional total", body: withMemory(1024, 4095.6), expected: { memoryTotalMb: 4096 } },
    {
      name: "an equal fractional pair",
      body: withMemory(4095.4, 4095.4),
      expected: { memoryUsedMb: 4095, memoryTotalMb: 4095 },
    },
    { name: "a negative total", body: withMemory(1024, -4096), expected: { memoryTotalMb: null } },
    { name: "a total that is text", body: withMemory(1024, "4096"), expected: { memoryTotalMb: null } },
    { name: "a total at the bound", body: withMemory(1024, MAX_MB), expected: { memoryTotalMb: MAX_MB } },
    { name: "a total above the bound", body: withMemory(1024, MAX_MB + 1), expected: { memoryTotalMb: null } },
    {
      name: "a used value above the bound, without a total",
      body: withMemory(MAX_MB + 1, null),
      expected: { memoryUsedMb: null, memoryTotalMb: null },
    },
    { name: "a disk of 0%", body: withDisk("0%"), expected: { diskPercent: 0 } },
    { name: "a disk of 100%", body: withDisk("100%"), expected: { diskPercent: 100 } },
    { name: "a disk above 100%", body: withDisk("101%"), expected: { diskPercent: null } },
    { name: "a negative disk", body: withDisk("-1%"), expected: { diskPercent: null } },
    { name: "the relay's `?`", body: withDisk("?"), expected: { diskPercent: null } },
    { name: "a disk without the percent sign", body: withDisk("42"), expected: { diskPercent: null } },
    { name: "a disk sent as a number", body: withDisk(42), expected: { diskPercent: null } },
    { name: "text around the percentage", body: withDisk("a 42% b"), expected: { diskPercent: null } },
  ])("stores $name as it may, and keeps the other values", async ({ body, expected }) => {
    servers = [server("srv-a")];
    fetchMock.mockImplementation(answer(body));
    await start();
    expect(samples).toEqual([
      { serverId: "srv-a", takenAt: NOW, reachable: true, ...GOOD_VALUES, ...expected },
    ]);
  });

  it("stores a number too large for JavaScript as null", async () => {
    servers = [server("srv-a")];
    fetchMock.mockImplementation(async () => new Response('{"cpu":{"usage":1e400},"memory":{"usedMb":1,"totalMb":1e400}}'));
    await start();
    expect(samples[0]).toMatchObject({ reachable: true, cpuPercent: null, memoryUsedMb: 1, memoryTotalMb: null });
  });

  it.each<{ name: string; row?: Partial<Server>; reply?: () => Promise<Response>; arrange?: () => void; requests: number }>([
    { name: "an HTTP error", reply: async () => new Response(JSON.stringify(GOOD), { status: 500 }), requests: 1 },
    {
      name: "a redirect",
      reply: async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/" } }),
      requests: 1,
    },
    { name: "a network error", reply: () => Promise.reject(new TypeError("fetch failed")), requests: 1 },
    { name: "a body that is not JSON", reply: async () => new Response("<html>"), requests: 1 },
    { name: "a JSON body that is null", reply: answer(null), requests: 1 },
    { name: "a JSON body that is a list", reply: answer([GOOD]), requests: 1 },
    { name: "a JSON body that is a number", reply: answer(7), requests: 1 },
    {
      name: "a body over the size cap",
      reply: async () => new Response("{}", { headers: { "content-length": String(9 * 1024 * 1024) } }),
      requests: 1,
    },
    { name: "a token that cannot be opened", row: { relayToken: "v1:AAA:BBB:CCC" }, requests: 0 },
    {
      name: "an owned server whose relay name resolves to a private address",
      row: { userId: "user-a" },
      arrange: () => lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]),
      requests: 0,
    },
    {
      name: "an owned server whose stored relay URL is not a URL",
      row: { userId: "user-a", relayUrl: "not a url" },
      requests: 0,
    },
  ])("stores a failed sample for $name", async ({ row, reply, arrange, requests }) => {
    servers = [server("srv-a", row)];
    if (reply) fetchMock.mockImplementation(reply);
    arrange?.();
    await start();
    expect(samples).toEqual([{ serverId: "srv-a", takenAt: NOW, reachable: false, ...NO_VALUES }]);
    expect(fetchMock).toHaveBeenCalledTimes(requests);
    // A refused target is refused before a connection is started.
    expect(resolverMock).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it("refuses at connect time an owned server whose relay name turned private after the check", async () => {
    servers = [server("srv-a", { userId: "user-a" })];
    await start();
    expect(resolverMock).toHaveBeenCalledWith("srv-a.example.test", expect.any(Function));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(samples).toEqual([{ serverId: "srv-a", takenAt: NOW, reachable: false, ...NO_VALUES }]);
  });

  it.each<{ name: string; row: Server }>([
    { name: "a server without an owner", row: server("srv-a", { relayUrl: "http://127.0.0.1:3001" }) },
    {
      name: "a server the operator trusts",
      row: server("srv-trusted", { userId: "user-a", relayUrl: "http://10.0.0.5:3001" }),
    },
  ])("samples $name at a private address", async ({ row }) => {
    servers = [row];
    await start();
    expect(samples).toEqual([{ serverId: row.id, takenAt: NOW, reachable: true, ...GOOD_VALUES }]);
  });

  it("gives up on a hanging relay after 5 s while the other servers are sampled at once", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    servers = [server("srv-hang"), server("srv-b"), server("srv-c")];
    fetchMock.mockImplementation((url, init) => {
      if (!url.includes("srv-hang")) return answer()();
      return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    });
    await start();
    expect(storedFor("srv-b")).toHaveLength(1);
    expect(storedFor("srv-c")).toHaveLength(1);
    expect(storedFor("srv-hang")).toHaveLength(0);

    await advance(4_999);
    expect(storedFor("srv-hang")).toHaveLength(0);
    await advance(1);
    expect(storedFor("srv-hang")).toEqual([
      { serverId: "srv-hang", takenAt: NOW, reachable: false, ...NO_VALUES },
    ]);
  });

  it("never starts a second sample of a server while its first one still runs", async () => {
    let release!: () => void;
    servers = [server("srv-slow"), server("srv-b")];
    fetchMock.mockImplementation((url) => {
      if (!url.includes("srv-slow")) return answer()();
      return new Promise((resolve) => {
        release = () => resolve(new Response(JSON.stringify(GOOD)));
      });
    });
    await start();
    await advance(60_000);
    await advance(60_000);
    expect(fetchesOf("srv-slow")).toBe(1);
    expect(storedFor("srv-b")).toHaveLength(3);

    release();
    await settle();
    expect(storedFor("srv-slow")).toHaveLength(1);
    await advance(60_000);
    expect(fetchesOf("srv-slow")).toBe(2);
  });

  it("asks at most 8 relays at a time and queues each other server once", async () => {
    const releases: Array<() => void> = [];
    servers = Array.from({ length: 10 }, (_, i) => server(`srv-${i}`));
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve(new Response(JSON.stringify(GOOD))));
        }),
    );
    await start();
    expect(fetchMock).toHaveBeenCalledTimes(8);
    // The next round finds all ten still running or queued.
    await advance(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(8);

    releases[0]();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(9);
    releases[1]();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(10);
    for (const release of releases.slice(2)) release();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(new Set(samples.map((s) => s.serverId)).size).toBe(10);
    expect(samples).toHaveLength(10);

    // All slots are free again.
    releases.length = 0;
    await advance(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(18);
  });

  it("ignores a server deleted before its sample is stored, and reports other storage errors", async () => {
    servers = [server("srv-gone"), server("srv-broken"), server("srv-c")];
    const boom = Object.assign(new Error("connection reset"), { code: "P1017" });
    vi.mocked(prisma.serverMetricSample.create).mockImplementation((async ({ data }: { data: Sample }) => {
      if (data.serverId === "srv-gone") throw Object.assign(new Error("foreign key"), { code: "P2003" });
      if (data.serverId === "srv-broken") throw boom;
      samples.push(data);
      return data;
    }) as never);
    await start();
    expect(samples.map((s) => s.serverId)).toEqual(["srv-c"]);
    expect(errors.mock.calls).toEqual([["[metrics] storing a sample of server srv-broken failed:", boom]]);

    await advance(60_000);
    expect(fetchesOf("srv-gone")).toBe(2);
    expect(fetchesOf("srv-broken")).toBe(2);
  });

  it("reports a failed server listing and samples again in the next round", async () => {
    const boom = new Error("db down");
    vi.mocked(prisma.server.findMany).mockRejectedValueOnce(boom);
    servers = [server("srv-a")];
    await start();
    expect(samples).toEqual([]);
    expect(errors.mock.calls).toEqual([["[metrics] sampling round failed:", boom]]);
    await advance(60_000);
    expect(samples).toHaveLength(1);
  });

  it("deletes samples older than 30 days at start and every hour", async () => {
    const at = (msAgo: number) => ({ takenAt: new Date(NOW.getTime() - msAgo) });
    samples = [at(30 * DAY + 1), at(30 * DAY), at(30 * DAY - 30 * 60_000), at(0)];
    await start();
    expect(samples).toEqual([at(30 * DAY), at(30 * DAY - 30 * 60_000), at(0)]);
    await advance(60 * 60_000);
    expect(samples).toEqual([at(0)]);
  });

  it("reports a failed deletion and tries again an hour later", async () => {
    const boom = new Error("db down");
    vi.mocked(prisma.serverMetricSample.deleteMany).mockRejectedValueOnce(boom);
    await start();
    expect(errors.mock.calls).toEqual([["[metrics] deleting old samples failed:", boom]]);
    await advance(60 * 60_000);
    expect(prisma.serverMetricSample.deleteMany).toHaveBeenCalledTimes(2);
  });
});

describe("GET /api/servers/:id/metrics", () => {
  const app = new Hono();
  app.use("/*", async (c, next) => {
    (c as unknown as { set: (k: string, v: unknown) => void }).set("isAdmin", true);
    await next();
  });
  app.route("/servers", serversRouter);

  const query = vi.mocked(prisma.$queryRaw);

  beforeEach(() => {
    vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: "srv-a", userId: null } as never);
    query.mockResolvedValue([] as never);
  });

  it.each(["", "?range=", "?range=1h", "?range=24H", "?range=toString", "?range=__proto__"])(
    "answers 400 for the query %j without reading samples",
    async (search) => {
      const res = await app.request(`/servers/srv-a/metrics${search}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request", message: "range must be 24h, 7d or 30d" });
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each([
    { range: "24h", bucketSeconds: 300, count: 289, first: "2026-03-09T12:00:00.000Z", last: "2026-03-10T12:00:00.000Z" },
    { range: "7d", bucketSeconds: 1800, count: 337, first: "2026-03-03T12:00:00.000Z", last: "2026-03-10T12:00:00.000Z" },
    { range: "30d", bucketSeconds: 7200, count: 361, first: "2026-02-08T12:00:00.000Z", last: "2026-03-10T12:00:00.000Z" },
  ])("$range has $count buckets of $bucketSeconds s, null where nothing was stored", async ({ range, bucketSeconds, count, first, last }) => {
    // A measured 0 stays 0, it is not "nothing stored".
    const value = { cpuPercent: 0, memoryPercent: 0, memoryUsedMb: 0, memoryTotalMb: 4096, diskPercent: 0 };
    query.mockResolvedValue([{ bucket: BigInt(Date.parse(last) / 1000 / bucketSeconds), ...value }] as never);

    const res = await app.request(`/servers/srv-a/metrics?range=${range}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { buckets: Array<Record<string, unknown>> };
    const empty = { cpuPercent: null, memoryPercent: null, memoryUsedMb: null, memoryTotalMb: null, diskPercent: null };
    expect(body).toMatchObject({ range, bucketSeconds });
    expect(body.buckets).toHaveLength(count);
    expect(body.buckets[0]).toEqual({ start: first, ...empty });
    expect(body.buckets[count - 2]).toEqual({
      start: new Date(Date.parse(last) - bucketSeconds * 1000).toISOString(),
      ...empty,
    });
    expect(body.buckets[count - 1]).toEqual({ start: last, ...value });
    // The query is bound to this server and to the first bucket's start.
    expect(query.mock.calls[0].slice(1)).toEqual([bucketSeconds, "srv-a", new Date(first)]);
  });
});
