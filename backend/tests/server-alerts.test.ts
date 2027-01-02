// The alerts (lib/alerts.ts, lib/ntfy.ts), driven through the sampler the boot
// sequence starts. A new file because server-metrics.test.ts fakes only the
// sample writes; the alerts need a fake that also reads samples and holds the
// alert states, and an ntfy server. The same queries run against a real
// Postgres in server-metrics-pg.test.ts.
//
// No test reaches a network: ntfy is a stub server on the loopback address, and
// every other URL is answered by the fake relay.
import dns from "node:dns";
import http, { type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const cfg = vi.hoisted(() => ({
  NODE_ENV: "test",
  TRUSTED_RELAY_SERVER_IDS: [] as string[],
  ALERT_SERVER_IDS: [] as string[],
  NTFY_URL: "",
  NTFY_TOPIC: "",
  NTFY_TOKEN: "",
}));
vi.mock("../src/config/index.js", () => ({ config: cfg, allowedGitHubLogins: [] }));
vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    server: { findMany: vi.fn(), findUnique: vi.fn() },
    serverMetricSample: { create: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
    serverAlertState: { findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  },
}));

import { prisma } from "../src/lib/prisma.js";
import { startMetricsSampler } from "../src/lib/metrics-sampler.js";
import { activeInstalls } from "../src/services/active-installs.js";

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;

// ── The ntfy stub ───────────────────────────────────────────────────────────

/** "hang" never answers, "hold" answers when released, "drop" closes the connection,
 * "unfinished" answers 200 and never ends the body. */
type Reply = number | "hang" | "hold" | "drop" | "unfinished";
interface Received {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: { topic: string; title: string; message: string };
}

let reply: Reply = 200;
let received: Received[] = [];
let elsewhereHits = 0;
let held: ServerResponse[] = [];
let base = "";

