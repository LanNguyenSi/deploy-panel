import { Hono, type Context } from "hono";
import { prisma } from "../lib/prisma.js";
import { relayRequest, RelayError } from "../lib/relay.js";
import { clampLogLines, RELAY_LOGS_MAX_BYTES } from "../lib/relay-body.js";
import { recoverBrokenDeploy, registerActiveDeploy, releaseActiveDeploy } from "../lib/deploy-recovery.js";
import { streamDeploy } from "../lib/stream-deploy.js";
import { classifyDeployLogOutcome, normalizeDeployLog } from "../lib/deploy-log.js";
import { keptHistoryWarning } from "../lib/history-warning.js";
import { isStorableText, storableCommit, unstorableMessage } from "../lib/storable.js";
import { setAppStatusAfterRollback, setAppStatusAfterRollbackRejection } from "../lib/rollback-app-status.js";
import { audit, getActorUserId } from "../lib/audit.js";
import {
  AMBIGUOUS_SERVER_BODY,
  findOwnedServerByIdOrName,
  getActorContext,
  serverOwnershipWhere,
} from "../lib/ownership.js";
import { badRequestBody, deployBodySchema, isJsonObject, serverAppBodySchema } from "../lib/deploy-request-schemas.js";
import { evaluateRequiredEnv } from "../lib/required-env-gate.js";
import { APP_NAME_PATTERN } from "../lib/app-name.js";
import { relayAppPath, InvalidAppNameError } from "../lib/relay-path.js";
import { denyPrivateServerTargets } from "../lib/target-guard.js";
import { connectGuardRequired } from "../lib/connect-guard.js";
import { isMetricsOnly, METRICS_ONLY } from "../lib/relay-role.js";
import { COMMIT_SHA_PATTERN } from "../lib/deploy-target.js";
import { parsePagination } from "../lib/pagination.js";

type Env = {
  Variables: { authType: string; apiKeyName?: string; userId?: string; isAdmin?: boolean };
};
export const v1Router = new Hono<Env>();

// The v1 routes guard `app` with APP_NAME_PATTERN (lib/app-name.ts), which
// allows dots; relayAppPath refuses what the relay refuses
// (RELAY_APP_NAME_PATTERN), so a dotted name passes the guard and is refused
// by the helper. Every route builds its relay path through this wrapper
// BEFORE it creates any row or calls the relay, and a refusal answers the
// same 400 invalid_app_name the /api/servers/:serverId/apps routes answer.
function relayPathOrNull(appName: string, suffix: string, query = ""): string | null {
  try {
    return relayAppPath(appName, suffix, query);
  } catch (err) {
    if (err instanceof InvalidAppNameError) return null;
    throw err;
  }
}
const INVALID_APP_NAME_BODY = { error: "invalid_app_name", message: "Invalid app name" } as const;

// Rollback target guard (same rule in routes/routes/apps.ts): a present `to_commit`
// must be a string holding a full or abbreviated commit sha
// (COMMIT_SHA_PATTERN, shared with the rollback proof in deploy-target.ts).
// Any other present value (empty string, symbolic ref, number, array, null)
// is a caller mistake, rejected with 400 before anything is stored or the
// relay is called; an absent to_commit means "previous version" and stays
// absent. Ref reachability (a sha the repo cannot roll back to) stays the
// relay's job: it answers a before_reset 4xx and the row ends failed.
function isValidRollbackTarget(value: unknown): boolean {
  return typeof value === "string" && COMMIT_SHA_PATTERN.test(value);
}

// The answer for a server identifier that did not resolve to one server.
function serverRefusal(c: Context<Env>, kind: "not_found" | "ambiguous", identifier: string) {
  if (kind === "ambiguous") return c.json(AMBIGUOUS_SERVER_BODY, 409);
  return c.json({ error: "not_found", message: `Server "${identifier}" not found` }, 404);
}

// ── List servers ─────────────────────────────────────────────────────────────

