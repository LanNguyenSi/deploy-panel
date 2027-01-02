import { prisma } from "./prisma.js";
import { relayRequest } from "./relay.js";
import { relayAppPath } from "./relay-path.js";
import { storableCommit, storableDuration } from "./storable.js";

/**
 * One entry of the relay's own deploy history. The fields are the ones
 * agent-relay's DeployRecord declares (src/services/history.ts:20-29) and
 * recordDeploy writes (history.ts:63-82); the history rides on
 * GET /api/apps/:name as `app.recentDeploys`, newest first, capped at 10
 * (src/api/routes.ts:53-54).
 */
interface RelayDeployRecord {
  status?: string;
  /** Repo HEAD before the call; rollbackApp records it too (apps.ts, `commitBefore` of the outcome). */
  commitBefore?: string;
  commitAfter?: string;
  /** ISO time the relay RECORDED the entry, i.e. when the deploy ended (history.ts:74). */
  createdAt?: string;
  /** Duration of the deploy; rollbackApp's outcome carries none, so a rollback records 0 (history.ts:72). */
  durationMs?: number;
  /** "api" for HTTP deploys and rollbacks, "mcp" for the MCP tools (routes.ts:104,133,156; mcp/server.ts:41,86). */
  triggeredBy?: string;
  /**
   * The id the panel sent in X-Deploy-Id on the call that produced this entry
   * (agent-relay records it when the caller supplies one; an older relay, or
   * an entry whose caller sent none, has no such field).
   */
  deployId?: string;
}

/** The slice of GET /api/apps/:name the target check reads (agent-relay getAppDetail + history). */
interface RelayAppDetail {
  app?: {
    /** Short HEAD of the app's repo (`git rev-parse --short HEAD`, apps.ts:280-286). */
    commit?: string;
    recentDeploys?: RelayDeployRecord[];
  };
}

/**
 * First agent-relay release that records a caller-supplied deploy id in its
 * history (the X-Deploy-Id support): agent-relay 0.6.0. The relay reports its
 * version on the authenticated GET /api/health ({ status, version, revision },
 * agent-relay src/api/routes.ts), so the capability is read per check instead
 * of being inferred from history and survives a panel restart (0.6.0 confirmed).
 */
export const RELAY_DEPLOY_ID_MIN_VERSION = "0.6.0";

