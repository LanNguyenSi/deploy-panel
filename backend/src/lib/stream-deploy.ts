import { prisma } from "./prisma.js";
import { guardedFetch } from "./guarded-fetch.js";
import {
  RELAY_ERROR_BODY_MAX_BYTES,
  RELAY_RESPONSE_MAX_BYTES,
  readRelayJson,
  readRelayText,
  relayBodyTooLarge,
} from "./relay-body.js";
import { BUILD_CACHE_PRUNE_STEP_NAME, hasRollbackOrFailedStep, isBuildCachePruneStep, recoverBrokenDeploy, registerActiveDeploy, releaseActiveDeploy } from "./deploy-recovery.js";
import { verifyDeployHealth } from "./post-deploy-gate.js";
import { keptHistoryWarning } from "./history-warning.js";
import { storableCommit, storableDuration } from "./storable.js";
import { provisionAndCheckAppSecrets, type ProvisionResult } from "./provision-secrets.js";
import { envUnreadableRelayMessage, RelayError } from "./relay.js";
import { InvalidAppNameError, relayAppPath } from "./relay-path.js";
import { openRelayToken, RelayTokenDecryptError } from "./relay-token.js";
import { isMetricsOnly, METRICS_ONLY_NOTE } from "./relay-role.js";
import {
  CONFLICT_STEP_KIND,
  PREFLIGHT_CHECK_KIND,
  ROLLBACK_HEALTH_STEP_NAME,
  blockedDeployLogSteps,
  classifyDeployOutcome,
  isBlockedDeployLog,
  type DeployLogStep as Step,
} from "./deploy-log.js";

// GET /api/v1/deploy/:id JSON.parses `deploy.log` inside a swallowing
// try/catch (routes/v1.ts) and so does the panel-UI equivalent
// (routes/deploys.ts): a bare string log fails that parse and the caller
// sees `steps: []` with no explanation. Every failure reason this module
// writes to `log` must therefore be a JSON-encoded single-element step
// array, never a bare string.
function failureStepLog(output: string): string {
  return JSON.stringify([{ name: "deploy", status: "failure", durationMs: 0, output }]);
}

/** How many recent deploys the fallback reads to find one that is not a blocked deploy. */
const STATUS_FALLBACK_LOOKBACK = 20;

/**
 * Silence limit of a streamed relay deploy once the stream has proven it sends
 * heartbeats, i.e. after the first SSE comment line (`: ping`) has been seen:
 * the panel gives up on the stream after this long without any bytes. Safe
 * only because agent-relay with the SSE heartbeat sends a `: ping` every 15 s
 * (several heartbeats of slack). Step events and other data do not switch to
 * this window: relays without the heartbeat send a few step events early and
 * then stay silent through the whole build. These windows bound silence
 * only; a stream that never goes quiet is bounded by the total ceiling
 * (STREAM_TOTAL_CEILING_MS) below.
 */
export const STREAM_IDLE_TIMEOUT_MS = 90_000;

/**
 * Silence limit for every wait until the heartbeat has been seen: the wait for
 * response headers and each gap between chunks. A relay without the heartbeat
 * (or a legacy JSON relay that sends its headers only at the end) can stay
 * silent for a whole build step, so this is the old fixed cap of 10 minutes,
 * now per gap: such a relay is never treated worse than before for any single
 * wait. Worst case before the first body byte: up to 10 minutes for the
 * headers and again up to 10 minutes for the first chunk.
 */
export const STREAM_FIRST_BYTE_TIMEOUT_MS = 600_000;

/**
 * Total wall-clock ceiling of a streamed relay deploy, measured from the
 * start of the dispatch. The two silence windows above only bound quiet
 * stretches, so a relay that keeps the stream technically alive forever
 * (heartbeats, or step events just inside the windows) but never finishes
 * would otherwise hold the deploy row `running` until the panel restarts.
 * This ceiling is deliberately generous: dropping a quiet stream is the
 * silence windows' job, this one only bounds a stream that is alive but
 * never completes. Like a silence timeout its abort rejects the pending
 * fetch or read, lands in streamDeploy's catch block (connection-lost
 * recovery), and carries its own reason so the log can tell the two apart.
 */
export const STREAM_TOTAL_CEILING_MS = 4 * 60 * 60 * 1000;

/**
 * The app status a blocked deploy must leave behind. A blocked deploy never
 * touched the app, so the card returns to what it showed before the dispatch
 * flipped it to `deploying`. Callers that captured that status pass it in; for
 * the rest (and for a `deploying` capture, i.e. an overlapping deploy) it is
 * derived from the most recent other finished deploy of the app that was not
 * itself blocked: an earlier blocked deploy says nothing about the app, so it
 * must not count as a failure. A blocked deploy is recognised by its log (see
 * isBlockedDeployLog).
 */
async function statusAfterBlocked(appId: string, deployId: string, previousStatus?: string): Promise<string> {
  if (previousStatus && previousStatus !== "deploying") return previousStatus;
  const recent = await prisma.deploy
    .findMany({
      where: { appId, id: { not: deployId }, status: { in: ["success", "failed"] } },
      orderBy: { createdAt: "desc" },
      take: STATUS_FALLBACK_LOOKBACK,
      select: { status: true, log: true },
    })
    .catch(() => []);
  const last = recent.find((d) => !isBlockedDeployLog(d.log));
  if (last?.status === "success") return "healthy";
  if (last?.status === "failed") return "unhealthy";
  return "unknown";
}