v1Router.get("/servers", async (c) => {
  const actor = getActorContext(c);
  const servers = await prisma.server.findMany({
    where: serverOwnershipWhere(actor),
    orderBy: { name: "asc" },
    include: { _count: { select: { apps: true } } },
  });
  return c.json({
    servers: servers.map((s) => ({
      id: s.id, name: s.name, host: s.host, status: s.status,
      lastSeenAt: s.lastSeenAt, appCount: s._count.apps,
    })),
  });
});

// ── List apps ────────────────────────────────────────────────────────────────

v1Router.get("/apps", async (c) => {
  const actor = getActorContext(c);
  const serverIdentifier = c.req.query("server_id");

  // App ownership inherits through the parent server. Admin: no filter.
  // Non-admin: apps whose server is owned by the actor. server_id accepts a
  // name or an id, resolved the same way as the other v1 routes
  // (findOwnedServerByIdOrName), a raw Prisma `{ serverId }` filter only
  // ever matched an id, so passing a server name here used to silently
  // return an empty list. An unresolvable server_id now 404s, matching the
  // five sibling v1 routes (serverRefusal), rather than degrading to an
  // empty {apps: []} that reads the same as "this server legitimately has
  // zero apps".
  const where: Record<string, unknown> = {};
  if (serverIdentifier) {
    const resolved = await findOwnedServerByIdOrName(actor, serverIdentifier);
    if (resolved.kind !== "found") return serverRefusal(c, resolved.kind, serverIdentifier);
    where.serverId = resolved.server.id;
  }
  if (!actor.isAdmin) {
    where.server = { userId: actor.userId ?? "__no_access__" };
  }

  const apps = await prisma.app.findMany({
    where,
    orderBy: { name: "asc" },
    include: { server: { select: { id: true, name: true } } },
  });

  return c.json({
    apps: apps
      .filter((a) => a.tag !== "ignored")
      .map((a) => ({
        id: a.id, name: a.name, status: a.status,
        tag: a.tag ?? null, lastDeployAt: a.lastDeployAt,
        server: { id: a.server.id, name: a.server.name },
      })),
  });
});

// ── Deploy ───────────────────────────────────────────────────────────────────

v1Router.post("/deploy", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!isJsonObject(body)) return c.json({ error: "bad_request", message: "Request body must be a JSON object" }, 400);
  const { server, app: appName, force, ref } = body as {
    server?: string; app?: string; force?: boolean; ref?: string;
  };

  if (!server || !appName) {
    return c.json({ error: "bad_request", message: "server and app are required" }, 400);
  }

  // Type check BEFORE the pattern: `APP_NAME_PATTERN.test` coerces, so a
  // non-string (123 -> "123") would pass the guard and then the
  // `serverId_name` findUnique (and findOwnedServerByIdOrName for `server`)
  // would throw on the non-string, which app.onError answers as a 500.
  // Refused with the same `bad_request` body the missing-value check above
  // answers.
  const parsed = deployBodySchema.safeParse(body);
  if (!parsed.success) return c.json(badRequestBody(parsed.error), 400);

  // Kept body: this route's pattern refusal is unchanged, still the 400
  // bad_request it always answered (not the INVALID_APP_NAME_BODY the
  // relay-path routes answer); what is new is the type check above it.
  if (!APP_NAME_PATTERN.test(appName)) {
    return c.json({ error: "bad_request", message: "Invalid app name: must be alphanumeric, dots, hyphens, or underscores" }, 400);
  }

  const actor = getActorContext(c);
  const resolved = await findOwnedServerByIdOrName(actor, server);
  if (resolved.kind !== "found") return serverRefusal(c, resolved.kind, server);
  const srv = resolved.server;
  if (isMetricsOnly(srv)) return c.json(METRICS_ONLY, 409);
  // A non-admin must not make the panel call a private relayUrl (rows stored before
  // registration was checked, or a DNS change since).
  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: srv.relayUrl }, srv.id);
  if (denied) return denied;

  if (!srv.relayUrl) {
    return c.json({ error: "unprocessable", message: `Server "${srv.name}" has no relay configured` }, 422);
  }

  // App must already exist — no auto-creation via API
  const appRecord = await prisma.app.findUnique({
    where: { serverId_name: { serverId: srv.id, name: appName } },
  });
  if (!appRecord) return c.json({ error: "not_found", message: `App "${appName}" not found on server "${srv.name}"` }, 404);

  const triggeredBy = c.get("authType") === "api_key" ? "api" : "panel";

  // Create deploy record
  const deploy = await prisma.deploy.create({
    data: { serverId: srv.id, appId: appRecord.id, status: "running", triggeredBy },
  });

  await prisma.app.update({ where: { id: appRecord.id }, data: { status: "deploying" } });

  audit("deploy", `${appName} on ${srv.name}`, `deployId: ${deploy.id}, via: ${triggeredBy}`, triggeredBy === "api" ? `api:${(c as any).get?.("apiKeyName") ?? "unknown"}` : "panel", getActorUserId(c));

  // Fire and forget — use streamDeploy for live step updates in DB
  streamDeploy({
    serverId: srv.id,
    deployId: deploy.id,
    appId: appRecord.id,
    appName,
    relayUrl: srv.relayUrl,
    relayToken: srv.relayToken,
    relayRole: srv.relayRole,
    connectGuard: connectGuardRequired(srv, actor),
    body: { branch: ref, force: force ?? false },
    previousStatus: appRecord.status,
  });

  return c.json({
    deploy: { id: deploy.id, status: "running", server: srv.name, app: appName, triggeredBy },
  }, 202);
});

