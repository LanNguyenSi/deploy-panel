import { prisma } from "./prisma.js";
import { verifyDeployHealth } from "./post-deploy-gate.js";
import { checkDeployTargetDetailed, type DeployTargetCheckDetailed } from "./deploy-target.js";

export type LoggedStep = { name: string; status: string; durationMs?: number; [k: string]: unknown };

/**
 * The step the deploy relay (agent-relay, see its docs/integration.md) emits as
 * its best-effort post-deploy build cache prune. The relay runs it after the
 * deploy has already reached its terminal result and never lets this step's
 * outcome (success, failure or skip) change that result, so a failure or a
 * skip here is NOT a deploy failure. Connection-lost recovery and the stream
 * no-done inference ignore it (isBuildCachePruneStep, hasRollbackOrFailedStep):
 * a failed prune on a healthy deploy is a success, not a red step in a green deploy.
 * The frontend mirrors this name in its own single definition
 * (BUILD_CACHE_PRUNE_STEP_NAME in frontend/src/lib/status.ts; the two are kept
 * byte-equal by frontend/src/lib/deploy-steps-prune-contract.test.ts).
 */
export const BUILD_CACHE_PRUNE_STEP_NAME = "build cache prune";

/**
 * Deploy ids this PROCESS is currently driving, refcounted rather than a
 * plain Set: recoverBrokenDeploy always self-registers (see below) on top
 * of whatever the caller already registered, so a route that hands a
 * deployId off to recoverBrokenDeploy has TWO independent registrations
 * for the same id in flight at once. A Set can't represent that — either
 * caller's unconditional cleanup would remove the id out from under the
 * other, which is exactly why the two rollback routes used to carry a
 * `recovering` boolean to skip their own delete when they'd handed off to
 * recoverBrokenDeploy.
 *
 * The refcount removes that Set hazard: a caller's own release can no
 * longer delete recoverBrokenDeploy's still-pending hold on the same id, so
 * both rollback routes can use a plain unconditional try/finally instead of
 * the `recovering` flag. But this same change is what MAKES ordering
 * load-bearing for recoverBrokenDeploy's own call, it did not inherit an
 * existing requirement. Under the old flag, both routes' finally read
 * `if (!recovering) activeDeployIds.delete(deploy.id)`: on a hand-off the
 * route skipped its delete entirely, so the id stayed in the Set for the
 * whole hand-off and recoverBrokenDeploy's own add was a no-op on an
 * already-present entry, safe behind any number of awaits, no window to
 * open. Now that both routes always release their own hold unconditionally
 * in the same synchronous turn as the hand-off (its surrounding
 * try/finally), the id's only remaining cover during that window is
 * recoverBrokenDeploy's own registerActiveDeploy call. If that call were
 * not the FIRST (synchronous) statement in its body, e.g. moved behind an
 * await, the caller's release could run before recoverBrokenDeploy's own
 * registration ever lands, and the id would briefly carry ZERO holds while
 * recovery is still genuinely in flight. So that call must stay the first
 * statement, before any await, an invariant this refactor introduced by
 * replacing the conditional delete with an unconditional release, not one
 * carried over from the old flag.
 *
 * startup.ts's periodic stuck-sweep (recoverStuckDeploys, run on an
 * interval by scheduler.ts's startScheduler, not just once at boot)
 * excludes every id registered here: a running record whose age crosses
 * STUCK_THRESHOLD_MS is only "stuck" if no process is actually still
 * driving it. Without this registry, a periodic sweep would eventually
 * finalize a real deploy that simply runs long (slow relay/compose step),
 * which is exactly the false-positive the one-shot startup version avoided
 * by only ever running before anything was in flight.
 */
const activeDeployRefCounts = new Map<string, number>();

/**
 * Registers one "hold" on deployId. Safe to call more than once for the
 * same id (e.g. a route registers, then hands the id to recoverBrokenDeploy
 * which registers again) — the id stays active until every registration is
 * released.
 */
