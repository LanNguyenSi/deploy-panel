/**
 * Stores the CPU, RAM and disk history of every server with a relay. Started
 * once at boot next to the scheduler (lib/boot.ts); it is the only writer of
 * `ServerMetricSample`.
 *
 * Every minute each server with a `relayUrl` is asked for `GET /api/system`,
 * at most `SAMPLE_CONCURRENCY` at a time, and one row is stored per server,
 * also for a failed request. A server whose previous sample is still queued or
 * running is left out of the round, so two samples of one server never
 * overlap. Rows older than the retention are deleted hourly. Each stored row
 * is handed to the alert evaluator (lib/alerts.ts), without waiting for it.
 *
 * It never writes `Server.status` or `lastSeenAt`: services/server-status.ts
 * owns those.
 *
 * A server whose relay role is not known is also asked for `GET /api/health`,
 * after a good sample and at most once an hour, and what it says about itself is
 * stored by lib/relay-role.ts.
 */
import { prisma } from "./prisma.js";
import { relayFetch } from "./relay-fetch.js";
import { readRelayJson } from "./relay-body.js";
import { openRelayToken } from "./relay-token.js";
import { connectGuardRequired } from "./connect-guard.js";
import { applyReportedRole } from "./relay-role.js";
import { createAlertEvaluator, type StoredSample } from "./alerts.js";
import { isServerMutating } from "../services/active-installs.js";
import { assertServerTargetsAllowed } from "../services/probe-guard.js";

const SAMPLE_INTERVAL_MS = 60_000;
const SAMPLE_CONCURRENCY = 8;
const RELAY_TIMEOUT_MS = 5_000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const ROLE_ASK_INTERVAL_MS = 60 * 60 * 1000;
/** Bound on a reported memory size, so the database can average the column. */
const MAX_MEMORY_MB = 2_147_483_647;

interface SampledServer {
  id: string;
  userId: string | null;
  relayUrl: string | null;
  relayToken: string | null;
  relayRole: string | null;
}

interface SampleValues {
  cpuPercent: number | null;
  memoryUsedMb: number | null;
  memoryTotalMb: number | null;
  diskPercent: number | null;
}

const NO_VALUES: SampleValues = {
  cpuPercent: null,
  memoryUsedMb: null,
  memoryTotalMb: null,
  diskPercent: null,
};

/** A number from 0 to a finite `max`, anything else (NaN and Infinity too) null. */
function inRange(value: unknown, max: number): number | null {
  return typeof value === "number" && value >= 0 && value <= max ? value : null;
}

/**
 * A memory size in whole MB. A tiny fraction of a MB would make the database's
 * used-over-total division underflow, which fails the whole history query.
 */
function wholeMb(value: unknown, max: number): number | null {
  const mb = inRange(value, max);
  return mb === null ? null : Math.round(mb);
}

/** The relay sends the disk usage as `df` prints it, for example `42%`. */
function diskPercentOf(value: unknown): number | null {
  const match = typeof value === "string" ? /^(\d+)%$/.exec(value) : null;
  return match ? inRange(Number(match[1]), 100) : null;
}

/**
 * The stored values of a `/api/system` answer. The relay is not trusted: each
 * value is checked on its own, so one bad value does not drop the others.
 */
function valuesOf(body: Record<string, any>): SampleValues {
  const rawTotal = inRange(body.memory?.totalMb, MAX_MEMORY_MB);
  const total = wholeMb(rawTotal, MAX_MEMORY_MB);
  return {
    cpuPercent: inRange(body.cpu?.usage, 100),
    // A total of 0 is the relay's answer for memory it could not read, so its used value says nothing.
    // Used is checked against the total as sent, then rounded: an equal fractional pair stays.
    memoryUsedMb: total === 0 ? null : wholeMb(body.memory?.usedMb, rawTotal ?? MAX_MEMORY_MB),
    memoryTotalMb: total || null,
    diskPercent: diskPercentOf(body.disk?.percent),
  };
}

function relayHeaders(server: SampledServer): Record<string, string> {
  const token = openRelayToken(server.relayToken);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Asks the relay once. Throws for every reason that makes the sample a failed one. */
async function readValues(server: SampledServer): Promise<SampleValues> {
  // The same private-target check the scheduler applies to an owned server.
  if (server.userId) {
    const check = await assertServerTargetsAllowed({ isAdmin: false }, { relayUrl: server.relayUrl }, server.id);
    if (!check.ok) throw new Error(`relay target refused: ${check.reason}`);
  }

  const response = await relayFetch(
    server,
    "/api/system",
    { headers: relayHeaders(server), signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) },
    { guarded: connectGuardRequired(server) },
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`relay answered ${response.status}`);
  }
  const body = await readRelayJson(response);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("relay answer is not an object");
  }
  return valuesOf(body);
}