// ── Deploy status ────────────────────────────────────────────────────────────

v1Router.get("/deploy/:id", async (c) => {
  const actor = getActorContext(c);
  const id = c.req.param("id");
  if (!isStorableText(id)) return c.json({ error: "not_found", message: "Deploy not found" }, 404);
  const deploy = await prisma.deploy.findUnique({
    where: { id },
    include: {
      app: { select: { name: true } },
      server: { select: { name: true, userId: true } },
    },
  });
  if (!deploy) return c.json({ error: "not_found", message: "Deploy not found" }, 404);
  if (!actor.isAdmin && deploy.server.userId !== actor.userId) {
    return c.json({ error: "not_found", message: "Deploy not found" }, 404);
  }

  // deploy.log isn't always a JSON array of steps: POST /rollback stores the
  // raw relay result object (`JSON.stringify(raw)` in the rollback handler
  // below), and rows written before blocked deploys got a steps log hold the
  // raw preflight report (an object with `checks`) or a JSON string. Parsing
  // those straight into `steps` would type it as unknown[] while actually
  // holding an object or a string at runtime, so normalise (see
  // normalizeDeployLog) to the array the field's declared type (and
  // mcp/src/client.ts's DeployInfo.steps) promises.
  let steps: unknown[] = [];
  if (deploy.log) {
    try {
      steps = normalizeDeployLog(JSON.parse(deploy.log));
    } catch {}
  }

  return c.json({
    deploy: {
      id: deploy.id,
      status: deploy.status,
      server: deploy.server.name,
      app: deploy.app.name,
      commitBefore: deploy.commitBefore,
      commitAfter: deploy.commitAfter,
      duration: deploy.duration,
      outcome: classifyDeployLogOutcome(deploy.status, deploy.log),
      steps,
      historyWarning: deploy.historyWarning ?? undefined,
      triggeredBy: deploy.triggeredBy,
      createdAt: deploy.createdAt,
    },
  });
});

// ── Deploy History ──────────────────────────────────────────────────────────

