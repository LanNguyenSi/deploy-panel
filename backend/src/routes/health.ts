import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { prisma } from "../lib/prisma.js";

// Relative to this module file: src/routes/ and dist/routes/ both sit two
// levels below backend/, and backend/package.json is next to dist/ in the
// runtime stage of backend/Dockerfile, so one path serves tests and the image.
const { version } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string };

/** How long the readiness probe waits for its query before answering 503. */
export const READY_TIMEOUT_MS = 2000;

type ReadyOutcome = "ready" | "error" | "timeout";

interface InFlightQuery {
  /** performance.now() at query start: monotonic, immune to wall-clock steps. */
  startedAt: number;
  outcome: Promise<"ready" | "error">;
}

export interface HealthRouterOptions {
  /** Readiness query timeout in milliseconds (default {@link READY_TIMEOUT_MS}). */
  timeoutMs?: number;
}

/**
 * Builds the health router.
 *
 * `GET /` is the liveness probe: it proves the process is up and never
 * touches the database. Docker, compose, the relay and CI all use it.
 *
 * `GET /ready` is the readiness probe: 200 when a trivial query completes
 * within the timeout, 503 otherwise. It is unauthenticated, so it is bounded:
 * concurrent requests share one in-flight query, and a query that has been
 * running longer than the timeout is not awaited again, a later request
 * answers 503 at once and no further query is issued until it settles. The
 * body never carries error text.
 */
export function createHealthRouter(options: HealthRouterOptions = {}): Hono {
  const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;
  const router = new Hono();
  let inFlight: InFlightQuery | null = null;
  let lastReported: ReadyOutcome = "ready";

  router.get("/", (c) => c.json({ status: "ok", version }));

  function startQuery(): InFlightQuery {
    const entry: InFlightQuery = {
      startedAt: performance.now(),
      outcome: Promise.resolve(prisma.$queryRaw`SELECT 1`).then(
        () => "ready" as const,
        (err: unknown) => {
          // Error class only: the message can carry the connection host or user.
          report("error", err instanceof Error ? err.constructor.name : typeof err);
          return "error" as const;
        },
      ),
    };
    // The slot clears when the query settles, not when a request gives up on
    // it, so a hung database never stacks queries and a late result is never
    // credited to a later request.
    void entry.outcome.finally(() => {
      if (inFlight === entry) inFlight = null;
    });
    return entry;
  }

  function report(outcome: ReadyOutcome, errorClass?: string): void {
    if (outcome === lastReported) return;
    lastReported = outcome;
    if (outcome === "ready") {
      console.warn("[health] readiness recovered");
    } else {
      console.error(`[health] readiness failed: ${outcome}${errorClass ? ` (${errorClass})` : ""}`);
    }
  }

  async function probe(): Promise<ReadyOutcome> {
    // A request that joins a running query waits only for what is left of the
    // timeout, so every answer arrives within `timeoutMs` of the query start.
    const remainingMs = inFlight ? timeoutMs - (performance.now() - inFlight.startedAt) : timeoutMs;
    if (remainingMs <= 0) return "timeout";
    inFlight ??= startQuery();
    const current = inFlight;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), remainingMs);
    });
    try {
      return await Promise.race([current.outcome, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  router.get("/ready", async (c) => {
    const outcome = await probe();
    if (outcome === "ready") {
      report("ready");
      return c.json({ status: "ready" });
    }
    if (outcome === "timeout") report("timeout");
    return c.json({ status: "not_ready" }, 503);
  });

  return router;
}

export const healthRouter = createHealthRouter();