/** Asks a relay whose role is not known for it, on the authenticated endpoint. Never rejects. */
async function askRole(server: SampledServer): Promise<void> {
  let health: unknown;
  try {
    const response = await relayFetch(
      server,
      "/api/health",
      { headers: relayHeaders(server), signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) },
      { guarded: connectGuardRequired(server) },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    health = await readRelayJson(response);
  } catch {
    return; // The next try is an hour away.
  }
  try {
    await applyReportedRole(server.id, server.relayUrl, health);
  } catch (err) {
    console.error(`[metrics] storing the relay role of server ${server.id} failed:`, err);
  }
}

/** One sample of one server; true when the relay answered it. Never rejects. */
async function sampleServer(server: SampledServer, alert: (sample: StoredSample) => void): Promise<boolean> {
  const takenAt = new Date();
  // An install or update that starts or ends while the relay is asked counts too.
  const mutating = isServerMutating(server.id);
  let values: SampleValues | null = null;
  try {
    values = await readValues(server);
  } catch {
    // Stored below as a failed sample.
  }
  const duringInstall = values === null && (mutating || isServerMutating(server.id));
  const sample = { serverId: server.id, takenAt, reachable: values !== null, ...(values ?? NO_VALUES) };
  try {
    await prisma.serverMetricSample.create({
      data: { ...sample, ...(duringInstall ? { duringInstall } : {}) },
    });
    alert({ ...sample, duringInstall });
  } catch (err) {
    // A foreign key failure: the server was deleted after it was listed.
    if ((err as { code?: string }).code !== "P2003") {
      console.error(`[metrics] storing a sample of server ${server.id} failed:`, err);
    }
    return false;
  }
  return values !== null;
}

/** Runs at most `max` of the given tasks at a time, in the order they arrive. */
function createLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (task: () => Promise<void>): Promise<void> => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      await task();
    } finally {
      // A waiting task takes over this slot, so `active` stays as it is.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

async function pruneOldSamples(): Promise<void> {
  try {
    await prisma.serverMetricSample.deleteMany({
      where: { takenAt: { lt: new Date(Date.now() - RETENTION_MS) } },
    });
  } catch (err) {
    console.error("[metrics] deleting old samples failed:", err);
  }
}

export function startMetricsSampler(): void {
  const limit = createLimiter(SAMPLE_CONCURRENCY);
  const alert = createAlertEvaluator();
  /** Servers whose sample is queued or running. */
  const busy = new Set<string>();
  /** When a server was last asked for its relay role. */
  const roleAskedAt = new Map<string, number>();

  const sampleOne = async (server: SampledServer): Promise<void> => {
    if (!(await sampleServer(server, alert))) return;
    // The role is asked for only with a token: the public health answer has none.
    if (server.relayRole !== null || !server.relayToken) return;
    if (Date.now() - (roleAskedAt.get(server.id) ?? -Infinity) < ROLE_ASK_INTERVAL_MS) return;
    roleAskedAt.set(server.id, Date.now());
    await askRole(server);
  };

  // Neither function handed to setInterval rejects: an unhandled rejection
  // would end the process (see the sweep in lib/scheduler.ts).
  const sampleAll = async (): Promise<void> => {
    try {
      const servers = await prisma.server.findMany({
        where: { relayUrl: { not: null } },
        select: { id: true, userId: true, relayUrl: true, relayToken: true, relayRole: true },
      });
      await Promise.all(
        servers
          .filter((server) => !busy.has(server.id))
          .map(async (server) => {
            busy.add(server.id);
            await limit(() => sampleOne(server));
            busy.delete(server.id);
          }),
      );
    } catch (err) {
      console.error("[metrics] sampling round failed:", err);
    }
  };

  console.log("[metrics] Started, sampling every server with a relay every 60s");
  setInterval(sampleAll, SAMPLE_INTERVAL_MS);
  setInterval(pruneOldSamples, PRUNE_INTERVAL_MS);
  void sampleAll();
  void pruneOldSamples();
}