/** Parses "1.2.3" or "v1.2.3-rc.1" into [major, minor, patch]; null when it is not a version. */
function parseVersion(raw: unknown): [number, number, number] | null {
  if (typeof raw !== "string") return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `version` is a semver at or above RELAY_DEPLOY_ID_MIN_VERSION. */
export function relayVersionSupportsDeployIds(version: unknown): boolean {
  const v = parseVersion(version);
  const min = parseVersion(RELAY_DEPLOY_ID_MIN_VERSION);
  if (!v || !min) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

/**
 * Whether the server's relay records deploy ids, from the version its
 * authenticated GET /api/health reports (a row with no stored token gets that
 * endpoint's 401). An unreadable or unparseable version is "unknown" (false):
 * the history-based inference in assessTargetReached then applies.
 */
async function relayReportsIdCapability(serverId: string): Promise<boolean> {
  try {
    const health = await relayRequest<{ version?: string }>({ serverId, path: "/api/health" });
    return relayVersionSupportsDeployIds(health?.version);
  } catch {
    return false;
  }
}

/**
 * What the relay's own history entry says about a deploy it ran: the values the
 * panel's deploy record carries for every other deploy (the SSE `done` event's
 * commitBefore / commitAfter / durationMs). Read from the entry the target
 * check singled out, so the commits and the duration are the relay's, not
 * inferred.
 */
export interface RelayEntryEvidence {
  commitBefore: string | null;
  commitAfter: string | null;
  /** Milliseconds, as agent-relay records them; null when the entry carries no positive number the column holds. */
  durationMs: number | null;
}

export type TargetVerdict =
  | { reached: true }
  | {
      reached: false;
      reason: string;
      /**
       * Set when the relay was asked and its history holds no entry for this
       * deploy (yet): the deploy may still be running on the relay, which has
       * not recorded it. Not set when an entry exists but disqualifies the deploy.
       */
      noEntry?: true;
      /**
       * Set when the entry carrying this deploy's own id (id-capable relay)
       * ended `failed`: the relay's verdict on this deploy, not a missing
       * proof.
       */
      entryFailed?: true;
    };

type EntryVerdict = { reached: true; entry: RelayEntryEvidence; idMatched?: true } | Extract<TargetVerdict, { reached: false }>;

function evidenceOf(entry: RelayDeployRecord): RelayEntryEvidence {
  const str = (v: unknown) => storableCommit(typeof v === "string" ? v.trim() || null : v) ?? null;
  const ms = entry.durationMs;
  return {
    commitBefore: str(entry.commitBefore),
    commitAfter: str(entry.commitAfter),
    durationMs: typeof ms === "number" && ms > 0 ? (storableDuration(Math.round(ms)) ?? null) : null,
  };
}

/**
 * Slack allowed between the panel's start of a deploy and the relay's own
 * start of the entry that is claimed to be that deploy (relay end time minus
 * its durationMs). The panel stamps the Deploy row BEFORE it calls the relay,
 * so on one clock the relay's start is never earlier; the slack only absorbs
 * clock skew between the two hosts (NTP-synced hosts differ by well under a
 * second). A relay clock behind the panel's by more than this turns a real
 * success into "interrupted" (fail closed); a larger value would admit more
 * of the opposite error (see assessTargetReached).
 */
export const RELAY_CLOCK_TOLERANCE_MS = 10_000;

/**
 * The only trigger the panel's own deploys carry on the relay: its streaming
 * deploy call (stream-deploy.ts) is an HTTP request, which the relay records
 * as "api". An entry recorded for another trigger (the relay's MCP tools) is
 * somebody else's deploy.
 */
const PANEL_RELAY_TRIGGER = "api";

/**
 * The trigger agent-relay records on the entry it writes at startup for a
 * deploy its previous process left unfinished (status "interrupted", no
 * deployId; history.ts recordInterrupted).
 */
const RELAY_STARTUP_RECONCILE_TRIGGER = "startup-reconcile";

/**
 * The relay's own note that it restarted while a deploy was running: an
 * `interrupted` entry triggered by `startup-reconcile` whose start (createdAt
 * minus durationMs, the marker's age) is not before this deploy's start (same
 * clock tolerance as the deploy entry). It carries no deployId, so it cannot
 * be tied to this deploy by id: it is only a better explanation for a missing
 * or disqualified entry, never proof of an outcome. Undefined when none.
 */
function relayRestartReason(history: RelayDeployRecord[], startMs: number): string | undefined {
  const found = history.find((record) => {
    if (record?.status !== "interrupted" || record.triggeredBy !== RELAY_STARTUP_RECONCILE_TRIGGER) return false;
    const duration = record.durationMs;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) return false;
    const entryStartMs = Date.parse(record.createdAt ?? "") - duration;
    return Number.isFinite(entryStartMs) && entryStartMs >= startMs - RELAY_CLOCK_TOLERANCE_MS;
  });
  if (!found) return undefined;
  return `the relay restarted while a deploy of this app was running and recorded it as interrupted at ${found.createdAt} (startup-reconcile), so the outcome of this deploy is unknown`;
}

/** A commit id of a relay history entry as text; a value that is not a string reads like a missing one. */
function commitText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A hexadecimal commit, abbreviated or full, from 7 characters on with no upper limit. */
function isCommitSha(value: string): boolean {
  const x = value.trim();
  return x.length >= 7 && /^[0-9a-f]+$/i.test(x);
}

/**
 * Short and full shas of the same commit match on their common prefix. Only
 * hexadecimal commits match: an unread value such as `unknown` proves nothing,
 * even when both sides carry the same text.
 */
function commitsMatch(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!isCommitSha(x) || !isCommitSha(y)) return false;
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * Decides whether a deploy (stuck on "running", or recovered after a lost
 * relay connection) actually reached its target,
 * from what the relay reports (no relay API beyond GET /api/apps/:name).
 * The caller has already ruled out any other panel Deploy row for the app
 * created after this one (see checkDeployTarget); this function rules out the
 * relay-side look-alikes.
 *
 * - The deploy record carries no target commit while it is running
 *   (commitBefore/commitAfter are written at finalize), so the target is
 *   ALWAYS the `commitAfter` of the relay's own history entry for this
 *   deploy; the record is never consulted for one.
 * - Id match (preferred). The panel sends its Deploy row id as X-Deploy-Id on
 *   every relay deploy and rollback call. A relay is id-capable when its
 *   /api/health version is at or above RELAY_DEPLOY_ID_MIN_VERSION
 *   (options.relayRecordsIds) or when any history entry carries a deployId.
 *   For an id-capable relay the entry whose deployId equals this deploy's id
 *   is THE entry for this deploy: no other deploy, rollback or non-panel call
 *   can be mistaken for it, so no entry for this id means the deploy never
 *   reached the relay's history (not reached), even when the recent history
 *   holds no id-bearing entry yet. The timing, trigger and ambiguity
 *   heuristics below are then not needed; the success and HEAD checks still
 *   apply.
 * - Fallback correlation, only for a relay that is neither id-capable by
 *   version nor shows an id in its history (an older relay, or one whose
 *   /api/health version could not be read). That entry must be the ONLY relay
 *   history entry recorded at or after this deploy's start. A rollback or
 *   redeploy next to this deploy's own entry leaves several candidates whose
 *   commitAfter equals HEAD no matter what this deploy did, so the check
 *   cannot tell them apart: ambiguous, hence interrupted. Residual (this
 *   fallback only): when this deploy left no entry, a single non-panel deploy
 *   over the relay's HTTP API is indistinguishable. Zero entries means the
 *   deploy never got that far (the incident shape: cut off after the
 *   pre-update build, repo still on the old commit, old containers up).
 * - The entry must belong to this deploy: triggeredBy must be what the
 *   panel's own calls record (an entry without it is rejected); a durationMs must be present and
 *   positive (a rollback records none, and a deploy always takes time); and
 *   the entry's own start (createdAt minus durationMs) must not predate this
 *   deploy's start by more than RELAY_CLOCK_TOLERANCE_MS, which rejects an
 *   earlier deploy that merely finished after the start.
 * - The entry must be a success. The relay records every non-blocked result,
 *   failures as "failed" (routes.ts:104,133; history.ts:69), so only a
 *   success entry implies build, up and health all passed; even then
 *   `compose up -d` on an unchanged image does not recreate the containers,
 *   so the matching HEAD and the success entry together are the evidence
 *   that this deploy ran to its end, not proof of a container restart.
 * - The repo's current HEAD must equal the entry's commitAfter.
 *
 * Timestamps compare the relay's clock with the panel's database clock, and
 * the skew can go either way. Relay behind: a real success can look
 * interrupted (fail closed). Relay ahead: an entry from before this deploy
 * can look as if it came after the start; the start-of-entry guard covers
 * that unless the skew is at least about the earlier deploy's own duration
 * plus the tolerance and that earlier deploy was the only entry, so a
 * grossly wrong relay clock remains an unprotected residual.
 */
export function assessTargetReached(
  deploy: { id?: string; createdAt: Date },
  detail: RelayAppDetail,
  options: { relayRecordsIds?: boolean } = {},
): TargetVerdict {
  const verdict = assessTargetReachedWithEntry(deploy, detail, options);
  return verdict.reached ? { reached: true } : verdict;
}

/** assessTargetReached, plus the relay entry that proved it (see RelayEntryEvidence). */
export function assessTargetReachedWithEntry(
  deploy: { id?: string; createdAt: Date },
  detail: RelayAppDetail,
  options: { relayRecordsIds?: boolean } = {},
): EntryVerdict {
  const head = typeof detail?.app?.commit === "string" ? detail.app.commit.trim() : "";
  if (!head) return { reached: false, reason: "the relay reported no repo HEAD for the app" };

  const history = Array.isArray(detail.app?.recentDeploys) ? detail.app.recentDeploys : [];

  // Id-capable: the relay's version says so (options.relayRecordsIds), or any
  // history entry carries an id. For an id-capable relay, no entry with this
  // deploy's id means the deploy never reached the relay, even when the app's
  // recent history holds no id-bearing entry yet.
  const relayReportsIds =
    options.relayRecordsIds === true || history.some((record) => typeof record?.deployId === "string");
  if (relayReportsIds && deploy.id) {
    const own = history.find((record) => record?.deployId === deploy.id);
    if (!own) {
      const restart = relayRestartReason(history, deploy.createdAt.getTime());
      if (restart) return { reached: false, reason: restart, noEntry: true };
      return {
        reached: false,
        reason: `the relay reports deploy ids but none of its recent entries carries this deploy's id (${deploy.id}), so this deploy left no entry`,
        noEntry: true,
      };
    }
    const outcome = assessEntryOutcome(own, head);
    if (!outcome.reached && own.status === "failed") return { ...outcome, entryFailed: true };
    return outcome.reached ? { ...outcome, idMatched: true } : outcome;
  }

  const startMs = deploy.createdAt.getTime();
  const sinceStart = history.filter((record) => Date.parse(record?.createdAt ?? "") >= startMs);
  if (sinceStart.length === 0) {
    return {
      reached: false,
      reason: `the relay recorded no deploy since ${deploy.createdAt.toISOString()}, so the containers were not recreated by this deploy (repo HEAD is ${head})`,
      noEntry: true,
    };
  }
  if (sinceStart.length > 1) {
    return {
      reached: false,
      reason: `the relay recorded ${sinceStart.length} deploys or rollbacks since ${deploy.createdAt.toISOString()}, so none can be tied to this deploy (repo HEAD is ${head})`,
    };
  }

  const entry = sinceStart[0];
  const restart = relayRestartReason([entry], startMs);
  if (restart) return { reached: false, reason: restart };
  if (entry.triggeredBy !== PANEL_RELAY_TRIGGER) {
    return {
      reached: false,
      reason: `the relay entry since the start was triggered by ${typeof entry.triggeredBy === "string" ? `"${entry.triggeredBy}"` : "nothing it recorded"}, not by the panel's own deploy call`,
    };
  }
  const durationMs = entry.durationMs;
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) {
    return {
      reached: false,
      reason: "the relay entry since the start carries no deploy duration, so it cannot be tied to this deploy (a rollback records none)",
    };
  }
  const entryStartMs = Date.parse(entry.createdAt ?? "") - durationMs;
  if (entryStartMs < startMs - RELAY_CLOCK_TOLERANCE_MS) {
    return {
      reached: false,
      reason: `the relay entry since the start began at ${new Date(entryStartMs).toISOString()}, before this deploy started at ${deploy.createdAt.toISOString()}, so it is an earlier deploy`,
    };
  }
  return assessEntryOutcome(entry, head);
}