export function registerActiveDeploy(deployId: string): void {
  activeDeployRefCounts.set(deployId, (activeDeployRefCounts.get(deployId) ?? 0) + 1);
}

/**
 * Releases one "hold" on deployId. A release with no matching registration
 * (double release, or release without ever registering) is a no-op rather
 * than going negative — a caller bug here must not corrupt the count for
 * every OTHER caller still holding a legitimate registration on the same
 * id.
 */
export function releaseActiveDeploy(deployId: string): void {
  const count = activeDeployRefCounts.get(deployId);
  if (count === undefined) return;
  if (count <= 1) {
    activeDeployRefCounts.delete(deployId);
  } else {
    activeDeployRefCounts.set(deployId, count - 1);
  }
}

/** True while at least one caller still holds a registration on deployId. */
export function isActiveDeploy(deployId: string): boolean {
  return activeDeployRefCounts.has(deployId);
}

/**
 * Snapshot of every currently-registered deploy id, for the stuck-sweep
 * query (startup.ts) to build its `notIn`/`in` filters from. Returns a new
 * array each call — never the live map's keys — so a caller can't mutate
 * registration state by holding onto this.
 */
export function listActiveDeployIds(): string[] {
  return Array.from(activeDeployRefCounts.keys());
}

/**
 * The current refcount for deployId, or 0 if it holds no registration.
 * Exists for tests to assert on leak/over-release behavior directly; no
 * production caller needs the raw number (isActiveDeploy is the boolean
 * every real caller wants).
 */
export function getActiveDeployRefCount(deployId: string): number {
  return activeDeployRefCounts.get(deployId) ?? 0;
}

/**
 * `clearActiveDeploys` is a test-only isolation helper: it drops every
 * registration, regardless of refcount. No production caller needs this,
 * real code always releases exactly as many times as it registered. Tests
 * use it in beforeEach to start each case from a clean registry, since the
 * underlying map is module-level (shared) state. The comment-blind guard
 * in backend/tests/deploy-recovery-clear-guard.test.ts enforces the
 * production boundary, so writing the symbol name here does not trip it.
 */
export function clearActiveDeploys(): void {
  activeDeployRefCounts.clear();
}

/**
 * Parses the deploy's existing `log` column (whatever streamDeploy's reader
 * loop had accumulated before the connection dropped, e.g. rollback steps
 * streamed via the fixed onStep path) so recovery APPENDS to it instead of
 * replacing it. Falls back to an empty array — never to a synthetic
 * replacement — when the column is missing or unparseable, since a bare
 * string log (see stream-deploy.ts's failureStepLog) is not JSON and
 * shouldn't be treated as data loss on recovery's part.
 */