v1Router.get("/deploys", async (c) => {
  const actor = getActorContext(c);
  const serverIdentifier = c.req.query("server_id");
  const appId = c.req.query("app_id");
  const appName = c.req.query("app");
  const status = c.req.query("status");
  const pagination = parsePagination(
    { limit: c.req.query("limit"), offset: c.req.query("offset") },
    { defaultLimit: 50, maxLimit: 200 },
  );
  if ("error" in pagination) {
    return c.json({ error: "bad_request", message: pagination.error }, 400);
  }
  const { limit, offset } = pagination;

  // Only the documented query parameters above are read; an unknown one is
  // ignored, not an error, so a caller sending extra params keeps working.
  //
  // `app` filters by app NAME (the name other v1 routes and the MCP tools
  // use), `app_id` by app id; accepting both at once would leave two
  // unrelated app filters to silently AND into an always-empty result, so
  // the combination answers 400 instead. The name goes through the same
  // APP_NAME_PATTERN guard as the other v1 routes.
  if (appName && appId) {
    return c.json({ error: "bad_request", message: "app and app_id are mutually exclusive: app filters by app name, app_id by app id" }, 400);
  }
  if (appName && !APP_NAME_PATTERN.test(appName)) {
    return c.json({ error: "bad_request", message: "Invalid app name: must be alphanumeric, dots, hyphens, or underscores" }, 400);
  }

  for (const [field, value] of Object.entries({ app_id: appId, status })) {
    if (value !== undefined && !isStorableText(value)) {
      return c.json({ error: "bad_request", message: unstorableMessage(field) }, 400);
    }
  }

  // server_id accepts a name or an id, resolved through
  // findOwnedServerByIdOrName like the other v1 routes (GET /apps, POST
  // /deploy, POST /rollback, GET /logs, POST /preflight): a raw Prisma
  // `{ serverId }` filter only ever matched an id, so passing a server name
  // here used to silently return an empty deploy list. An unresolvable
  // server_id now 404s instead of degrading to `{ deploys: [], total: 0 }`,
  // which reads the same as "this server legitimately has zero deploys".
  //
  // app_id stays a raw Prisma filter: unlike Server, App has no name-based
  // lookup helper, and App.name is unique per server (schema.prisma), not
  // globally, so an app_id-by-name resolution would be ambiguous without
  // also requiring server_id. The `app` filter instead matches the related
  // app's name through the relation: with server_id given that is the one
  // app of that name on that server; without it the filter spans every
  // visible server, and several same-named apps on different servers all
  // match, which is the documented behaviour. The panel-UI's own
  // GET /api/deploys (routes/deploys.ts) filters appId the same raw way.
  const where: Record<string, unknown> = {};
  if (serverIdentifier) {
    const resolved = await findOwnedServerByIdOrName(actor, serverIdentifier);
    if (resolved.kind !== "found") return serverRefusal(c, resolved.kind, serverIdentifier);
    where.serverId = resolved.server.id;
  }
  if (appName) where.app = { name: appName };
  if (appId) where.appId = appId;
  if (status) where.status = status;
  if (!actor.isAdmin) {
    where.server = { userId: actor.userId ?? "__no_access__" };
  }

  const [deploys, total] = await Promise.all([
    prisma.deploy.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      include: {
        app: { select: { name: true } },
        server: { select: { name: true } },
      },
    }),
    prisma.deploy.count({ where }),
  ]);

  return c.json({
    deploys: deploys.map((d) => ({
      id: d.id,
      server: d.server.name,
      app: d.app.name,
      status: d.status,
      commitBefore: d.commitBefore,
      commitAfter: d.commitAfter,
      duration: d.duration,
      outcome: classifyDeployLogOutcome(d.status, d.log),
      triggeredBy: d.triggeredBy,
      createdAt: d.createdAt,
    })),
    total,
  });
});

// ── Rollback ────────────────────────────────────────────────────────────────