/**
 * A full or abbreviated commit sha (7 to 40 hex characters). Shared with the
 * rollback routes, which reject any other `to_commit` with 400, so a rollback
 * that reaches the relay always names a target this proof can compare.
 */
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

/**
 * Decides whether a rollback (recovered after a lost relay connection) really
 * ran, from the relay's history. A healthy probe cannot show it: a rollback
 * that never ran leaves the old version up and healthy.
 *
 * The entry is picked by capability:
 * - id-capable relay (options.relayRecordsIds from its /api/health version, or an
 *   id in its history): the entry carrying this rollback's own deploy id is
 *   THE entry; no time window or exactly-one rule is applied, because no other
 *   call can be mistaken for it, and the HEAD equality below still catches a
 *   later entry that moved HEAD. No entry with the id means it never ran.
 * - otherwise: exactly ONE relay history entry was recorded at or after the
 *   rollback's start (none: it never ran; several: ambiguous).
 * Either way the entry must have the shape of a relay rollback (triggeredBy
 * "api", no positive durationMs: agent-relay's rollbackApp outcome carries no
 * duration, a deploy always does) and be a success whose commitAfter equals
 * the repo HEAD.
 *
 * What the entry must show about the target depends on the request:
 * - an explicit commit sha (full or abbreviated): commitAfter equals it;
 * - an omitted target (the UI button, and the MCP tool without `to_commit`;
 *   both rollback routes reject a symbolic value such as HEAD~1 with 400):
 *   the requested commit cannot be compared, so the proof is
 *   the id-matched entry whose commitAfter differs from its commitBefore (the
 *   rollback moved the repo). That needs an id-capable relay: on any other
 *   relay such a request is never proof.
 */