const elsewhere = http.createServer((_req, res) => {
  elsewhereHits++;
  res.end();
});
const ntfy = http.createServer((req, res) => {
  let text = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => (text += chunk));
  req.on("end", () => {
    received.push({ method: req.method!, path: req.url!, headers: req.headers, body: JSON.parse(text) });
    res.setHeader("connection", "close");
    if (reply === "hang") return;
    if (reply === "hold") return void held.push(res);
    if (reply === "drop") return void req.socket.destroy();
    if (reply === "unfinished") return void res.writeHead(200).write("{");
    const location = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/`;
    res.writeHead(reply, reply >= 300 && reply < 400 ? { location } : {}).end();
  });
});

const listen = (server: http.Server) => new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const close = (server: http.Server) =>
  new Promise((done) => {
    server.closeAllConnections();
    server.close(done);
  });

beforeAll(async () => {
  await Promise.all([listen(ntfy), listen(elsewhere)]);
  base = `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await Promise.all([close(ntfy), close(elsewhere)]);
});

// ── The fake relay and database ─────────────────────────────────────────────

/** What the relay reports: RAM and disk in percent (null: not reported), or no answer.
 * `memory` is the memory object as sent, instead of `mem`. */
type Reading = { mem?: number | null; disk?: number | null; cpu?: number; memory?: object } | "down";

interface Server {
  id: string;
  name: string;
  userId: string | null;
  alertsEnabled: boolean;
  alertUnreachable: boolean;
  relayUrl: string;
  relayToken: null;
}
interface Sample {
  serverId: string;
  takenAt: Date;
  reachable: boolean;
  duringInstall?: boolean;
}

const server = (id: string, overrides: Partial<Server> = {}): Server => ({
  id,
  name: id,
  userId: null,
  alertsEnabled: true,
  alertUnreachable: true,
  relayUrl: `https://${id}.example.test`,
  relayToken: null,
  ...overrides,
});

let servers: Server[];
let samples: Sample[];
let states: Map<string, { serverId: string; kind: string; phase: string }>;
let reading: Reading;
let onRelayRequest: () => void;
let inflight: Set<Promise<unknown>>;
let errors: ReturnType<typeof vi.spyOn>;
let logs: ReturnType<typeof vi.spyOn>;

function relayAnswer(): Promise<Response> {
  onRelayRequest();
  if (reading === "down") return Promise.reject(new TypeError("fetch failed"));
  const { mem = 50, disk = 50, cpu = 5, memory } = reading;
  return Promise.resolve(
    new Response(
      JSON.stringify({
        cpu: { usage: cpu },
        memory: memory ?? (mem === null ? {} : { usedMb: mem * 10, totalMb: 1000 }),
        disk: disk === null ? {} : { percent: `${disk}%` },
      }),
    ),
  );
}

/** Waits for the evaluations: the ntfy requests are real, everything else is a fake. */
async function settle() {
  do {
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
    await Promise.allSettled([...inflight]);
  } while (inflight.size > 0);
}
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}
let startedAt: number;
/** Starts a sampler, which takes the first sample at once. A restart of the panel is a second call. */
async function start(next: Reading = reading) {
  reading = next;
  vi.clearAllTimers();
  startedAt = Date.now();
  startMetricsSampler();
  await settle();
}
/** The next sample, at the sampler's next full minute. */
async function sample(next: Reading = reading) {
  reading = next;
  await advance(60_000 - ((Date.now() - startedAt) % 60_000));
}
/** Waits in real time, without moving the fake clock as `vi.waitUntil` does. */
async function until(done: () => boolean) {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => realSetTimeout(resolve, 5));
}
async function arrived(count: number) {
  await until(() => received.length >= count);
  expect(received).toHaveLength(count);
}
/** Answers the held request; a later message is accepted. */
async function release(status: number) {
  reply = 200;
  held.shift()!.writeHead(status).end();
  // Long enough for a further request, were one to be sent.
  await new Promise((resolve) => realSetTimeout(resolve, 100));
  await settle();
}
/** AbortSignal.timeout on the fake clock. */
function fakeTimeouts() {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  });
}
const titles = () => received.map((r) => r.body.title);
const logged = () => JSON.stringify([errors.mock.calls, logs.mock.calls], (_k, v) => (v instanceof Error ? `${v.message} ${v.stack} ${String(v.cause)}` : v));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-03-10T12:00:00.000Z"));
  vi.clearAllMocks();
  // Both id lists are read from this object, so each test starts with neither.
  Object.assign(cfg, {
    NTFY_URL: base,
    NTFY_TOPIC: "secret-topic",
    NTFY_TOKEN: "tk_secret_token",
    ALERT_SERVER_IDS: [],
    TRUSTED_RELAY_SERVER_IDS: [],
  });
  reply = 200;
  received = [];
  elsewhereHits = 0;
  held = [];
  servers = [server("srv-a")];
  samples = [];
  states = new Map();
  reading = {};
  onRelayRequest = () => {};
  inflight = new Set();
  activeInstalls.clear();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  logs = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (!String(url).startsWith("http://127.0.0.1:")) return relayAnswer();
    const request = realFetch(url, init);
    // A request ntfy does not answer is awaited by the test that wants it.
    if (reply !== "hang" && reply !== "hold") {
      inflight.add(request);
      void request.then(
        () => inflight.delete(request),
        () => inflight.delete(request),
      );
    }
    return request;
  });
  vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "10.0.0.5", family: 4 }] as never);

  vi.mocked(prisma.server.findMany).mockImplementation((async () => servers) as never);
  // A row as read now: a later change of the server does not show in it.
  vi.mocked(prisma.server.findUnique).mockImplementation((async ({ where }: { where: { id: string } }) => {
    const row = servers.find((s) => s.id === where.id);
    return row ? { ...row } : null;
  }) as never);
  vi.mocked(prisma.serverMetricSample.create).mockImplementation((async ({ data }: { data: Sample }) => {
    samples.push(data);
    return data;
  }) as never);
  vi.mocked(prisma.serverMetricSample.deleteMany).mockResolvedValue({ count: 0 });
  // Prisma's filters, order and limit, with the column default of duringInstall.
  vi.mocked(prisma.serverMetricSample.findMany).mockImplementation((async ({
    where,
    orderBy,
    take,
  }: {
    where: { serverId: string; duringInstall?: boolean; takenAt?: { gte?: Date; lte?: Date } };
    orderBy?: { takenAt: "desc" };
    take?: number;
  }) => {
    const found = samples.filter(
      (s) =>
        s.serverId === where.serverId &&
        (where.duringInstall === undefined || (s.duringInstall ?? false) === where.duringInstall) &&
        (where.takenAt?.gte === undefined || s.takenAt >= where.takenAt.gte) &&
        (where.takenAt?.lte === undefined || s.takenAt <= where.takenAt.lte),
    );
    if (orderBy?.takenAt === "desc") found.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime());
    return found.slice(0, take);
  }) as never);

  const key = (w: { serverId: string; kind: string }) => `${w.serverId}/${w.kind}`;
  const matching = (where: { serverId: string; kind?: string }) =>
    [...states.values()].filter((s) => s.serverId === where.serverId && (where.kind ?? s.kind) === s.kind);
  const db = prisma.serverAlertState;
  vi.mocked(db.findMany).mockImplementation((async ({ where }: { where: { serverId: string } }) =>
    matching(where).map((s) => ({ ...s }))) as never);
  vi.mocked(db.create).mockImplementation((async ({ data }: { data: { serverId: string; kind: string; phase: string } }) => {
    if (states.has(key(data))) throw new Error("unique constraint");
    states.set(key(data), { ...data });
    return data;
  }) as never);
  vi.mocked(db.updateMany).mockImplementation((async ({ where, data }: { where: { serverId: string; kind: string }; data: { phase: string } }) => {
    for (const row of matching(where)) row.phase = data.phase;
    return { count: matching(where).length };
  }) as never);
  vi.mocked(db.deleteMany).mockImplementation((async ({ where }: { where: { serverId: string; kind?: string } }) => {
    const rows = matching(where);
    for (const row of rows) states.delete(key(row));
    return { count: rows.length };
  }) as never);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  ntfy.closeAllConnections();
  activeInstalls.clear();
});