// POST /rollback answers 202 with `deploy.status: "running"` and finishes
// asynchronously. The terminal outcome is only readable by polling
// GET /api/v1/deploy/:id until `status` leaves `running`: `rolled_back` or
// `failed` (written from the relay's answer, with the commits and the relay
// payload in `steps`), or `success`/`failed`/`interrupted` when the recovery
// path finalized the row. The 202 status code is part of the contract: do not
// turn this into a synchronous response.
// App.status: blocked-by-preflight and relay-reported success:false set
// `unhealthy`; a relay-reported success writes `healthy` only after the
// post-deploy health gate passes (the same gate finalizeDeploy applies),
// `unhealthy` otherwise. That write lands just after the row turns terminal,
// so the app card can lag the polled row by the length of the gate. A relay
// 4xx marks the row failed directly and leaves App.status untouched; a 5xx or
// a transport failure is handed to recoverBrokenDeploy, which decides the
// final row and app status from a post-rollback health check.
v1Router.post("/rollback", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!isJsonObject(body)) return c.json({ error: "bad_request", message: "Request body must be a JSON object" }, 400);
  const { server, app: appName, to_commit } = body as {
    server?: string; app?: string; to_commit?: string;
  };

  if (!server || !appName) {
    return c.json({ error: "bad_request", message: "server and app are required" }, 400);
  }

  const parsed = serverAppBodySchema.safeParse(body);
  if (!parsed.success) return c.json(badRequestBody(parsed.error), 400);

  if (!APP_NAME_PATTERN.test(appName)) {
    return c.json({ error: "bad_request", message: "Invalid app name" }, 400);
  }

  // An empty to_commit is a present-but-invalid value, not "absent": it
  // fails the pattern and answers 400, so the check is `!== undefined`
  // rather than truthiness.
  if (to_commit !== undefined && !isValidRollbackTarget(to_commit)) {
    return c.json({ error: "bad_request", message: "Invalid to_commit: must be 7 to 40 hex characters (a full or abbreviated commit sha)" }, 400);
  }

  const actor = getActorContext(c);
  const resolved = await findOwnedServerByIdOrName(actor, server);
  if (resolved.kind !== "found") return serverRefusal(c, resolved.kind, server);
  const srv = resolved.server;
  if (isMetricsOnly(srv)) return c.json(METRICS_ONLY, 409);
  // A non-admin must not make the panel call a private relayUrl (rows stored before
  // registration was checked, or a DNS change since).
  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: srv.relayUrl }, srv.id);
  if (denied) return denied;

  // Build the relay path BEFORE the Deploy row exists: a refused name answers
  // 400 with no row, no audit entry and no recoverBrokenDeploy (the row would
  // otherwise be handed to connection-lost recovery by the catch below).
  const rollbackPath = relayPathOrNull(appName, "/rollback");
  if (rollbackPath === null) return c.json(INVALID_APP_NAME_BODY, 400);

  const appRecord = await prisma.app.findUnique({
    where: { serverId_name: { serverId: srv.id, name: appName } },
  });
  if (!appRecord) return c.json({ error: "not_found", message: `App "${appName}" not found` }, 404);

  const triggeredBy = c.get("authType") === "api_key" ? "api" : "panel";

  const deploy = await prisma.deploy.create({
    data: { serverId: srv.id, appId: appRecord.id, status: "running", triggeredBy, kind: "rollback" },
  });

  audit("rollback", `${appName} on ${srv.name}`, `deployId: ${deploy.id}, via: v1 api`, triggeredBy === "api" ? `api:${c.get("apiKeyName") ?? "unknown"}` : "panel", getActorUserId(c));

  // Fire and forget
  const deployId = deploy.id;
  (async () => {
    // This handler drives the deploy record itself (relayRequest, then a
    // direct prisma.deploy.update below) instead of going through
    // streamDeploy, so it must register the id here too or the periodic
    // stuck-sweep (startup.ts's recoverStuckDeploys) can finalize a
    // rollback that is still genuinely in flight once it crosses the
    // 2-minute threshold. Registration is refcounted (deploy-recovery.ts),
    // so this plain unconditional try/finally is safe even when the catch
    // block below hands the id off to recoverBrokenDeploy: recoverBrokenDeploy
    // holds its OWN registration on the same id for the duration of its
    // (fire-and-forget) run, independent of this one, so the id stays
    // registered until recovery itself releases its hold.
    registerActiveDeploy(deployId);
    try {
      const raw = await relayRequest<
        { success?: boolean; commitBefore?: string; commitAfter?: string } & {
          result?: { success?: boolean; commitBefore?: string; commitAfter?: string };
          historyWarning?: unknown;
        }
      >({
        serverId: srv.id,
        actor,
        path: rollbackPath,
        method: "POST",
        body: { to_commit },
        headers: { "X-Deploy-Id": deployId },
      });

      // agent-relay nests the payload under `result` only when the rollback
      // was blocked by preflight; a completed attempt (success or a
      // non-preflight failure) spreads success/commits at the top level
      // instead. See apps.ts's twin rollback route for the full rationale.
      // `log` keeps the raw, unmodified body (same convention as apps.ts),
      // so GET /deploy/:id's steps[0] preserves whichever shape relay sent.
      const payload = raw.result ?? raw;

      await prisma.deploy.update({
        where: { id: deployId },
        data: {
          status: payload.success ? "rolled_back" : "failed",
          commitBefore: storableCommit(payload.commitBefore),
          commitAfter: storableCommit(payload.commitAfter),
          log: JSON.stringify(raw),
          historyWarning: keptHistoryWarning(raw.historyWarning),
        },
      });

      // App card: relay-reported failure -> unhealthy; relay-reported success
      // goes through the same post-deploy health gate as finalizeDeploy
      // (healthy only on a passing verdict, unhealthy otherwise). The helper
      // never throws, so a failed write cannot fall into the catch block
      // below and hand an already-finalized row to recoverBrokenDeploy.
      await setAppStatusAfterRollback({
        appId: appRecord.id,
        serverId: srv.id,
        appName,
        relaySuccess: !!payload.success,
        tag: "v1 rollback",
      });
    } catch (err) {
      // A RelayError with a 4xx status means agent-relay (or our own relay
      // lookup) already gave a definite answer: the request was received
      // and rejected (e.g. "no previous deploy to roll back to"), not a
      // connection that dropped mid-flight. Routing this into
      // recoverBrokenDeploy would run the post-deploy health probe, which
      // can't tell "rollback never ran, app still healthy from the prior
      // deploy" apart from "rollback succeeded", silently turning a real
      // failure into a green success row (mirrors apps.ts's rollback route,
      // PR #124). Mark the row failed directly instead.
      //
      // `log` is stored as a JSON-encoded single-element array (not the
      // bare `err.message` string) so it round-trips through the same
      // steps-normalisation GET /deploy/:id applies to every other log
      // shape: a bare string there falls through the `JSON.parse` catch
      // and comes back as `steps: []`, hiding the failure reason from the
      // MCP caller entirely.
      if (err instanceof RelayError && err.status >= 400 && err.status < 500) {
        await prisma.deploy.update({
          where: { id: deployId },
          data: { status: "failed", log: JSON.stringify([{ error: err.message }]) },
        });
        // A 4xx the relay tags after_reset means it attempted `git reset --hard`
        // (the tree may have moved or be partly rewritten): mark it unhealthy. A before-reset
        // (or untagged) 4xx leaves App.status as it was.
        await setAppStatusAfterRollbackRejection({
          appId: appRecord.id,
          appName,
          relayMessage: err.message,
          relayBody: err.body,
          tag: "v1 rollback",
        });
        return;
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      // Fire-and-forget, but with its own .catch (mirrors stream-deploy.ts's
      // guard on the same call): recoverBrokenDeploy's internal prisma
      // calls already each carry a trailing .catch, but a throw before any
      // of them (e.g. verifyDeployHealth itself rejecting) would otherwise
      // become an unhandled rejection. The surrounding IIFE's own .catch at
      // the bottom of this route does NOT cover it, since this call is
      // neither awaited nor returned: the IIFE's promise settles once this
      // function body finishes, not once this un-awaited promise does.
      recoverBrokenDeploy(deployId, appRecord.id, srv.id, appName, errMsg, "rollback", to_commit).catch((recoveryErr) => {
        console.error(`[stuck-sweep] recoverBrokenDeploy failed for ${deployId} (${appName}):`, recoveryErr);
      });
    } finally {
      releaseActiveDeploy(deployId);
    }
  })().catch((e) => console.error("[v1 rollback] background task failed", e));

  return c.json({
    deploy: { id: deployId, status: "running", server: srv.name, app: appName, triggeredBy },
  }, 202);
});