export function assessRollbackReached(
  deploy: { id?: string; createdAt: Date },
  detail: RelayAppDetail,
  options: { relayRecordsIds?: boolean; requestedCommit?: string | null } = {},
): TargetVerdict {
  const head = typeof detail?.app?.commit === "string" ? detail.app.commit.trim() : "";
  if (!head) return { reached: false, reason: "the relay reported no repo HEAD for the app" };

  const requested = typeof options.requestedCommit === "string" ? options.requestedCommit.trim() : "";
  const explicitCommit = COMMIT_SHA_PATTERN.test(requested);

  const history = Array.isArray(detail.app?.recentDeploys) ? detail.app.recentDeploys : [];
  const idCapable =
    Boolean(deploy.id) &&
    (options.relayRecordsIds === true || history.some((record) => typeof record?.deployId === "string"));

  if (!explicitCommit && !idCapable) {
    return {
      reached: false,
      reason: `the rollback target ${requested ? `"${requested}"` : "(none named)"} is not a commit sha and the relay does not record deploy ids, so neither the requested commit nor this rollback's entry can be established`,
    };
  }

  let entry: RelayDeployRecord;
  if (idCapable) {
    const own = history.find((record) => record?.deployId === deploy.id);
    if (!own) {
      return {
        reached: false,
        reason: `the relay reports deploy ids but none of its recent entries carries this rollback's id (${deploy.id}), so the rollback left no entry`,
      };
    }
    entry = own;
  } else {
    const startMs = deploy.createdAt.getTime();
    const sinceStart = history.filter((record) => Date.parse(record?.createdAt ?? "") >= startMs);
    if (sinceStart.length === 0) {
      return {
        reached: false,
        reason: `the relay recorded no rollback since ${deploy.createdAt.toISOString()}, so the rollback did not run (repo HEAD is ${head})`,
      };
    }
    if (sinceStart.length > 1) {
      return {
        reached: false,
        reason: `the relay recorded ${sinceStart.length} deploys or rollbacks since ${deploy.createdAt.toISOString()}, so none can be tied to this rollback (repo HEAD is ${head})`,
      };
    }
    entry = sinceStart[0];
  }

  if (entry.triggeredBy !== PANEL_RELAY_TRIGGER) {
    return {
      reached: false,
      reason: `the relay entry for this rollback was triggered by ${typeof entry.triggeredBy === "string" ? `"${entry.triggeredBy}"` : "nothing it recorded"}, not by the panel's own rollback call`,
    };
  }
  if (typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
    return {
      reached: false,
      reason: "the relay entry for this rollback is a deploy (it carries a duration, a rollback records none), not this rollback",
    };
  }

  const outcome = assessEntryOutcome(entry, head);
  if (!outcome.reached) return outcome;
  const target = commitText(entry.commitAfter);
  if (explicitCommit) {
    if (!commitsMatch(target, requested)) {
      return {
        reached: false,
        reason: `the relay rollback ended on ${target}, not on the requested commit ${requested}`,
      };
    }
    return { reached: true };
  }
  const before = commitText(entry.commitBefore);
  if (!before) {
    return { reached: false, reason: "the relay rollback entry records no commit before, so it cannot be shown that the rollback moved the repo" };
  }
  if (!isCommitSha(before)) {
    return {
      reached: false,
      reason: `the relay rollback entry records "${before}" as the commit before, which is not a commit sha, so it cannot be shown that the rollback moved the repo`,
    };
  }
  if (commitsMatch(target, before)) {
    return {
      reached: false,
      reason: `the relay rollback entry ended on ${target}, the commit it started from, so the repo did not move`,
    };
  }
  return { reached: true };
}