/**
 * Whether another Deploy row of the app is still `running`, i.e. the
 * `deploying` on the App row is owned by an in-flight deploy of this app
 * rather than left over from an interrupted one. The row being finalized is
 * excluded (it is `running` itself at this point), and the lookup is scoped
 * to the app: the only running row of a different deploy is no proof that
 * THIS app owns the card.
 */
async function anotherDeployRunning(appId: string, deployId: string): Promise<boolean> {
  try {
    const running = await prisma.deploy.findFirst({
      where: { appId, id: { not: deployId }, status: "running" },
      select: { id: true },
    });
    return running !== null;
  } catch {
    // A failed existence check must not become a status write that could
    // overwrite a card a live deploy owns: assume the deploy is running and
    // leave the App row alone. The stuck-sweep (startup.ts) stays the backstop.
    return true;
  }
}

/**
 * Terminal write for a deploy the relay refused at preflight. The deploy row
 * ends `failed` with the failed checks as its log; the App row is restored to
 * its pre-dispatch status (and `lastDeployAt` is left alone) because nothing
 * was deployed, unlike a real failure which marks the app `unhealthy`.
 * With `keepAppStatus` (set by the blocked callers when the captured status
 * is `deploying`, and by the relay-409 caller only after `anotherDeployRunning`
 * confirmed a running row of this app) the App row is not written at all: the
 * running deploy owns the card.
 */
async function finalizeBlockedDeploy(opts: {
  deployId: string;
  appId: string;
  previousStatus?: string;
  steps: Step[];
  commitBefore?: string | null;
  commitAfter?: string | null;
  duration: number;
  /**
   * Leave the App row untouched. Set when another deploy of the app is known
   * to be running: it already owns the card (`deploying`), so any settled
   * status written here would overwrite a deploy that is still in flight.
   */
  keepAppStatus?: boolean;
  /**
   * The relay refused the request as busy (409): the row never ran and is
   * stored as `kind: "refused"`, so it does not stand in for a newer deploy
   * of the app (deploy-recovery.ts, the app list, the dashboard).
   */
  refused?: boolean;
}): Promise<void> {
  await prisma.deploy.update({
    where: { id: opts.deployId },
    data: {
      status: "failed",
      ...(opts.refused ? { kind: "refused" } : {}),
      commitBefore: storableCommit(opts.commitBefore),
      commitAfter: storableCommit(opts.commitAfter),
      duration: storableDuration(opts.duration),
      log: JSON.stringify(opts.steps),
    },
  });
  if (opts.keepAppStatus) return;
  const restored = await statusAfterBlocked(opts.appId, opts.deployId, opts.previousStatus);
  await prisma.app.update({ where: { id: opts.appId }, data: { status: restored } });
}

export interface FinalizeDeployOpts {
  deployId: string;
  appId: string;
  serverId: string;
  appName: string;
  /** Did the relay report the deploy as successful (exit-code / step level)? */
  relaySuccess: boolean;
  commitBefore?: string | null;
  commitAfter?: string | null;
  duration?: number | null;
  steps: Step[];
  /** The relay's `historyWarning` as received, unchecked (see keptHistoryWarning). */
  historyWarning?: unknown;
}

/**
 * Single place that writes the terminal deploy + app status. When the relay
 * reported success we don't take that at face value: we run the post-deploy
 * health gate (container run-state + public-route probe) and DOWNGRADE to
 * failed/unhealthy if the app isn't actually serving. A relay-reported
 * failure is written straight through, there's nothing to second-guess,
 * except that a failure the relay rolled back from, with a passing rollback
 * health check, leaves the app `healthy` (see below).
 *
 * Centralising this means all three relay outcome shapes (SSE `done`, the
 * JSON fallback, and a stream that ends without a `done` event) gate
 * identically instead of each re-deriving success inline.
 */