// ── Tests ───────────────────────────────────────────────────────────────────

const times = (n: number, r: Reading): Reading[] => Array.from({ length: n }, () => r);

describe("when a problem starts and ends", () => {
  const RAM = "srv-a: RAM high";
  const RAM_OK = "srv-a: RAM back to normal";
  const DISK = "srv-a: disk full";
  const DISK_OK = "srv-a: disk back to normal";
  const LOST = "srv-a: unreachable";
  const BACK = "srv-a: reachable again";

  // `sent` names each message with the number of the sample that caused it.
  it.each<{ name: string; readings: Reading[]; sent: Array<[number, string]> }>([
    { name: "RAM at 90 % in 5 samples starts", readings: times(8, { mem: 90 }), sent: [[5, RAM]] },
    { name: "RAM at 90 % in only 4 samples does not", readings: [...times(4, { mem: 90 }), { mem: 50 }], sent: [] },
    { name: "RAM at 89.9 % never starts", readings: times(8, { mem: 89.9 }), sent: [] },
    {
      name: "one RAM sample below 90 % holds the start back until it is more than 5 minutes old",
      readings: [...times(2, { mem: 90 }), { mem: 89.9 }, ...times(6, { mem: 90 })],
      sent: [[9, RAM]],
    },
    {
      name: "RAM stays open at 85 % and ends below it",
      readings: [...times(5, { mem: 90 }), { mem: 85 }, { mem: 84.9 }, { mem: 84.9 }],
      sent: [[5, RAM], [7, RAM_OK]],
    },
    {
      name: "a RAM value that is not reported does not end the problem",
      readings: [...times(5, { mem: 90 }), ...times(3, { mem: null })],
      sent: [[5, RAM]],
    },
    {
      name: "a RAM value that is not reported does not start one",
      readings: [...times(4, { mem: 90 }), { mem: null }],
      sent: [],
    },
    {
      name: "a RAM value that is not reported holds the start back like a low one",
      readings: [...times(2, { mem: 90 }), { mem: null }, ...times(6, { mem: 90 })],
      sent: [[9, RAM]],
    },
    {
      name: "a sample with only the used or only the total memory does not end the problem",
      readings: [...times(5, { mem: 95 }), { memory: { usedMb: 100 } }, { memory: { totalMb: 1000 } }],
      sent: [[5, RAM]],
    },
    {
      name: "a sample with only the used memory does not start one",
      readings: [...times(4, { mem: 95 }), { memory: { usedMb: 950 } }],
      sent: [],
    },
    {
      name: "disk starts at 85 %, stays open at 83 % and ends below it",
      readings: [{ disk: 84 }, { disk: 85 }, { disk: 84 }, { disk: 83 }, { disk: 82 }],
      sent: [[2, DISK], [5, DISK_OK]],
    },
    {
      name: "a disk value that is not reported neither starts nor ends",
      readings: [{ disk: null }, { disk: 85 }, { disk: null }, { disk: 84 }],
      sent: [[2, DISK]],
    },
    { name: "2 failed samples do not make a server unreachable", readings: ["down", "down", {}], sent: [] },
    {
      name: "3 failed samples in a row do, until the first good one",
      readings: [...times(5, "down"), {}, {}],
      sent: [[3, LOST], [6, BACK]],
    },
    { name: "a good sample breaks the run", readings: ["down", "down", {}, "down", "down"], sent: [] },
    {
      name: "failed samples do not end a shortage",
      readings: [...times(5, { mem: 90, disk: 90 }), ...times(3, "down")],
      sent: [[1, DISK], [5, RAM], [8, LOST]],
    },
    { name: "CPU never alerts", readings: times(8, { cpu: 100 }), sent: [] },
  ])("$name", async ({ readings, sent }) => {
    const seen: Array<[number, string]> = [];
    for (const [index, next] of readings.entries()) {
      const before = received.length;
      await (index === 0 ? start(next) : sample(next));
      for (const title of titles().slice(before)) seen.push([index + 1, title]);
    }
    expect(samples).toHaveLength(readings.length);
    expect(seen).toEqual(sent);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("delivery", () => {
  const START = "srv-a: disk full";
  const END = "srv-a: disk back to normal";

  it("sends one start and one end, also across a restart of the panel", async () => {
    await start({ disk: 90 });
    await sample();
    await start();
    await sample();
    expect(titles()).toEqual([START]);
    await sample({ disk: 50 });
    await start();
    await sample();
    expect(titles()).toEqual([START, END]);
    expect(states.size).toBe(0);
  });

  it.each<{ name: string; failure: Reply; log: string }>([
    { name: "an error status", failure: 500, log: "HTTP 500" },
    { name: "a refusal", failure: 403, log: "HTTP 403" },
    { name: "a redirect", failure: 307, log: "HTTP 307" },
    { name: "a dropped connection", failure: "drop", log: "request failed" },
    { name: "no answer within 5 s", failure: "hang", log: "timed out" },
  ])("tries each message again with the next sample after $name", async ({ failure, log }) => {
    fakeTimeouts();
    /** One sample during which ntfy answers with `failure`. */
    async function failedAttempt(take: () => Promise<void>) {
      const count = received.length + 1;
      reply = failure;
      await take();
      if (failure !== "hang") return void expect(received).toHaveLength(count);
      await arrived(count);
      const errorCount = errors.mock.calls.length;
      await advance(4_999);
      expect(errors.mock.calls).toHaveLength(errorCount);
      await advance(1);
      // The aborted request rejects once its socket is gone.
      await until(() => errors.mock.calls.length > errorCount);
      expect(errors.mock.calls).toHaveLength(errorCount + 1);
    }
    await failedAttempt(() => start({ disk: 90 }));
    expect(errors.mock.calls).toEqual([[`[alerts] ntfy did not accept a message: ${log}`]]);
    errors.mockClear();
    await failedAttempt(() => sample());
    reply = 200;
    await sample();
    await sample();
    expect(titles()).toEqual([START, START, START]);

    errors.mockClear();
    received = [];
    await failedAttempt(() => sample({ disk: 50 }));
    await failedAttempt(() => sample());
    reply = 200;
    await sample();
    await sample();
    expect(titles()).toEqual([END, END, END]);
    expect(states.size).toBe(0);
    expect(elsewhereHits).toBe(0);
    expect(logged()).not.toMatch(/tk_secret_token|secret-topic|127\.0\.0\.1/);
  });

  it("sends nothing for a problem that ended before ntfy took its start message", async () => {
    reply = 500;
    await start({ disk: 90 });
    await sample({ disk: 50 });
    reply = 200;
    await sample();
    await sample();
    expect(titles()).toEqual([START]);
    expect(states.size).toBe(0);
  });

  it("keeps a problem that comes back open while its end message is not accepted", async () => {
    await start({ disk: 90 });
    reply = 500;
    await sample({ disk: 50 });
    reply = 200;
    await sample({ disk: 90 });
    await sample({ disk: 84 });
    expect(titles()).toEqual([START, END]);
    await sample({ disk: 50 });
    expect(titles()).toEqual([START, END, END]);
  });

  it("tries the end again with a sample that neither starts nor ends", async () => {
    await start({ disk: 90 });
    reply = 500;
    await sample({ disk: 50 });
    reply = 200;
    await sample({ disk: 84 });
    expect(titles()).toEqual([START, END, END]);
    expect(states.size).toBe(0);
  });

  it("tries the start again with a sample that neither starts nor ends", async () => {
    reply = 500;
    await start({ disk: 90 });
    reply = 200;
    await sample({ disk: 84 });
    expect(titles()).toEqual([START, START]);
    await sample({ disk: 50 });
    expect(titles()).toEqual([START, START, END]);
  });

  it("takes a 2xx answer as accepted while its body is unfinished", async () => {
    fakeTimeouts();
    reply = "unfinished";
    await start({ disk: 90 });
    // Before the 5 s timeout could end the request.
    await until(() => states.get("srv-a/disk")?.phase === "open");
    expect(states.get("srv-a/disk")?.phase).toBe("open");
    await advance(5_000);
    await sample();
    expect(titles()).toEqual([START]);
    expect(errors).not.toHaveBeenCalled();
  });

  // Later samples are stored while the first evaluation waits for ntfy; each
  // evaluation still judges the samples up to its own.
  it.each<{ name: string; later: Reading[]; sent: string[] }>([
    {
      name: "the RAM window",
      later: [...times(4, { disk: 90, mem: 95 }), { disk: 90, mem: 86 }],
      sent: [START, "srv-a: RAM high"],
    },
    {
      name: "the run of failed samples",
      later: [...times(3, "down"), { disk: 90 }],
      sent: [START, "srv-a: unreachable", "srv-a: reachable again"],
    },
  ])("leaves newer samples out of $name", async ({ later, sent }) => {
    reply = "hold";
    await start({ disk: 90, mem: 95 });
    await arrived(1);
    for (const next of later) await sample(next);
    await release(200);
    expect(titles()).toEqual(sent);
  });

  const keys = () => [...states.keys()];
  /** Samples until the RAM shortage is 4 samples old, then holds the message of the 5th. */
  async function heldRamStart() {
    await start({ mem: 95 });
    for (let i = 0; i < 3; i++) await sample();
    reply = "hold";
    await sample({ mem: 95, disk: 90 });
  }

  // The evaluation waits for ntfy with the RAM message; `meanwhile` happens, and
  // the same evaluation still has the disk or the unreachable message ahead.
  it.each<{
    name: string;
    arrange: () => Promise<void>;
    meanwhile: () => void;
    status: number;
    sent: string[];
    left: string[];
  }>([
    {
      name: "its stored problems are gone before a retry",
      arrange: async () => {
        reply = 500;
        await start({ mem: 95, disk: 90 });
        for (let i = 0; i < 4; i++) await sample();
        await sample("down");
        await sample("down");
        received = [];
        reply = "hold";
        // The third failed sample: the unreachable problem is due as well.
        await sample("down");
      },
      meanwhile: () => states.clear(),
      status: 500,
      sent: ["srv-a: RAM high"],
      left: [],
    },
    {
      name: "alerts are turned off before a new problem",
      arrange: heldRamStart,
      meanwhile: () => (servers[0].alertsEnabled = false),
      status: 500,
      sent: ["srv-a: RAM high"],
      left: ["srv-a/memory"],
    },
    {
      name: "alerts are turned off before a new problem, with an end message still due",
      arrange: async () => {
        await start("down");
        await sample();
        await sample();
        reply = 500;
        for (let i = 0; i < 6; i++) await sample({ mem: 95 });
        received = [];
        reply = "hold";
        await sample({ mem: 95, disk: 90 });
      },
      meanwhile: () => (servers[0].alertsEnabled = false),
      status: 500,
      sent: ["srv-a: RAM high"],
      left: ["srv-a/unreachable", "srv-a/memory"],
    },
    {
      name: "alerts were turned off and on, seen when a start is accepted",
      arrange: heldRamStart,
      meanwhile: () => states.clear(),
      status: 200,
      sent: ["srv-a: RAM high"],
      left: [],
    },
    {
      name: "alerts were turned off and on, seen when an end is accepted",
      arrange: async () => {
        await start({ mem: 95 });
        for (let i = 0; i < 4; i++) await sample();
        received = [];
        reply = "hold";
        await sample({ mem: 50, disk: 90 });
      },
      meanwhile: () => states.clear(),
      status: 200,
      sent: ["srv-a: RAM back to normal"],
      left: [],
    },
    {
      name: "the unreachable alert is turned off before it is due",
      arrange: async () => {
        reply = 500;
        await start({ mem: 95 });
        for (let i = 0; i < 4; i++) await sample();
        await sample("down");
        await sample("down");
        received = [];
        reply = "hold";
        await sample("down");
      },
      meanwhile: () => (servers[0].alertUnreachable = false),
      status: 500,
      sent: ["srv-a: RAM high"],
      left: ["srv-a/memory"],
    },
  ])("sends nothing more when $name", async ({ arrange, meanwhile, status, sent, left }) => {
    await arrange();
    await arrived(1);
    meanwhile();
    await release(status);
    expect(titles()).toEqual(sent);
    expect(keys()).toEqual(left);
  });

  it("does not send a message twice while ntfy is slow to answer", async () => {
    reply = "hold";
    await start({ disk: 90 });
    await arrived(1);
    await sample();
    reply = 200;
    held[0].writeHead(200).end();
    // Long enough for a second request, were one to be sent.
    await new Promise((resolve) => realSetTimeout(resolve, 100));
    await settle();
    expect(titles()).toEqual([START]);
  });

  it("samples every server each minute while ntfy hangs", async () => {
    // More servers than are sampled at a time, and a timeout that never fires.
    servers = Array.from({ length: 10 }, (_, i) => server(`srv-${i}`));
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    reply = "hang";
    await start({ disk: 90 });
    await arrived(10);
    await sample();
    await sample();
    expect(samples).toHaveLength(30);
    expect(received).toHaveLength(10);

    // Once ntfy gives up on them, the waiting evaluations run: each server's
    // start is sent again and accepted.
    reply = 200;
    ntfy.closeAllConnections();
    await arrived(20);
    await settle();
    expect(new Set(received.slice(10).map((r) => r.body.title)).size).toBe(10);
  });

  it("logs a database error of an evaluation and evaluates the next sample", async () => {
    const boom = new Error("db down");
    vi.mocked(prisma.server.findUnique).mockRejectedValueOnce(boom);
    await start({ disk: 90 });
    expect(errors.mock.calls).toEqual([["[alerts] evaluating server srv-a failed:", boom]]);
    await sample();
    expect(titles()).toEqual([START]);
  });
});

describe("the message", () => {
  // The name is a panel user's text: it may break no line and set no field.
  const NAME = 'Zürich 服务器\r\n","topic":"other\u2028x\u2029y';

  it.each([
    { name: "with a token", token: "tk_secret_token", authorization: "Bearer tk_secret_token" },
    { name: "without one", token: "", authorization: undefined },
  ])("goes as JSON to NTFY_URL $name", async ({ token, authorization }) => {
    Object.assign(cfg, { NTFY_URL: `${base}/sub/`, NTFY_TOKEN: token });
    servers = [server("srv-a", { name: NAME })];
    await start({ disk: 90 });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: "POST", path: "/sub/" });
    expect(received[0].headers["content-type"]).toBe("application/json");
    expect(received[0].headers.authorization).toBe(authorization);
    expect(received[0].body).toEqual({
      topic: "secret-topic",
      title: 'Zürich 服务器 ","topic":"other x y: disk full',
      message: "The disk is at or above 85 %.",
    });
  });

  it.each(["NTFY_URL", "NTFY_TOPIC"] as const)("is not sent and nothing is stored without %s", async (unset) => {
    cfg[unset] = "";
    await start({ disk: 90 });
    await sample();
    expect(samples).toHaveLength(2);
    expect(received).toEqual([]);
    expect(states.size).toBe(0);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("which servers alert", () => {
  it.each<{ name: string; row: Partial<Server>; listed: string[] }>([
    { name: "a server with an owner", row: { userId: "user-a" }, listed: [] },
    { name: "a server with an owner next to a listed one", row: { userId: "user-a" }, listed: ["srv", "srv-ab"] },
    { name: "a server with alerts off", row: { alertsEnabled: false }, listed: [] },
    { name: "a listed server with alerts off", row: { userId: "user-a", alertsEnabled: false }, listed: ["srv-a"] },
  ])("$name does not", async ({ row, listed }) => {
    cfg.ALERT_SERVER_IDS = listed;
    servers = [server("srv-a", row)];
    // An owned server's private relay address is refused, so its samples fail.
    await start("down");
    await sample();
    await sample();
    await sample();
    expect(samples).toHaveLength(4);
    expect(received).toEqual([]);
    expect(states.size).toBe(0);
  });

  it.each([
    ["with an owner that is listed", "user-a"],
    ["without an owner while others are listed", null],
  ])("a server %s does", async (_name, userId) => {
    cfg.ALERT_SERVER_IDS = ["srv-b", ...(userId ? ["srv-a"] : [])];
    servers = [server("srv-a", { userId })];
    await start("down");
    await sample();
    await sample();
    expect(titles()).toEqual(["srv-a: unreachable"]);
  });

  // An owned server is measured only through a relay the operator also listed:
  // its relay name resolves to a private address here, so with an id on the
  // alert list alone every sample of it is refused and stored as a failed one.
  // Which of the two lists holds the id is what such a server can report.
  it.each<{ name: string; userId: string | null; alertListed: boolean; trustedListed: boolean; sent: string[] }>([
    { name: "an owner with its id on neither list", userId: "user-a", alertListed: false, trustedListed: false, sent: [] },
    {
      name: "an owner with its id on the alert list only",
      userId: "user-a",
      alertListed: true,
      trustedListed: false,
      sent: ["srv-a: unreachable"],
    },
    {
      name: "an owner with its id on both lists",
      userId: "user-a",
      alertListed: true,
      trustedListed: true,
      sent: ["srv-a: disk full", "srv-a: RAM high"],
    },
    {
      name: "no owner and its id on neither list",
      userId: null,
      alertListed: false,
      trustedListed: false,
      sent: ["srv-a: disk full", "srv-a: RAM high"],
    },
  ])("alerts $name", async ({ userId, alertListed, trustedListed, sent }) => {
    cfg.ALERT_SERVER_IDS = alertListed ? ["srv-a"] : [];
    cfg.TRUSTED_RELAY_SERVER_IDS = trustedListed ? ["srv-a"] : [];
    servers = [server("srv-a", { userId })];
    await start({ mem: 95, disk: 90 });
    for (let i = 0; i < 4; i++) await sample();
    expect(titles()).toEqual(sent);
  });

  // An id taken off the list silences the server from the next sample: the open
  // problem is neither ended nor forgotten, and the server is evaluated again as
  // still open once the id is back. Nothing else is stored or sent meanwhile.
  it("an id taken off the list leaves an open problem of an owned server standing", async () => {
    cfg.ALERT_SERVER_IDS = ["srv-a"];
    cfg.TRUSTED_RELAY_SERVER_IDS = ["srv-a"];
    servers = [server("srv-a", { userId: "user-a" })];
    await start({ disk: 90 });
    expect(titles()).toEqual(["srv-a: disk full"]);
    cfg.ALERT_SERVER_IDS = [];
    // Off the list, and with alerts turned off too: neither forgets the problem.
    await sample({ disk: 50 });
    servers[0].alertsEnabled = false;
    await sample({ disk: 50 });
    expect(titles()).toEqual(["srv-a: disk full"]);
    expect([...states.keys()]).toEqual(["srv-a/disk"]);
    cfg.ALERT_SERVER_IDS = ["srv-a"];
    servers[0].alertsEnabled = true;
    await sample({ disk: 50 });
    expect(titles()).toEqual(["srv-a: disk full", "srv-a: disk back to normal"]);
    expect(states.size).toBe(0);
  });

  // The two alert-state deletes of alerts.ts, on a server without an owner and
  // on an owned one. The owned server is listed in both id lists: its RAM and
  // disk are only read when the sampler may connect to its relay.
  it.each<{
    name: string;
    field: "alertsEnabled" | "alertUnreachable";
    problem: Reading;
    title: string;
    row: Partial<Server>;
    listed: boolean;
  }>([
    { field: "alertsEnabled", problem: { disk: 90 }, title: "srv-a: disk full", row: {}, listed: false, name: "on a server without an owner" },
    {
      field: "alertsEnabled",
      problem: { disk: 90 },
      title: "srv-a: disk full",
      row: { userId: "user-a" },
      listed: true,
      name: "on an owned server listed in both id lists",
    },
    { field: "alertUnreachable", problem: "down", title: "srv-a: unreachable", row: {}, listed: false, name: "on a server without an owner" },
    {
      field: "alertUnreachable",
      problem: "down",
      title: "srv-a: unreachable",
      row: { userId: "user-a" },
      listed: true,
      name: "on an owned server listed in both id lists",
    },
  ])("turning $field off forgets the open problem without a message, $name", async ({ field, problem, title, row, listed }) => {
    cfg.ALERT_SERVER_IDS = listed ? ["srv-a"] : [];
    cfg.TRUSTED_RELAY_SERVER_IDS = listed ? ["srv-a"] : [];
    servers = [server("srv-a", row)];
    await start(problem);
    await sample();
    await sample();
    servers[0][field] = false;
    await sample();
    expect(states.size).toBe(0);
    servers[0][field] = true;
    await sample();
    expect(titles()).toEqual([title, title]);
  });

  it("a server without the unreachable alert still alerts on RAM and disk", async () => {
    servers = [server("srv-a", { alertUnreachable: false })];
    await start({ mem: 95, disk: 90 });
    for (let i = 0; i < 4; i++) await sample();
    for (let i = 0; i < 4; i++) await sample("down");
    expect(titles()).toEqual(["srv-a: disk full", "srv-a: RAM high"]);
    expect([...states.keys()].sort()).toEqual(["srv-a/disk", "srv-a/memory"]);
  });
});

describe("failed samples during an install or relay update", () => {
  const LOST = ["srv-a: unreachable"];

  it.each(["reinstall", "update-image", "self-update"])("do not count while a %s runs", async (kind) => {
    activeInstalls.add(`${kind}:srv-a`);
    await start("down");
    for (let i = 0; i < 4; i++) await sample();
    activeInstalls.clear();
    await sample();
    await sample();
    expect(titles()).toEqual([]);
    await sample();
    expect(titles()).toEqual(LOST);
  });

  it.each<{ name: string; before: () => void; during: () => void }>([
    {
      name: "starts",
      before: () => activeInstalls.clear(),
      during: () => activeInstalls.add("reinstall:srv-a"),
    },
    {
      name: "ends",
      before: () => activeInstalls.add("reinstall:srv-a"),
      during: () => activeInstalls.clear(),
    },
  ])("do not count when the install $name while the relay is asked", async ({ before, during }) => {
    onRelayRequest = during;
    before();
    await start("down");
    for (let i = 0; i < 3; i++) {
      before();
      await sample();
    }
    expect(samples).toHaveLength(4);
    expect(titles()).toEqual([]);
  });

  it("do not start a problem out of the failed samples before them", async () => {
    servers[0].alertsEnabled = false;
    await start("down");
    await sample();
    await sample();
    // Three counted failures are stored when alerts are turned on.
    servers[0].alertsEnabled = true;
    activeInstalls.add("reinstall:srv-a");
    await sample();
    expect(titles()).toEqual([]);
    activeInstalls.clear();
    await sample();
    expect(titles()).toEqual(LOST);
  });

  it("neither start a problem nor break the 5 minutes of a RAM shortage", async () => {
    await start({ mem: 90 });
    await sample();
    await sample();
    activeInstalls.add("update-image:srv-a");
    await sample("down");
    activeInstalls.clear();
    await sample({ mem: 90 });
    expect(titles()).toEqual([]);
    await sample();
    expect(titles()).toEqual(["srv-a: RAM high"]);
  });

  it("leave a good sample during an install to end the problem", async () => {
    await start("down");
    await sample();
    await sample();
    activeInstalls.add("self-update:srv-a");
    await sample();
    await sample({});
    expect(titles()).toEqual([...LOST, "srv-a: reachable again"]);
  });

  it("leave a good sample during an install to count for the RAM shortage", async () => {
    activeInstalls.add("update-image:srv-a");
    await start({ mem: 90 });
    for (let i = 0; i < 4; i++) await sample();
    expect(titles()).toEqual(["srv-a: RAM high"]);
  });
});