/** The success and HEAD checks shared by the id-matched and the correlated entry. */
function assessEntryOutcome(entry: RelayDeployRecord, head: string): EntryVerdict {
  if (entry.status !== "success") {
    return {
      reached: false,
      reason: `the relay deploy since the start ended ${entry.status ?? "without a status"}`,
    };
  }

  const target = commitText(entry.commitAfter);
  if (!target) return { reached: false, reason: "the relay entry records no target commit" };
  if (!isCommitSha(head)) {
    return {
      reached: false,
      reason: `the repo HEAD "${head}" is not a commit sha, so it cannot be shown that the target was reached`,
    };
  }
  if (!isCommitSha(target)) {
    return {
      reached: false,
      reason: `the target commit "${target}" recorded by the relay entry is not a commit sha, so it cannot be shown that the target was reached`,
    };
  }
  if (!commitsMatch(head, target)) {
    return {
      reached: false,
      reason: `the repo HEAD ${head} does not match the target commit ${target}`,
    };
  }
  return { reached: true, entry: evidenceOf(entry) };
}

function fetchAppDetail(serverId: string, appName: string): Promise<RelayAppDetail> {
  return relayRequest<RelayAppDetail>({ serverId, path: relayAppPath(appName) });
}

export type DeployTargetCheck = { reached: true } | { reached: false; failedCheck: string };