// ── Logs ────────────────────────────────────────────────────────────────────

v1Router.get("/logs", async (c) => {
  const server = c.req.query("server");
  const appName = c.req.query("app");
  const lines = clampLogLines(c.req.query("lines"));

  if (!server || !appName) {
    return c.json({ error: "bad_request", message: "server and app query params are required" }, 400);
  }

  if (!APP_NAME_PATTERN.test(appName)) {
    return c.json({ error: "bad_request", message: "Invalid app name" }, 400);
  }

  const actor = getActorContext(c);
  const resolved = await findOwnedServerByIdOrName(actor, server);
  if (resolved.kind !== "found") return serverRefusal(c, resolved.kind, server);
  const srv = resolved.server;
  if (isMetricsOnly(srv)) return c.json(METRICS_ONLY, 409);
  // A non-admin must not make the panel call a private relayUrl (rows stored before
  // registration was checked, or a DNS change since).
  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: srv.relayUrl }, srv.id);
  if (denied) return denied;

  const logsPath = relayPathOrNull(appName, "/logs", `?lines=${lines}`);
  if (logsPath === null) return c.json(INVALID_APP_NAME_BODY, 400);

  try {
    const result = await relayRequest({
      serverId: srv.id,
      actor,
      path: logsPath,
      maxResponseBytes: RELAY_LOGS_MAX_BYTES,
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status as any);
    throw err;
  }
});