export async function finalizeDeploy(opts: FinalizeDeployOpts): Promise<void> {
  const { deployId, appId, serverId, appName, relaySuccess } = opts;
  const steps: Step[] = [...opts.steps];
  let success = relaySuccess;

  if (relaySuccess) {
    const app = await prisma.app.findUnique({ where: { id: appId }, select: { liveUrl: true } });
    const verdict = await verifyDeployHealth({ serverId, appName, liveUrl: app?.liveUrl ?? null });
    // Non-fatal observations (e.g. an SSRF-refused route probe) are appended
    // so the operator sees them whether or not the gate passed.
    const noteSuffix = verdict.notes?.length ? ` [${verdict.notes.join("; ")}]` : "";
    if (verdict.healthy) {
      steps.push({
        name: "post-deploy health gate",
        status: "success",
        durationMs: 0,
        // An `unconfirmed` pass means the window exhausted with health still
        // unresolved — the unconditional "healthy run state" sentence would
        // contradict the note it carries, so qualify the wording.
        output: verdict.unconfirmed
          ? `Passed optimistically without positive health confirmation${noteSuffix}`
          : `Containers in a healthy run state and public route reachable${noteSuffix}`,
      });
    } else {
      success = false;
      steps.push({
        name: "post-deploy health gate",
        status: "failure",
        durationMs: 0,
        output: `${verdict.reason ?? "Post-deploy verification failed"}${noteSuffix}`,
      });
      console.log(`[post-deploy-gate] ${appName}: deploy reported success but is unhealthy — ${verdict.reason}`);
    }
  }

  await prisma.deploy.update({
    where: { id: deployId },
    data: {
      status: success ? "success" : "failed",
      // Prisma skips a column passed `undefined` and clears one passed `null`.
      // The stream-end path passes undefined (no commit info to write); the
      // others pass resolved values (possibly null).
      commitBefore: storableCommit(opts.commitBefore),
      commitAfter: storableCommit(opts.commitAfter),
      duration: storableDuration(opts.duration),
      log: JSON.stringify(steps),
      historyWarning: keptHistoryWarning(opts.historyWarning),
    },
  });
  // A failed deploy whose relay rolled back AND passed its `rollback: health
  // check` step leaves the previous version serving: the app is up, so it must
  // not read as an outage. No new version shipped, so lastDeployAt stays as it
  // was (same as deploy-recovery.ts). The deploy row above stays `failed`.
  // Healthy is never assumed without the step: classifyDeployOutcome returns
  // `outage` for every other failed shape (no step, failed step, older relay).
  // A relay success that the post-deploy gate downgraded is excluded: the gate
  // just found the app not serving.
  if (!relaySuccess && classifyDeployOutcome("failed", steps) === "rolled_back_healthy") {
    await prisma.app.update({ where: { id: appId }, data: { status: "healthy" } });
    return;
  }
  await prisma.app.update({
    where: { id: appId },
    data: { status: success ? "healthy" : "unhealthy", lastDeployAt: new Date() },
  });
}

/**
 * Deploy via SSE stream from relay — updates DB per step in real-time.
 * Falls back to recovery if connection drops.
 */