/** DeployTargetCheck plus what the relay's entry said (reached) or whether it had no entry yet (not reached). */
export type DeployTargetCheckDetailed =
  | { reached: true; evidence?: RelayEntryEvidence; idMatched?: true }
  | { reached: false; failedCheck: string; noEntry?: true; entryFailed?: true };

/**
 * The full "did this deploy really reach its target" check shared by the two
 * paths that finalize a panel deploy row without a relay success claim: the
 * stuck-deploy sweep (startup.ts) and connection-lost recovery
 * (deploy-recovery.ts). Both used to take "the app is healthy" as success,
 * which is also true when the deploy was cut off before the git pull and the
 * old containers still run.
 *
 * With `rollback` (recovered rollbacks) the relay entry is judged by
 * assessRollbackReached instead of assessTargetReached, since a rollback
 * entry carries no duration and its target is the commit the operator asked
 * for (or, when none is named, the move away from its commitBefore).
 *
 * Two stages, each a reason the repo state cannot be attributed to this deploy:
 * 1. Any other panel Deploy row for the same app created after this one (a
 *    rollback, a scheduled or manual redeploy) makes the relay's history
 *    ambiguous: it may be the one that moved HEAD. The relay is not asked.
 * 2. The relay's own history must single out this deploy (assessTargetReached).
 *
 * Never throws: a database or relay failure is a failed check, named by the
 * stage that was running, so a caller records "not reached" (fail closed).
 */
export async function checkDeployTarget(
  deploy: { id: string; appId: string; createdAt: Date },
  serverId: string,
  appName: string,
  options: { rollback?: { requestedCommit?: string | null } } = {},
): Promise<DeployTargetCheck> {
  const check = await checkDeployTargetDetailed(deploy, serverId, appName, options);
  return check.reached ? { reached: true } : { reached: false, failedCheck: check.failedCheck };
}

/**
 * checkDeployTarget with the relay entry's commits and duration on a pass
 * (deploys only: a rollback entry is judged by assessRollbackReached and
 * carries no evidence) and the `noEntry` flag on a miss, for the callers that
 * write the deploy record or decide whether to wait.
 */
export async function checkDeployTargetDetailed(
  deploy: { id: string; appId: string; createdAt: Date },
  serverId: string,
  appName: string,
  options: { rollback?: { requestedCommit?: string | null } } = {},
): Promise<DeployTargetCheckDetailed> {
  let failedCheck = "deploy history lookup failed";
  try {
    const laterDeploy = await prisma.deploy.findFirst({
      // A refused row never ran, so it cannot have moved the repo.
      where: { appId: deploy.appId, id: { not: deploy.id }, createdAt: { gt: deploy.createdAt }, kind: { not: "refused" } },
      select: { id: true },
    });
    if (laterDeploy) {
      return {
        reached: false,
        failedCheck: `target not reached: another deploy or rollback of this app (${laterDeploy.id}) was recorded after this one started, so the repo state cannot be attributed to this deploy`,
      };
    }
    failedCheck = "relay unreachable or app lookup failed";
    const detail = await fetchAppDetail(serverId, appName);
    const relayRecordsIds = await relayReportsIdCapability(serverId);
    if (options.rollback) {
      const verdict = assessRollbackReached(deploy, detail, { relayRecordsIds, requestedCommit: options.rollback.requestedCommit });
      if (verdict.reached) return { reached: true };
      return { reached: false, failedCheck: `target not reached: ${verdict.reason}` };
    }
    const verdict = assessTargetReachedWithEntry(deploy, detail, { relayRecordsIds });
    if (verdict.reached) return { reached: true, evidence: verdict.entry, ...(verdict.idMatched ? { idMatched: true as const } : {}) };
    return { reached: false, failedCheck: `target not reached: ${verdict.reason}`, ...(verdict.noEntry ? { noEntry: true as const } : {}), ...(verdict.entryFailed ? { entryFailed: verdict.entryFailed } : {}) };
  } catch {
    // Relay unreachable or app not found, or the lookup threw: not reached.
    return { reached: false, failedCheck };
  }
}