// ── Preflight ────────────────────────────────────────────────────────────────

v1Router.post("/preflight", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!isJsonObject(body)) return c.json({ error: "bad_request", message: "Request body must be a JSON object" }, 400);
  const { server, app: appName } = body as { server?: string; app?: string };

  if (!server || !appName) {
    return c.json({ error: "bad_request", message: "server and app are required" }, 400);
  }

  const parsed = serverAppBodySchema.safeParse(body);
  if (!parsed.success) return c.json(badRequestBody(parsed.error), 400);

  if (!APP_NAME_PATTERN.test(appName)) {
    return c.json({ error: "bad_request", message: "Invalid app name" }, 400);
  }

  const actor = getActorContext(c);
  const resolved = await findOwnedServerByIdOrName(actor, server);
  if (resolved.kind !== "found") return serverRefusal(c, resolved.kind, server);
  const srv = resolved.server;
  if (isMetricsOnly(srv)) return c.json(METRICS_ONLY, 409);
  // A non-admin must not make the panel call a private relayUrl (rows stored before
  // registration was checked, or a DNS change since).
  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: srv.relayUrl }, srv.id);
  if (denied) return denied;

  const preflightPath = relayPathOrNull(appName, "/preflight");
  if (preflightPath === null) return c.json(INVALID_APP_NAME_BODY, 400);

  try {
    const result = await relayRequest<{ passed?: boolean; checks?: Array<{ name: string; passed: boolean; message: string }> }>({
      serverId: srv.id,
      actor,
      path: preflightPath,
    });

    // Merge in the panel-side required-env hard-fail check (same gate the
    // deploy flow enforces before compose runs) and the app-secrets check, see
    // apps.ts's GET .../preflight for the twin implementation and
    // required-env-gate.ts.
    const appRecord = await prisma.app.findUnique({
      where: { serverId_name: { serverId: srv.id, name: appName } },
      select: { id: true, requiredEnvKeys: true },
    });
    if (appRecord) {
      const envCheck = await evaluateRequiredEnv({
        serverId: srv.id,
        appId: appRecord.id,
        appName,
        requiredKeys: appRecord.requiredEnvKeys,
      });
      const added = [envCheck.check, envCheck.secretsCheck].filter((check) => check !== null);
      if (added.length > 0) {
        return c.json({
          ...result,
          passed: (result.passed ?? true) && added.every((check) => check.passed),
          checks: [...(result.checks ?? []), ...added],
        });
      }
    }

    return c.json(result);
  } catch (err) {
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status as any);
    throw err;
  }
});