export function readExistingSteps(rawLog: string | null | undefined): LoggedStep[] {
  if (!rawLog) return [];
  try {
    const parsed = JSON.parse(rawLog);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Recovery polls longer than the post-success gate: when the deploy STREAM
// drops it is usually because containers are mid-recreate, so give them more
// time to settle before deciding. ~60s window (5 polls x 12s) preserves the
// tolerance the old preflight-retry recovery had.
const RECOVERY_ATTEMPTS = 5;
const RECOVERY_INTERVAL_MS = 12_000;

/**
 * Handle a deploy whose relay STREAM connection broke (common while
 * containers restart). There is no success signal to trust here, so we run
 * the post-deploy health gate in its fail-closed mode: the deploy is marked
 * success/healthy only if we positively confirm the app is up (≥1 running
 * service, none restarting/crashed/unhealthy, none still "starting", and
 * the public route — if set — answers). A crashlooping container, or a
 * relay we never manage to reach within the window, yields failed/unhealthy.
 *
 * Note on "starting" (since the pending-health change): a healthcheck that
 * has not RESOLVED within this window is not a positive confirmation, so a
 * healthy-but-slow app (long start_period, or Docker's default 30s
 * healthcheck interval) can consume the window and be recorded failed here.
 * The verdict reason then names the still-starting service(s) — an operator
 * seeing that phrasing should suspect a slow healthcheck before a broken
 * app. Margin note: deploy-panel's OWN images declare
 * `HEALTHCHECK --interval=5s --timeout=3s --start-period=15s --retries=4`
 * (backend/Dockerfile, frontend/Dockerfile; the prod compose overrides only
 * db), so a healthy container resolves within ~5s of a recreate; a broken
 * one is reported unhealthy by ~31s (refused probe) up to ~50s (hung probe:
 * 15 + 4 x (5 + 3) + 3), and either ends failed here. agent-tasks' frontend
 * (5s interval, 10s start_period) is comparable; other apps are unverified.
 *
 * This is the recovery-path complement to the gate streamDeploy runs on the
 * relay-reported-success paths: before, recovery accepted the relay's
 * `containers_running` preflight check, which passes for ANY existing
 * container (a crashlooping one still has an ID) — re-opening the exact
 * crashloop-as-healthy bug the gate exists to close.
 *
 * The deploy's existing `log` is APPENDED to, not replaced: streamDeploy's
 * reader loop may already have accumulated real steps before the connection
 * dropped — including, since the onStep rollback-streaming fix, the
 * rollback's own steps. Replacing that array with a synthetic 2-step one (as
 * this used to do) silently discarded them. And a healthy probe here does
 * NOT by itself mean this deploy succeeded: if the accumulated log already
 * shows a rollback (or any outright step failure), the healthy probe is
 * evidence the OLD version came back up, not that the new one is running —
 * so that combination is recorded failed, with a message saying so, instead
 * of the optimistic success verdict this function used to hand out.
 *
 * Likewise, a healthy probe does not by itself mean the deploy reached its
 * target: a relay that stopped before the git pull leaves the OLD containers
 * running and healthy. For a deploy (`kind: "deploy"`, the default) success
 * therefore also needs the stuck-sweep's proof (checkDeployTarget: no later
 * panel row for the app, exactly one matching relay success entry whose
 * commitAfter is the repo HEAD). Healthy without that proof ends
 * `interrupted`, with the failed check named in the `recovery` step, and the
 * app card stays `healthy` (the old version really is up) without moving
 * `lastDeployAt`. The panel's own app gets no exemption here, unlike the
 * sweep: the sweep runs in the recreated panel, whereas this function only
 * reaches the check while the process is still alive, i.e. while the panel's
 * containers have not been replaced by this deploy. Residual: the check runs
 * right after the first healthy probe, so a relay that is still finishing the
 * deploy has not recorded its history entry yet and the row ends
 * `interrupted` even if the deploy completes later (fail closed).
 *
 * `kind: "rollback"` (both rollback routes) is held to a rollback-specific
 * proof instead of the deploy one (the relay's rollback entry carries no
 * duration, so the timing correlation cannot apply): no later panel row for the
 * app, and a relay entry shaped like a rollback that is a success whose
 * commitAfter is the repo HEAD (see assessRollbackReached). On an id-capable
 * relay the entry is the one carrying this row's deploy id; otherwise it must
 * be the only entry since the start. With an explicit `requestedCommit` sha the
 * entry's commitAfter must equal it; an omitted or symbolic target (what the UI
 * button and the MCP client send) is proven only on an id-capable relay, by the
 * id-matched entry having moved the repo (commitAfter differs from commitBefore).
 * Without that proof the row ends `interrupted`, naming the failed check, and
 * the app card is set `healthy` without moving `lastDeployAt`; a rollback that
 * never ran while the old version stays healthy no longer ends `success`, on
 * any relay. Fail closed: when the relay cannot be asked for the app (the
 * lookup throws) or the row's start time cannot be read, a recovered rollback
 * ends `interrupted` rather than `success`.
 *
 * Every verdict is written with a compare-and-set against `status: "running"`
 * (see settleRecoveredDeploy): the gate polls up to ~60s, and meanwhile the
 * in-process streamed done/finalize path (a `done` event or a blocked/4xx
 * write) followed by the throw that routed here can finalize the row; the
 * rollback routes and the stuck-sweep only can, as defence in depth (another
 * process, or a registry gap). The probe still runs (it reads); the guard is
 * at write time: a settled row (App card too) is kept and the skip logged.
 */
export async function recoverBrokenDeploy(
  deployId: string,
  appId: string,
  serverId: string,
  appName: string,
  error: string,
  kind: "deploy" | "rollback" = "deploy",
  requestedCommit?: string | null,
) {
  // Registers itself (try/finally) independently of whatever the caller
  // already did: streamDeploy registers deployId before this is ever
  // reached, and both rollback routes (routes/apps.ts, routes/v1.ts) now
  // register it before their relayRequest call too, for the window before
  // this function is invoked. Since registration is refcounted, this
  // nested register/release pair is safe regardless of whether the caller
  // is still holding its own registration or has already released it: any
  // caller of recoverBrokenDeploy gets the stuck-sweep exclusion for the
  // full duration of the health-check polling below, not only callers that
  // remembered to register beforehand, and this function's own release
  // never removes a hold some OTHER caller still needs.
  registerActiveDeploy(deployId);
  try {
    await recoverBrokenDeployBody(deployId, appId, serverId, appName, error, kind, requestedCommit);
  } finally {
    releaseActiveDeploy(deployId);
  }
}

async function recoverBrokenDeployBody(
  deployId: string,
  appId: string,
  serverId: string,
  appName: string,
  error: string,
  kind: "deploy" | "rollback",
  requestedCommit?: string | null,
) {
  console.log(`[deploy-recovery] Connection lost for deploy ${deployId} (${appName}). Verifying health...`);

  const app = await prisma.app
    .findUnique({ where: { id: appId }, select: { liveUrl: true } })
    .catch((err) => {
      // Don't let a DB hiccup abort recovery — degrade to no route probe, but
      // leave a trace so a recurring issue isn't invisible.
      console.warn(`[deploy-recovery] could not load liveUrl for ${appName}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });

  const existingDeploy = await prisma.deploy
    .findUnique({ where: { id: deployId }, select: { log: true, createdAt: true } })
    .catch((err) => {
      // Same degrade-don't-abort posture as the liveUrl lookup above: fall
      // back to an empty accumulated-steps array (readExistingSteps' own
      // "unparseable" fallback) rather than block recovery on a DB hiccup.
      console.warn(`[deploy-recovery] could not load existing log for ${appName}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
  const existingSteps = readExistingSteps(existingDeploy?.log);
  // This deploy's own start time, the bound every App-card guard below uses to
  // decide whether a newer deploy of the app exists. `null` when the read above
  // failed or the column came back null (a DB hiccup), which is what selects
  // the guard's fallback form (see settleRecoveredAppCard).
  const deployStartedAt = existingDeploy?.createdAt instanceof Date ? existingDeploy.createdAt : null;
  // A best-effort `build cache prune` step never changes the relay's deploy result, so its failure/skip is not a deploy failure (see BUILD_CACHE_PRUNE_STEP_NAME); any other failed step or a rollback step still vetoes the optimistic success verdict.
  const hasRollbackOrFailure = hasRollbackOrFailedStep(existingSteps);

  const verdict = await verifyDeployHealth({
    serverId,
    appName,
    liveUrl: app?.liveUrl ?? null,
    attempts: RECOVERY_ATTEMPTS,
    intervalMs: RECOVERY_INTERVAL_MS,
    requireHealthyEvidence: true,
  });

  const noteSuffix = verdict.notes?.length ? ` [${verdict.notes.join("; ")}]` : "";

  // A healthy probe is not proof this deploy ran (see recoverBrokenDeploy):
  // only a deploy that is otherwise about to be recorded success is checked.
  // A start time that could not be read means the check cannot run, which is
  // a failed check, never a pass.
  let target: DeployTargetCheckDetailed | null = null;
  if (verdict.healthy && !hasRollbackOrFailure) {
    const startedAt = existingDeploy?.createdAt;
    target =
      startedAt instanceof Date
        ? await checkDeployTargetDetailed({ id: deployId, appId, createdAt: startedAt }, serverId, appName, {
            rollback: kind === "rollback" ? { requestedCommit } : undefined,
          })
        : { reached: false, failedCheck: "the deploy start time could not be read, so the relay history cannot be tied to this deploy" };
  }

  if (verdict.healthy && hasRollbackOrFailure) {
    console.log(`[deploy-recovery] ${appName} probe healthy but the log already shows a rollback/failure — refusing the optimistic success verdict`);
    if (
      !(await settleRecoveredDeploy(deployId, appName, {
        status: "failed",
        log: JSON.stringify([
          ...existingSteps,
          {
            name: "recovery",
            status: "failure",
            durationMs: 0,
            output: `Connection lost during deploy: ${error}. The app is healthy because the rollback already restored the previous version, not because this deploy succeeded${noteSuffix}`,
          },
        ]),
      })
    )) {
      return;
    }
    // The app itself really is up (the old version) — reflect that on the
    // app card while still recording this deploy attempt as failed.
    await settleRecoveredAppCard(
      appId,
      deployId,
      appName,
      deployStartedAt,
      { status: "healthy", lastDeployAt: new Date() },
    ).catch(() => {});
  } else if (target && !target.reached) {
    console.log(`[deploy-recovery] ${appName} probe healthy but the deploy's target was not reached, marking deploy interrupted: ${target.failedCheck}`);
    if (
      !(await settleRecoveredDeploy(deployId, appName, {
        status: "interrupted",
        log: JSON.stringify([
          ...existingSteps,
          {
            name: "recovery",
            status: "failure",
            durationMs: 0,
            output: `Connection lost during deploy: ${error}. The app is healthy, but that does not show this deploy ran (the previous version may still be running); check failed: ${target.failedCheck}${noteSuffix}`,
          },
        ]),
      })
    )) {
      return;
    }
    // The app itself really is up (the old version): reflect that on the
    // app card, but no deploy happened, so lastDeployAt stays as it was.
    await settleRecoveredAppCard(appId, deployId, appName, deployStartedAt, { status: "healthy" }).catch(
      () => {},
    );
  } else if (verdict.healthy) {
    console.log(`[deploy-recovery] ${appName} verified healthy — marking deploy success`);
    if (
      !(await settleRecoveredDeploy(deployId, appName, {
        status: "success",
        // The relay's own entry for this deploy proved the target; its commits
        // and duration fill the record the way a streamed `done` event does.
        // A rollback carries no evidence, and Prisma skips `undefined`.
        commitBefore: target?.reached ? target.evidence?.commitBefore ?? undefined : undefined,
        commitAfter: target?.reached ? target.evidence?.commitAfter ?? undefined : undefined,
        duration: target?.reached ? target.evidence?.durationMs ?? undefined : undefined,
        log: JSON.stringify([
          ...existingSteps,
          { name: "recovery", status: "success", durationMs: 0, output: `Connection lost during deploy; verified healthy via post-deploy gate${noteSuffix}` },
        ]),
      })
    )) {
      return;
    }
    await settleRecoveredAppCard(
      appId,
      deployId,
      appName,
      deployStartedAt,
      { status: "healthy", lastDeployAt: new Date() },
    ).catch(() => {});
  } else {
    console.log(`[deploy-recovery] ${appName} NOT verified healthy — marking deploy failed: ${verdict.reason}`);
    if (
      !(await settleRecoveredDeploy(deployId, appName, {
        status: "failed",
        log: JSON.stringify([
          ...existingSteps,
          { name: "recovery", status: "failure", durationMs: 0, output: `Connection lost during deploy: ${error}. ${verdict.reason ?? "post-deploy health check failed after recovery"}${noteSuffix}` },
        ]),
      })
    )) {
      return;
    }
    await settleRecoveredAppCard(appId, deployId, appName, deployStartedAt, { status: "unhealthy" }).catch(
      () => {},
    );
  }
}

/**
 * The shape of one recovery verdict for the Deploy row (see the branches in
 * recoverBrokenDeployBody).
 */
type RecoveryDeployWrite = {
  status: "success" | "failed" | "interrupted";
  log: string;
  commitBefore?: string;
  commitAfter?: string;
  duration?: number;
};

/**
 * Writes one recovery verdict with the stuck-sweep's compare-and-set
 * (startup.ts): `updateMany` scoped to `status: "running"`. Recovery polls
 * health for up to ~60s, and meanwhile the row may already have been
 * finalized in-process by the streamed done/finalize path (streamDeploy
 * finalizes on `done`, a post-`done` read rejects and still hands the id to
 * recovery) or a blocked/4xx write followed by a throw; rollback routes and
 * the stuck-sweep only settle it as defence in depth (another process, or a
 * registry gap). A plain `update` would silently rewrite that settled row
 * with recovery's verdict; here the `count` comes back `0`, the row (and
 * the App card and every side effect after this point) is left alone, and
 * a log line names the skip. A write that itself throws (a DB hiccup) is
 * swallowed like before: no count is known, so the App row update goes on.
 */
async function settleRecoveredDeploy(
  deployId: string,
  appName: string,
  data: RecoveryDeployWrite,
): Promise<boolean> {
  const settled = await prisma.deploy
    .updateMany({ where: { id: deployId, status: "running" }, data })
    .catch(() => ({ count: 1 }));
  if (settled.count === 0) {
    console.log(`[deploy-recovery] ${appName}: deploy ${deployId} is no longer running (settled by another writer while recovery polled): keeping that verdict, skipping the recovery write and the App row update`);
    return false;
  }
  return true;
}

/**
 * The relation filter of the known-start-time guard: `app.updateMany` lands
 * only while this returns no Deploy row of the app, that is only while no
 * OTHER row created after `startedAt` is one that keeps the card:
 * - `kind` is not `refused`: a deploy that never ran (a scheduled deploy
 *   refused before dispatch by scheduler.ts, or one the relay refused as busy,
 *   stream-deploy.ts; each marks its row in the same update that fails it)
 *   leaves nothing on the card;
 * - and it is not a `rollback` that is still `running`: that rollback writes
 *   the card when it finalizes, so it overwrites this write anyway.
 * Everything else blocks: a `deploy` in any status (a dispatched deploy owns
 * the card, `deploying` while it runs and its verdict once it finished), a
 * finished `rollback`, and any kind this code does not know (fail closed).
 * Exported so the real-Postgres test runs the filter production runs.
 */
export function newerRowsKeepCard(
  deployId: string,
  startedAt: Date,
): import("@prisma/client").Prisma.AppWhereInput["deploys"] {
  return {
    none: {
      id: { not: deployId },
      createdAt: { gt: startedAt },
      kind: { not: "refused" },
      NOT: { kind: "rollback", status: "running" },
    },
  };
}

type RecoveryAppWrite = { status: "healthy" | "unhealthy"; lastDeployAt?: Date };

/**
 * One recovery App-card write (the four branches in
 * recoverBrokenDeployBody above), guarded against clobbering a NEWER deploy of
 * the same app.
 *
 * The hazard: recovery polls health for up to ~60s and only then writes its
 * verdict. A deploy dispatched during that window (routes/apps.ts, routes/v1.ts
 * or scheduler.ts write `status: "deploying"` on the App row and create their
 * own Deploy row at dispatch time) owns the card by the time recovery gets
 * there, and an unguarded write here would stamp it with THIS row's verdict:
 * the newer card flipped to `healthy`/`unhealthy`, its `lastDeployAt` moved,
 * or a `deploying` card silently restored to the old version's state. The
 * stuck-sweep has no such hole: it excludes the app whose card is owned
 * (startup.ts, the `liveSibling` check and the relation-filtered
 * `app.updateMany` in `reconcileDeployingApps`), and it only ever reclaims rows
 * nothing is driving.
 *
 * The guard is one statement, the same relation-filter shape `reconcileDeployingApps`
 * already uses: `updateMany` on the App row with a `deploys: { none: ... }`
 * filter, so the check and the write are the same query and a dispatch that
 * lands between the verdict and this write still wins (count 0).
 *
 * Two forms, chosen by whether this deploy's start time could be read:
 * - start time known (the normal case): any OTHER Deploy row of the app
 *   created after this one keeps the card, counted by the row's `kind` (see
 *   newerRowsKeepCard): a newer `deploy` row blocks in any status, a newer
 *   `rollback` row blocks once it is no longer `running`, a `refused` row
 *   (a deploy that never ran, see newerRowsKeepCard) never blocks.
 *   A rollback writes the card itself when it finishes, so a still running
 *   one is about to overwrite whatever this write would put there and does
 *   not need to be protected; a finished one has written, or is about to
 *   write, it (the rollback routes set the row final first and write the card
 *   afterwards, fire and forget, once the health gate is through) and is
 *   protected. A refused row never ran, so its verdict is never on the card
 *   (a relay-refused dispatch restores the status it found); residual: the row
 *   is created as a plain `deploy` and marked `refused` only once the
 *   scheduler's relayUrl host check (with a DNS lookup) or the relay's answer
 *   is in, so until then it keeps the card like any newer deploy. `id: { not }`
 *   excludes this row itself, so the bound is strict about newer, not about
 *   "exists": a row with an equal `createdAt` is not newer and does not block
 *   the write.
 * - start time unknown (the `existingDeploy` read failed or the column is null,
 *   a DB hiccup): the weaker fallback `none: { id: { not: deployId },
 *   status: "running" }`: write unless some other deploy of this app is
 *   actually running. Nothing older can be proven, but a live dispatch is
 *   still protected, which is the case that matters.
 *
 * `count` 0 means the guard held: the card is left to the newer deploy and one
 * log line names which rule fired. A write that itself throws (a DB hiccup) is
 * swallowed like before, with no count known, so no line is claimed; the
 * call sites keep their own `.catch(() => {})` for the same reason.
 */
async function settleRecoveredAppCard(
  appId: string,
  deployId: string,
  appName: string,
  startedAt: Date | null,
  data: RecoveryAppWrite,
): Promise<void> {
  const rule =
    startedAt instanceof Date
      ? `another deploy of the app was created after ${startedAt.toISOString()} (a deploy in any status, a rollback once finished; a refused deploy does not count)`
      : "another deploy of the app is still running (this deploy's start time could not be read)";
  // Both forms are typed against the Deploy model's where input (the known-time
  // form through newerRowsKeepCard's return type): a predicate the schema does
  // not have is a compile error, not a Prisma throw at recovery time, which
  // matters because the backend test job has no Postgres. The migrations CI job
  // runs the known-time filter against a real database (tests/deploy-recovery-pg.test.ts).
  const written = await prisma.app
    .updateMany({
      where: {
        id: appId,
        deploys:
          startedAt instanceof Date
            ? newerRowsKeepCard(deployId, startedAt)
            : { none: { id: { not: deployId }, status: "running" } },
      },
      data,
    })
    .catch(() => null);
  if (written && written.count === 0) {
    console.log(
      `[deploy-recovery] ${appName}: skipping the App card update for deploy ${deployId}, newer-deploy rule: ${rule}`,
    );
  }
}

/** True for the relay's best-effort prune step, whatever its status. */
export function isBuildCachePruneStep(step: { name?: unknown }): boolean {
  return step.name === BUILD_CACHE_PRUNE_STEP_NAME;
}

/**
 * True when the accumulated steps contain a deploy failure the optimistic
 * success verdict must not override: a failed step or a `rollback*` step. The
 * best-effort prune step is ignored (any status). Shared by connection-lost
 * recovery and the stream-ended-without-done inference in stream-deploy.ts so
 * both apply the same rule.
 */
export function hasRollbackOrFailedStep(steps: ReadonlyArray<{ name?: unknown; status?: unknown }>): boolean {
  return steps.some(
    (s) => !isBuildCachePruneStep(s) && (s.status === "failure" || (typeof s.name === "string" && s.name.startsWith("rollback"))),
  );
}