export async function streamDeploy(opts: {
  serverId: string;
  deployId: string;
  appId: string;
  appName: string;
  relayUrl: string;
  relayToken: string | null;
  /** The stored role of the server; a device is refused before any request. */
  relayRole: string | null;
  body: { branch?: string; force?: boolean };
  /** Override of the two silence windows and the total ceiling; for tests only. */
  timeouts?: { firstByteMs?: number; idleMs?: number; totalCeilingMs?: number };
  /** App status before the dispatch set it to `deploying`; restored if the deploy is blocked by preflight. */
  previousStatus?: string;
  /**
   * Resolve the relay host inside the connection and refuse private, loopback
   * or reserved addresses. Callers set it from `connectGuardRequired(serverRow)`.
   */
  connectGuard?: boolean;
}) {
  const { serverId, deployId, appId, appName, relayUrl, relayToken, body, previousStatus } = opts;
  const firstByteMs = opts.timeouts?.firstByteMs ?? STREAM_FIRST_BYTE_TIMEOUT_MS;
  const idleMs = opts.timeouts?.idleMs ?? STREAM_IDLE_TIMEOUT_MS;
  const totalCeilingMs = opts.timeouts?.totalCeilingMs ?? STREAM_TOTAL_CEILING_MS;
  const startedAt = Date.now();
  const steps: StreamStep[] = [];

  // Marks this deploy as owned by THIS process for as long as the try below
  // runs (cleared in the finally regardless of outcome). startup.ts's
  // periodic stuck-sweep reads this set to tell a genuinely long-running
  // deploy apart from one orphaned by a process restart.
  registerActiveDeploy(deployId);

  // The one AbortController every stream timer aborts, and the total ceiling
  // (see STREAM_TOTAL_CEILING_MS). The ceiling is armed HERE, at the start of
  // the dispatch, and is never re-armed or disarmed until the finally: unlike
  // the idle timer it is wall-clock, so it keeps running while an event is
  // handled. If it fires before the fetch is issued, the already-aborted
  // signal rejects that fetch immediately, which lands in the catch block
  // below like any other abort.
  const idle = new AbortController();
  const ceilingTimer = setTimeout(
    () => idle.abort(new Error(`relay stream exceeded the total ceiling of ${totalCeilingMs / 1000}s`)),
    totalCeilingMs,
  );

  // Idle timer of the streaming fetch (see STREAM_FIRST_BYTE_TIMEOUT_MS and STREAM_IDLE_TIMEOUT_MS); cleared in
  // the finally on every exit path.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    // The deploy request below is built here, past the guard of the shared
    // relay call, so a device is refused here too. Nothing ran: the app keeps
    // its previous status.
    if (isMetricsOnly(opts)) {
      steps.push({
        name: "server-role",
        kind: PREFLIGHT_CHECK_KIND,
        status: "failure",
        durationMs: 0,
        message: METRICS_ONLY_NOTE,
        output: METRICS_ONLY_NOTE,
      });
      await finalizeBlockedDeploy({
        deployId,
        appId,
        previousStatus,
        steps,
        duration: Date.now() - startedAt,
        keepAppStatus: previousStatus === "deploying",
      });
      return;
    }

    // Provision panel-managed secrets into the relay's .env BEFORE compose
    // runs, and check whether every app-declared required env key resolves.
    // See lib/provision-secrets.ts — this is what makes a stored secret
    // survive `git clean -fdx` on the VPS instead of depending on a
    // hand-written, untracked .env. A relay 409 here means the relay cannot
    // read the app's .env file at all (e.g. it is a symlink): nothing ran
    // and nothing can be provisioned or checked, so the deploy ends blocked
    // with the relay's message, like the missing-keys branch below. Every
    // other round-trip failure (relay unreachable, 5xx, network error)
    // falls through to the existing catch block below, which already routes
    // through recoverBrokenDeploy.
    const appMeta = await prisma.app.findUnique({
      where: { id: appId },
      select: { requiredEnvKeys: true },
    });
    const requiredKeys = appMeta?.requiredEnvKeys ?? [];

    let provision: ProvisionResult;
    try {
      provision = await provisionAndCheckAppSecrets({ serverId, appId, appName, requiredKeys });
    } catch (err) {
      const unreadable = envUnreadableRelayMessage(err);
      if (!unreadable) throw err;
      // The panel's own preflight refused the deploy: nothing ran, so the
      // app keeps its previous status (same rule as a relay-blocked deploy)
      // and the step carries the preflight-check marker. This is NOT a lost
      // connection: recoverBrokenDeploy must not run (the throw above keeps
      // every other error on that path).
      steps.push({ name: "env-preflight", kind: PREFLIGHT_CHECK_KIND, status: "failure", durationMs: 0, message: unreadable, output: unreadable });
      console.log(`[stream-deploy] ${appName}: blocked before deploy: ${unreadable}`);
      await finalizeBlockedDeploy({
        deployId,
        appId,
        previousStatus,
        steps,
        duration: Date.now() - startedAt,
        keepAppStatus: previousStatus === "deploying",
      });
      return;
    }
    if (provision.provisionedKeys.length > 0) {
      steps.push({
        name: "provision-secrets",
        status: "success",
        durationMs: 0,
        output: provision.wrote
          ? `Provisioned ${provision.provisionedKeys.length} panel-managed secret(s): ${provision.provisionedKeys.join(", ")}`
          : `${provision.provisionedKeys.length} panel-managed secret(s) already up to date`,
      });
    }

    if (provision.missing.length > 0) {
      const message = `Missing required env key(s): ${provision.missing.join(", ")}`;
      // The panel's own preflight refused the deploy: nothing ran, so the
      // app keeps its previous status (same rule as a relay-blocked deploy)
      // and the step carries the preflight-check marker.
      steps.push({ name: "env-preflight", kind: PREFLIGHT_CHECK_KIND, status: "failure", durationMs: 0, message, output: message });
      console.log(`[stream-deploy] ${appName}: blocked before deploy — ${message}`);
      await finalizeBlockedDeploy({
        deployId,
        appId,
        previousStatus,
        steps,
        duration: Date.now() - startedAt,
        keepAppStatus: previousStatus === "deploying",
      });
      return;
    }

    // X-Deploy-Id ties the relay's history entry to THIS panel deploy row, so
    // the stuck-sweep and connection-lost recovery can find it by id
    // (deploy-target.ts). A relay 400 for the id lands in the 4xx branch below.
    const headers: Record<string, string> = { "Content-Type": "application/json", "X-Deploy-Id": deployId };
    if (relayToken) headers["Authorization"] = `Bearer ${openRelayToken(relayToken)}`;

    // Silence limits instead of a fixed per-wait cap (the total ceiling, armed
    // at the start of the dispatch above, bounds the whole deploy). The timer
    // runs only while the panel waits on the relay: the fetch until response
    // headers, a body read of a JSON or error response, and each
    // `reader.read()` of the stream. It is cleared as soon as a read returns,
    // so time spent handling an event (a `done` can run the post-deploy health
    // check for minutes) never counts as relay silence. Until a `: ping`
    // comment line has been seen the long window applies (firstByteMs); after
    // it, the short one (idleMs), which relies on the relay's heartbeat. A timeout
    // rejects the fetch or the read and lands in the catch block below
    // (connection-lost recovery), like the old fixed timeout did.
    const armIdleTimer = (ms: number) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(new Error(`no data from the relay for ${ms / 1000}s`)), ms);
    };
    const disarmIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    armIdleTimer(firstByteMs);

    const deployUrl = `${relayUrl}${relayAppPath(appName, "/deploy", "?stream=true")}`;
    const deployInit: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: idle.signal,
      // A relay that redirects could send the panel to an address the
      // non-admin target guard never saw; a 3xx falls into the generic
      // "Relay returned <status>" error below.
      redirect: "manual",
    };
    // A guarded server connects through the checking lookup (it never follows
    // a redirect either); everyone else keeps the plain fetch.
    const res = opts.connectGuard ? await guardedFetch(deployUrl, deployInit) : await fetch(deployUrl, deployInit);
    armIdleTimer(firstByteMs);

    // A 4xx here means the relay received and definitively rejected the
    // deploy request (e.g. unknown app, bad branch), not a connection
    // that dropped mid-flight. Routing that into the catch block's
    // recoverBrokenDeploy would run the post-deploy health probe against
    // whatever the PREVIOUS successful deploy left running, greenwashing a
    // real rejection into a "success" row (the bug PR #124 fixed for
    // rollback; see routes/v1.ts and routes/apps.ts's rollback routes).
    // Mark the deploy failed directly and return without recovery. 5xx and
    // a missing body (relay accepted but sent nothing usable) still fall
    // through to the generic throw below, which the catch block routes
    // through recoverBrokenDeploy: those cases can't be told apart from a
    // dropped connection.
    if (!res.ok && res.status >= 400 && res.status < 500) {
      // The relay's reason is only shown as text: cut at the error-body cap.
      const bodyText = await readRelayText(res, { maxBytes: RELAY_ERROR_BODY_MAX_BYTES, truncate: true })
        .catch(() => "")
        .finally(disarmIdleTimer);
      const reason = `Relay rejected the deploy: ${res.status} ${bodyText || res.statusText}`;
      // 409: the relay is busy (another deploy is running, or a self-update)
      // and refused the request. Nothing was deployed by this request, so the
      // row is stored as `refused` and the app keeps its previous status
      // instead of turning unhealthy. A `deploying` capture is kept only
      // while a Deploy row of THIS app is actually still running: a capture
      // left over from an interrupted deploy owns nothing, and keeping it
      // would leave the card stale forever. Without a running row the status
      // is corrected the way every other finished blocked deploy is (the
      // history fallback in statusAfterBlocked); the earlier status is
      // restored for any other capture.
      if (res.status === 409) {
        const keepAppStatus =
          previousStatus === "deploying" && (await anotherDeployRunning(appId, deployId));
        await finalizeBlockedDeploy({
          deployId,
          appId,
          previousStatus,
          steps: [{ name: "deploy-conflict", kind: CONFLICT_STEP_KIND, status: "failure", durationMs: 0, message: reason, output: reason }],
          duration: Date.now() - startedAt,
          keepAppStatus,
          refused: true,
        });
        return;
      }
      await prisma.deploy.update({
        where: { id: deployId },
        data: { status: "failed", log: failureStepLog(reason) },
      });
      await prisma.app.update({ where: { id: appId }, data: { status: "unhealthy" } });
      return;
    }

    if (!res.ok || !res.body) {
      throw new Error(`Relay returned ${res.status}`);
    }

    // Relay may return JSON instead of SSE if it doesn't support streaming.
    // Detect via content-type and handle as a completed deploy.
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      let data: any;
      let jsonFailure = "Relay returned invalid JSON";
      try {
        data = await readRelayJson(res);
        disarmIdleTimer();
      } catch (jsonErr) {
        disarmIdleTimer();
        // An answer over the body cap is the same failure as one that cannot
        // be parsed (an unusable relay answer: nothing is recovered from it);
        // only the reason differs.
        if (jsonErr instanceof RelayError) jsonFailure = `Relay returned an unusable answer: ${jsonErr.message}`;
        await prisma.deploy.update({ where: { id: deployId }, data: { status: "failed", log: failureStepLog(jsonFailure) } });
        await prisma.app.update({ where: { id: appId }, data: { status: "unhealthy" } });
        return;
      }

      if (!data?.result && !data?.deploy) {
        console.warn(`[stream-deploy] Unrecognized JSON shape from relay for ${appName}`);
      }

      const success = data?.result?.success === true || data?.deploy?.status === "success";
      const rawDuration = data?.result?.durationMs ?? data?.deploy?.durationMs;
      const duration = typeof rawDuration === "number" ? Math.round(rawDuration) : null;
      // A non-streaming preflight-blocked relay response nests the structured
      // report as `result.preflight`. Same handling as the streaming `blocked`
      // event: nothing was deployed, so the log is the relay's own steps
      // (minus its failed preflight summary step) plus one step per failed
      // check, and the app keeps the status it had before the dispatch.
      if (data?.result?.blocked === true) {
        await finalizeBlockedDeploy({
          deployId,
          appId,
          previousStatus,
          steps: blockedDeployLogSteps([...steps, ...(Array.isArray(data.result.steps) ? data.result.steps : [])], data.result.preflight),
          commitBefore: data.result.commitBefore ?? null,
          commitAfter: data.result.commitAfter ?? null,
          duration: duration ?? Date.now() - startedAt,
          keepAppStatus: previousStatus === "deploying",
        });
        return;
      }
      const relaySteps = data?.result?.steps ?? data?.deploy?.steps;
      const jsonSteps =
        relaySteps ?? [
          { name: "deploy", status: success ? "success" : "failed", note: "JSON fallback" },
        ];

      await finalizeDeploy({
        deployId,
        appId,
        serverId,
        appName,
        // Prepend whatever ran before this fetch (e.g. the provision-secrets
        // step) so the JSON-fallback path doesn't silently drop it — the SSE
        // path already accumulates into `steps` via handleEvent, so this
        // concat is a no-op there and only matters for the JSON fallback.
        relaySuccess: success,
        commitBefore: data?.result?.commitBefore ?? data?.deploy?.commitBefore ?? null,
        commitAfter: data?.result?.commitAfter ?? data?.deploy?.commitAfter ?? null,
        duration,
        steps: [...steps, ...jsonSteps],
        historyWarning: data?.historyWarning,
      });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    // Bytes of the pending line (what `buffer` holds after the last newline).
    let pendingBytes = 0;
    // Hoisted above the read loop: an `event: `/`data: ` pair can land in
    // separate chunks (frames are ~4KB+ now that step output carries
    // diagnostic text), and declaring this inside the loop body reset it to
    // "" on every chunk boundary, silently dropping any event whose `data: `
    // line arrived in the next read().
    let eventType = "";

    // Set once a comment line (the relay's `: ping`) has been seen: only a
    // stream that proved it sends heartbeats gets the short window.
    let sawHeartbeat = false;

    while (true) {
      armIdleTimer(sawHeartbeat ? idleMs : firstByteMs);
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } finally {
        disarmIdleTimer();
      }
      const { done, value } = chunk;
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      // The pending (not yet newline-terminated) line is the only thing that
      // grows across reads. The largest legitimate line is the `done` event
      // carrying the full result, which is as large as the JSON fallback body,
      // so a line past the same cap is not a relay event: stop buffering,
      // release the socket and fail like a broken stream (the catch block
      // below recovers from the post-deploy state). The length is counted in
      // bytes, scanning only the new chunk for the newline byte: a line that
      // ends in this chunk is `pendingBytes` plus what precedes the newline,
      // the line left open is what follows the last newline. (A line wholly
      // inside one chunk is as large as the chunk, which the transport has
      // already delivered.)
      const firstNewline = value.indexOf(NEWLINE_BYTE);
      if (firstNewline === -1) {
        pendingBytes += value.length;
      } else {
        if (pendingBytes + firstNewline > RELAY_RESPONSE_MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw relayBodyTooLarge(RELAY_RESPONSE_MAX_BYTES);
        }
        pendingBytes = value.length - value.lastIndexOf(NEWLINE_BYTE) - 1;
      }
      if (pendingBytes > RELAY_RESPONSE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw relayBodyTooLarge(RELAY_RESPONSE_MAX_BYTES);
      }

      // Split only when this chunk completed a line: splitting the whole
      // pending buffer on every chunk would be quadratic for a long line.
      let lines: string[] = [];
      if (firstNewline !== -1) {
        lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
      }

      for (const line of lines) {
        if (line.startsWith(":")) {
          sawHeartbeat = true;
        } else if (line.startsWith("event: ")) {
          eventType = line.slice(7).trim();
        } else if (line.startsWith("data: ") && eventType) {
          try {
            const data = JSON.parse(line.slice(6));
            await handleEvent(eventType, data, { deployId, appId, serverId, appName, previousStatus, startedAt }, steps);
          } catch (err) {
            console.warn(
              `[stream-deploy] ${appName}: failed to parse SSE ${eventType} event payload — ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          eventType = "";
        }
      }
    }

    // If we got here without a "done" event, check if steps indicate success
    const lastUpdate = await prisma.deploy.findUnique({ where: { id: deployId } });
    if (lastUpdate?.status === "running") {
      // Stream ended without done event — mark based on steps
      // The best-effort prune step is ignored (any status), like in
      // recoverBrokenDeploy. At least one other step must exist: a list holding
      // only the prune step proves nothing about the deploy itself. A rollback
      // step vetoes success, as in recovery.
      const deploySteps = steps.filter((s) => !isBuildCachePruneStep(s));
      const allSuccess =
        deploySteps.length > 0 &&
        !hasRollbackOrFailedStep(deploySteps) &&
        deploySteps.every((s) => s.status === "success" || s.status === "skipped");
      await finalizeDeploy({
        deployId,
        appId,
        serverId,
        appName,
        relaySuccess: allSuccess,
        steps,
      });
    }
  } catch (err) {
    if (err instanceof InvalidAppNameError) {
      // relayAppPath refused the app name (the provisioning env read or the
      // deploy URL), before anything reached the relay. This is neither a
      // lost connection nor an app failure: nothing ran and nothing was
      // observed. It is finalized like the panel's own preflight refusal
      // above: the row ends `failed` with a preflight-kind step naming the
      // refusal, and the App row is restored to its pre-dispatch status (or
      // left alone when another deploy owns the `deploying` card), so the
      // card does not sit on `deploying` until the stuck-sweep reconciles it
      // and that sweep (reconcileDeployingApps) finds nothing to settle.
      // recoverBrokenDeploy must NOT run: it would probe the app's health
      // and let the gate's verdict decide this row, and the sweep already
      // refuses this name at its own preflight.
      console.log(`[stream-deploy] ${appName}: refused before deploy: ${err.message}`);
      steps.push({ name: "env-preflight", kind: PREFLIGHT_CHECK_KIND, status: "failure", durationMs: 0, message: err.message, output: err.message });
      await finalizeBlockedDeploy({
        deployId,
        appId,
        previousStatus,
        steps,
        duration: Date.now() - startedAt,
        keepAppStatus: previousStatus === "deploying",
      }).catch((dbErr) => {
        console.error(`[stream-deploy] failed to finalize refused deploy ${deployId}:`, dbErr);
      });
      return;
    }
    if (err instanceof RelayTokenDecryptError) {
      // The server's stored relay token is ciphertext that does not open
      // (lib/relay-token.ts): a wrong APP_SECRETS_KEY, a fake v1-prefixed
      // plaintext or a corrupt row. Positionally the same as the name
      // refusal above: nothing reached the relay and the stored value was
      // never sent as a bearer. Fail the row with a named step so the
      // operator can re-install the relay (the only recovery without the
      // original key) instead of seeing a lost-connection recovery.
      const message = `Relay token of server ${serverId} could not be decrypted: ${err.message}. Set APP_SECRETS_KEY to the key that encrypted it, or re-install the relay to store a new token.`;
      console.log(`[stream-deploy] ${appName}: refused before deploy: ${err.message}`);
      steps.push({ name: "relay-token", kind: PREFLIGHT_CHECK_KIND, status: "failure", durationMs: 0, message, output: message });
      await finalizeBlockedDeploy({
        deployId,
        appId,
        previousStatus,
        steps,
        duration: Date.now() - startedAt,
        keepAppStatus: previousStatus === "deploying",
      }).catch((dbErr) => {
        console.error(`[stream-deploy] failed to finalize refused deploy ${deployId}:`, dbErr);
      });
      return;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    console.log(`[stream-deploy] Connection error for ${appName}: ${errMsg}`);
    // Awaited (not fire-and-forget) with its own .catch: recoverBrokenDeploy
    // does its own internal error handling (each of its prisma calls already
    // has a trailing .catch), but if it throws before reaching any of those
    // (e.g. verifyDeployHealth itself rejects), a bare fire-and-forget call
    // here used to become an unhandled rejection AND leave the deploy record
    // on "running" forever. Now a rejection is logged and swallowed; the
    // record stays "running" only until the periodic stuck-sweep (see
    // deploy-recovery.ts's active-deploy registry, released in the finally below)
    // reclaims it. recoverBrokenDeploy is a plain async function (never
    // throws synchronously), so calling it directly always returns a real
    // promise: no Promise.resolve() wrapper needed.
    await recoverBrokenDeploy(deployId, appId, serverId, appName, errMsg).catch((recoveryErr) => {
      console.error(
        `[stream-deploy] recoverBrokenDeploy itself failed for ${deployId} (${appName}); the deploy record may stay "running" until the periodic stuck-sweep reclaims it:`,
        recoveryErr,
      );
    });
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    // The ceiling runs for the whole dispatch; never leave it armed after the
    // deploy ends, success or failure.
    clearTimeout(ceilingTimer);
    releaseActiveDeploy(deployId);
  }
}

interface EventContext {
  deployId: string;
  appId: string;
  serverId: string;
  appName: string;
  previousStatus?: string;
  startedAt: number;
}

const NEWLINE_BYTE = 0x0a;

// Caps a single step's output before it's persisted — mirrors agent-relay's
// own HEALTH_FAILURE_LOG_MAX_CHARS cap so an already-capped upstream value
// passes through unchanged, while still bounding anything a future relay
// version (or a different step type) sends uncapped.
const STEP_OUTPUT_MAX_CHARS = 8000;

/**
 * Bounds of the step list the stream accumulates and writes to the database
 * after every step event (the output of one step is capped separately above):
 * at most STEP_LOG_MAX_ENTRIES entries, the omission entry included, and a
 * step's name and status cut at STEP_NAME_MAX_CHARS and STEP_STATUS_MAX_CHARS.
 * Both cuts stay above the longest name or status any verdict reads
 * ("rollback: health check", "success"), so a cut value never equals one of
 * them, and a cut keeps the prefix a verdict reads (`rollback`). The list from
 * a `done` event or a JSON answer is not bounded here.
 */
const STEP_LOG_MAX_ENTRIES = 200;
const STEP_NAME_MAX_CHARS = 200;
const STEP_STATUS_MAX_CHARS = 32;

/** `kind` of the one entry that stands for the steps left out of a long list. */
const STEPS_OMITTED_KIND = "steps-omitted";

type StreamStep = {
  name: string;
  status: string;
  durationMs: number;
  output?: string;
  kind?: string;
  message?: string;
  omitted?: OmittedSummary;
};

/**
 * What the steps left out of the list contribute to a verdict beyond the steps
 * that stay. A failed, rollback or unknown-status step is not in here: such a
 * step is only dropped once every step that stays is one as well (see
 * appendBoundedStep), so the list keeps deciding the verdict by itself.
 */
interface OmittedSummary {
  steps: number;
  /** One of them has a string name and a string status (a relay step in the sense of classifyDeployOutcome). */
  relay: boolean;
  /** One of them is not the best-effort prune step (the stream-end inference needs at least one such step). */
  nonPrune: boolean;
}

function cutText(value: unknown, max: number): unknown {
  if (typeof value === "string") return value.length > max ? value.slice(0, max) : value;
  // An object or array would carry its own size past the cut; no verdict reads one.
  return value !== null && typeof value === "object" ? null : value;
}

function isOmittedEntry(step: StreamStep): boolean {
  return step.kind === STEPS_OMITTED_KIND;
}

function isRelayShaped(step: StreamStep): boolean {
  return typeof step.name === "string" && typeof step.status === "string";
}

/** 0: no verdict reads it (success, skipped or the prune step), 1: blocks an all-success verdict, 2: a failed or rollback step. */
function verdictRank(step: StreamStep): 0 | 1 | 2 {
  if (isBuildCachePruneStep(step)) return 0;
  if (hasRollbackOrFailedStep([step])) return 2;
  return step.status === "success" || step.status === "skipped" ? 0 : 1;
}

/**
 * The entry that stands for the omitted steps. Every verdict computed from the
 * list (hasRollbackOrFailedStep, the stream-end inference, classifyDeployOutcome)
 * reads the same with the entry as with the steps it replaces: it never counts
 * as a failed, rollback or unknown-status step, its name never starts with
 * `rollback` and is never the health check, and it counts as a relay step or as
 * a non-prune step only when an omitted step did (so a list of prune steps
 * only, or of steps without a string name or status, keeps its verdict). The
 * usual shape carries the count in its name; the other shapes carry it in
 * `output` and `omitted`.
 */
function omittedEntry(summary: OmittedSummary): StreamStep {
  const label = `${summary.steps} steps left out`;
  let name: string | null;
  let status: string | null;
  if (!summary.nonPrune) {
    name = BUILD_CACHE_PRUNE_STEP_NAME;
    status = summary.relay ? "skipped" : null;
  } else {
    name = summary.relay ? label : null;
    status = "skipped";
  }
  const entry = { name, status, durationMs: 0, kind: STEPS_OMITTED_KIND, omitted: summary } as unknown as StreamStep;
  // The UI opens `output` as a block: only a shape whose name does not carry the count needs it.
  if (name !== label) entry.output = `${label}: the list keeps at most ${STEP_LOG_MAX_ENTRIES} entries`;
  return entry;
}

/**
 * Appends one streamed step and keeps the list within STEP_LOG_MAX_ENTRIES.
 * This is the one place that shortens the list. A verdict is not read from the
 * newest steps: a failed or rollback step anywhere vetoes success, the end of
 * a stream without `done` needs every deploy step to be success or skipped, and
 * the last `rollback: health check` decides a rolled-back deploy. So the
 * oldest steps no verdict reads go first (success, skipped, the prune step),
 * then the oldest that only block an all-success verdict (unknown status), then
 * the oldest failed or rollback steps; the newest `rollback: health check`
 * always stays. A failed or rollback step is therefore dropped only while
 * every step that stays is one as well, an unknown-status step only while
 * every one that stays is that or worse, so what is left decides the verdict
 * as the full list does. One entry at the head of the list (omittedEntry) says
 * how many steps were left out; it also keeps the verdict of a list made of
 * prune steps, or of steps without a string name or status, which no kept step
 * would decide.
 *
 * A step event never carries `kind`, so the list holds no preflight or
 * conflict marker (blocked and conflict deploys store their own list) and
 * nothing here has to keep one.
 */
function appendBoundedStep(steps: StreamStep[], step: StreamStep): void {
  steps.push(step);
  if (steps.length <= STEP_LOG_MAX_ENTRIES) return;

  const at = steps.findIndex(isOmittedEntry);
  const prior = at === -1 ? undefined : steps.splice(at, 1)[0].omitted;
  const summary: OmittedSummary = prior ?? { steps: 0, relay: false, nonPrune: false };

  while (steps.length > STEP_LOG_MAX_ENTRIES - 1) {
    let lastHealth = -1;
    steps.forEach((s, i) => {
      if (s.name === ROLLBACK_HEALTH_STEP_NAME) lastHealth = i;
    });
    let victim = -1;
    let victimRank = 3;
    for (let i = 0; i < steps.length && victimRank > 0; i++) {
      if (i === lastHealth) continue;
      const rank = verdictRank(steps[i]);
      if (rank < victimRank) {
        victim = i;
        victimRank = rank;
      }
    }
    // Unreachable while the limit exceeds the one protected step.
    if (victim === -1) break;
    const [gone] = steps.splice(victim, 1);
    summary.steps += 1;
    if (isRelayShaped(gone)) summary.relay = true;
    if (!isBuildCachePruneStep(gone)) summary.nonPrune = true;
  }
  steps.unshift(omittedEntry(summary));
}

async function handleEvent(
  event: string,
  data: any,
  ctx: EventContext,
  steps: StreamStep[],
) {
  const { deployId, appId, serverId, appName, previousStatus, startedAt } = ctx;
  if (event === "step") {
    // The step event carries `output` (e.g. the health-check step's HTTP
    // status / container-log excerpt) — this used to be dropped here, which
    // only lost data on the stream-ends-without-`done` path (the incident
    // shape) since the `done` event's own `steps` array bypasses this
    // accumulator entirely. Carry it through so the locally-accumulated log
    // matches what `done` would have written.
    appendBoundedStep(steps, {
      name: cutText(data.name, STEP_NAME_MAX_CHARS) as string,
      status: cutText(data.status, STEP_STATUS_MAX_CHARS) as string,
      durationMs: typeof data.durationMs === "number" && Number.isFinite(data.durationMs) ? data.durationMs : 0,
      output: typeof data.output === "string" ? data.output.slice(0, STEP_OUTPUT_MAX_CHARS) : undefined,
    });
    // Update DB with current steps — so polling clients see progress
    await prisma.deploy.update({
      where: { id: deployId },
      data: { log: JSON.stringify(steps) },
    }).catch(() => {});
  } else if (event === "done") {
    const success = data.success ?? false;
    await finalizeDeploy({
      deployId,
      appId,
      serverId,
      appName,
      relaySuccess: success,
      commitBefore: data.commitBefore,
      commitAfter: data.commitAfter,
      duration: data.durationMs,
      steps: data.steps ?? steps,
      historyWarning: data.historyWarning,
    });
  } else if (event === "blocked") {
    await finalizeBlockedDeploy({
      deployId,
      appId,
      previousStatus,
      steps: blockedDeployLogSteps(steps, data),
      duration: Date.now() - startedAt,
      keepAppStatus: previousStatus === "deploying",
    });
  } else if (event === "error") {
    await prisma.deploy.update({
      where: { id: deployId },
      data: { status: "failed", log: failureStepLog(data.message ?? "unknown error") },
    }).catch(() => {});
    // Mirror the `blocked` branch: a failed deploy must leave the app card
    // `unhealthy`, not stuck on the transient `deploying` it was set to at
    // dispatch.
    await prisma.app.update({
      where: { id: appId },
      data: { status: "unhealthy" },
    }).catch(() => {});
  }
}
