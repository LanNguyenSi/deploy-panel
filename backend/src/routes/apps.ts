import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { relayRequest, RelayError } from "../lib/relay.js";
import { clampLogLines, RELAY_ENV_MAX_BYTES, RELAY_LOGS_MAX_BYTES } from "../lib/relay-body.js";
import { streamDeploy } from "../lib/stream-deploy.js";
import { setAppStatusAfterRollback, setAppStatusAfterRollbackRejection } from "../lib/rollback-app-status.js";
import { audit, getActor, getActorUserId } from "../lib/audit.js";
import { recoverBrokenDeploy, registerActiveDeploy, releaseActiveDeploy } from "../lib/deploy-recovery.js";
import { findOwnedServer, getActorContext } from "../lib/ownership.js";
import { denyPrivateServerTargets } from "../lib/target-guard.js";
import { connectGuardRequired } from "../lib/connect-guard.js";
import { isMetricsOnly, METRICS_ONLY } from "../lib/relay-role.js";
import { isPrivateOrLoopbackHost } from "../services/probe-guard.js";
import { listMaskedAppSecrets, listAppSecretKeys, setAppSecret, deleteAppSecret } from "../lib/app-secrets.js";
import { presentEnvEntries, valuesHiddenFrom } from "../lib/env-presentation.js";
import { evaluateRequiredEnv } from "../lib/required-env-gate.js";
import { classifyDeployLogOutcome } from "../lib/deploy-log.js";
import { keptHistoryWarning } from "../lib/history-warning.js";
import { cleanText, isStorableText, storableCommit, unstorableMessage } from "../lib/storable.js";
import { badRequestBody, isJsonObject, NOT_AN_OBJECT_BODY, panelDeployBodySchema } from "../lib/deploy-request-schemas.js";
import { fetchUpstreamByApp, upstreamForApp, type Upstream } from "../lib/upstream.js";
import { COMMIT_SHA_PATTERN } from "../lib/deploy-target.js";
import { relayAppPath, InvalidAppNameError } from "../lib/relay-path.js";

export const appsRouter = new Hono<{ Variables: { deviceServer: boolean } }>();

// Helper to extract serverId from parent route
function getServerId(c: any): string {
  const id = c.req.param("serverId");
  if (!id) throw new Error("serverId is required");
  return id;
}

// Every app-scoped request must prove the actor owns (or admins) the parent
// server. Centralising the check here means individual endpoints don't need
// to repeat the findOwnedServer call — they just operate on the already-
// verified serverId. 404 is intentional (not 403) to avoid leaking whether
// a server exists that the actor can't see.
appsRouter.use("*", async (c, next) => {
  const serverId = c.req.param("serverId");
  if (!serverId) return c.json({ error: "bad_request" }, 400);
  const actor = getActorContext(c);
  const server = await findOwnedServer(actor, serverId);
  if (!server) return c.json({ error: "not_found" }, 404);
  // Most app routes call the relay (and the rest are cheap to refuse): a non-admin
  // whose server stores a private relayUrl gets 400 private_host before any of them.
  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: server.relayUrl }, server.id);
  if (denied) return denied;
  c.set("deviceServer", isMetricsOnly(server));
  return next();
});

const APP_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

// Typed refusal for a name the local APP_NAME_PATTERN refuses, thrown by
// findOrCreateApp instead of a bare Error. A bare Error thrown inside a route
// handler reaches app.onError and answers 500, but a refused name is a caller
// mistake: the deploy route checks the pattern up front (so the refusal
// answers 400 before any row is created), the rollback route catches this
// error and answers the same 400, and bulk deploy reports it in-band per
// app. The name mirrors relay-path.ts's InvalidAppNameError role (a shared
// backstop that keeps an unvalidated name out of both rows and relay URLs);
// the two classes stay separate because that one documents itself as thrown
// by relayAppPath, and its file is not this throw's home.
export class InvalidAppNameForWriteError extends Error {
  constructor(readonly invalidName: string) {
    super(`Invalid app name: must be alphanumeric, hyphens, or underscores (got ${JSON.stringify(invalidName)})`);
    this.name = "InvalidAppNameForWriteError";
  }
}

// GET /api/servers/:serverId/apps — list apps for server
appsRouter.get("/", async (c) => {
  const serverId = getServerId(c);
  const showIgnored = c.req.query("showIgnored") === "true";

  const where: any = { serverId };
  if (!showIgnored) {
    where.OR = [
      { tag: null },
      { tag: { not: "ignored" } },
    ];
  }

  const apps = await prisma.app.findMany({
    where,
    orderBy: { name: "asc" },
    include: {
      _count: { select: { deploys: true } },
    },
  });

  // Newest deploy per app, to classify how it ended; the log is not sent on.
  // One bounded query per app (LIMIT 1): a nested `take` on findMany makes
  // Prisma load every deploy row and log. Deploy rows go only with their app or
  // server (cascade); the opt-in history prune (scripts/prune-history.sh) only
  // clears the log column of old successful deploys, never a row.
  const newest = await Promise.all(
    apps.map((a) =>
      prisma.deploy.findFirst({
        // A refused row never ran: it does not stand in for the newest deploy.
        where: { appId: a.id, kind: { not: "refused" } },
        orderBy: { createdAt: "desc" },
        select: { status: true, log: true },
      }),
    ),
  );

  // `lastDeployOutcome` lets the card say "running previous version" after a
  // failed deploy the relay rolled back from (null: no verdict, see
  // classifyDeployOutcome in lib/deploy-log.ts).
  return c.json({
    apps: apps.map((app, i) => ({
      ...app,
      lastDeployOutcome: newest[i] ? classifyDeployLogOutcome(newest[i]!.status, newest[i]!.log) : null,
    })),
  });
});

// GET /api/servers/:serverId/apps/upstream — staleness per app (deployed
// commit vs remote branch head). Kept off the list route so the list stays
// database-only and never waits on the relay. Data comes from the relay, never
// from a GitHub token in the panel; one relay call per request. A relay that
// is down or older than the upstream fields yields state "unknown", never
// "current".
appsRouter.get("/upstream", async (c) => {
  const serverId = getServerId(c);
  const apps = await prisma.app.findMany({ where: { serverId }, select: { name: true } });
  const listing = apps.length > 0 ? await fetchUpstreamByApp(serverId, getActorContext(c)) : null;
  const upstream: Record<string, Upstream> = {};
  for (const a of apps) upstream[a.name] = upstreamForApp(listing, a.name);
  return c.json({ upstream });
});

// A server stored as a device has no apps: every app route registered below
// this line refuses it before a row or a relay call. The two reads above stay,
// so the server page can still load.
appsRouter.use("*", async (c, next) => {
  if (c.get("deviceServer")) return c.json(METRICS_ONLY, 409);
  return next();
});

// PATCH /api/servers/:serverId/apps/:name/tag — update app tag
appsRouter.patch("/:name/tag", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!isStorableText(name)) return c.json({ error: "not_found" }, 404);
  // Invalid JSON arrives as null and is refused like any other non-object.
  const body = await c.req.json().catch(() => null);
  if (!isJsonObject(body)) return c.json(NOT_AN_OBJECT_BODY, 400);
  const { tag } = body as { tag?: string | null }; // production, development, ignored, or null

  if (tag && !["production", "development", "ignored"].includes(tag)) {
    return c.json({ error: "Invalid tag. Use: production, development, ignored, or null" }, 400);
  }

  try {
    const app = await prisma.app.update({
      where: { serverId_name: { serverId, name } },
      data: { tag: tag || null },
    });
    return c.json({ app });
  } catch (err) {
    // P2025 = Prisma's "record to update does not exist" — a genuine
    // not-found. Any other rejection (dropped connection, constraint
    // violation, etc.) is a real DB/infra failure and must not be masked
    // as a 404; rethrow so app.onError reports it as a 500.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      return c.json({ error: "not_found" }, 404);
    }
    throw err;
  }
});

// PATCH /api/servers/:serverId/apps/:name/live-url — set or clear the public URL.
//
// The live URL is the public address of the deployed app (e.g.
// https://example.com). The agent-relay doesn't know it — it's manually
// entered by an operator and only used as a click-through on the app card.
// Empty string / null / missing clears the field.
appsRouter.patch("/:name/live-url", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!isStorableText(name)) return c.json({ error: "not_found" }, 404);
  // Only an empty body reads as `{}`: a body that does not parse must not clear the URL.
  const text = await c.req.text();
  let body: unknown = {};
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "bad_request", message: "Request body must be valid JSON" }, 400);
    }
  }
  if (!isJsonObject(body)) return c.json(NOT_AN_OBJECT_BODY, 400);
  const raw = typeof body.liveUrl === "string" ? body.liveUrl.trim() : null;

  // Guard against a multi-MB body bloating the row + audit detail. Every
  // sane public URL fits comfortably in 2KB; anything larger is garbage
  // or abuse.
  if (raw && raw.length > 2048) {
    return c.json({ error: "liveUrl exceeds 2048 characters" }, 400);
  }

  // Normalize: empty → null to clear. Otherwise, require a syntactically
  // valid absolute http(s) URL so we don't render a junk <a href>.
  let next: string | null = null;
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return c.json({ error: "liveUrl must use http or https" }, 400);
      }
      // Defense-in-depth against SSRF: the post-deploy gate fetches this URL
      // server-side, so reject an obviously-internal host at write time. A
      // public hostname that resolves to an internal IP is caught at probe
      // time by the gate's resolution check (a write-time DNS lookup would be
      // slow and racy), so we only screen the literal/loopback forms here.
      if (isPrivateOrLoopbackHost(parsed.hostname)) {
        return c.json({ error: "liveUrl must be a public address (private/loopback/link-local hosts are not allowed)" }, 400);
      }
      next = parsed.toString();
    } catch {
      return c.json({ error: "liveUrl must be a valid absolute URL" }, 400);
    }
  }

  try {
    const app = await prisma.app.update({
      where: { serverId_name: { serverId, name } },
      data: { liveUrl: next },
    });
    await audit(
      "app.live_url",
      `${name} on server ${serverId}`,
      next ? `set to ${next}` : "cleared",
      getActor(c),
      getActorUserId(c),
    );
    return c.json({ app });
  } catch (err) {
    // P2025 = Prisma's "record to update does not exist" — a genuine
    // not-found. Any other rejection (dropped connection, constraint
    // violation, etc.) is a real DB/infra failure and must not be masked
    // as a 404; rethrow so app.onError reports it as a 500.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      return c.json({ error: "not_found" }, 404);
    }
    throw err;
  }
});

// DELETE /api/servers/:serverId/apps/:name — hide app from server view
appsRouter.delete("/:name", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!isStorableText(name)) return c.json({ error: "not_found" }, 404);

  try {
    await prisma.app.update({
      where: { serverId_name: { serverId, name } },
      data: { tag: "ignored" },
    });
    return c.json({ hidden: true });
  } catch (err) {
    // P2025 = Prisma's "record to update does not exist" — a genuine
    // not-found. Any other rejection (dropped connection, constraint
    // violation, etc.) is a real DB/infra failure and must not be masked
    // as a 404; rethrow so app.onError reports it as a 500.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      return c.json({ error: "not_found" }, 404);
    }
    throw err;
  }
});

// POST /api/servers/:serverId/apps/:name/deploy — trigger deploy (async)
appsRouter.post("/:name/deploy", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  const body = await c.req.json().catch(() => ({}));

  // Refuse an app name the local pattern rejects BEFORE findOrCreateApp or
  // any Deploy row: without this the throw inside findOrCreateApp reaches
  // app.onError and answers 500 for what is a caller mistake. Same 400
  // invalid_app_name the sibling :name routes (logs, preflight, env,
  // rollback) answer, and nothing is stored.
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);
  // Before any row: a refused body must not leave a deploy in `running`.
  if (!isJsonObject(body)) return c.json(NOT_AN_OBJECT_BODY, 400);
  const parsed = panelDeployBodySchema.safeParse(body);
  if (!parsed.success) return c.json(badRequestBody(parsed.error), 400);
  const { branch, force } = parsed.data;

  const app = await findOrCreateApp(serverId, name);

  // Create deploy record
  const deploy = await prisma.deploy.create({
    data: {
      serverId,
      appId: app.id,
      status: "running",
      triggeredBy: "panel",
    },
  });

  await prisma.app.update({ where: { id: app.id }, data: { status: "deploying" } });

  audit("deploy", `${name} on server ${serverId}`, `deployId: ${deploy.id}`, getActor(c), getActorUserId(c));

  // Get relay info for streaming
  const server = await prisma.server.findUnique({ where: { id: serverId } });

  // Fire and forget — stream deploy steps in real-time
  streamDeploy({
    serverId,
    deployId: deploy.id,
    appId: app.id,
    appName: name,
    relayUrl: server?.relayUrl ?? "",
    relayToken: server?.relayToken ?? null,
    relayRole: server?.relayRole ?? null,
    connectGuard: connectGuardRequired(server, getActorContext(c)),
    body: { branch, force },
    previousStatus: app.status,
  });

  return c.json({ deploy: { id: deploy.id, status: "running" } }, 202);
});

// GET /api/servers/:serverId/apps/:name/deploys/:deployId — single deploy
// status (for polling).
//
// The parent middleware already proved the actor owns (or admins) the
// route's :serverId. Scope the deploy lookup to that same serverId so a
// caller who owns server A can't read a deploy row belonging to server B
// by passing a foreign deployId (cross-tenant IDOR). 404 stays uniform so
// we don't leak whether the foreign deploy exists.
appsRouter.get("/:name/deploys/:deployId", async (c) => {
  const serverId = getServerId(c);
  const deployId = c.req.param("deployId");
  if (!isStorableText(c.req.param("name")) || !isStorableText(deployId)) return c.json({ error: "not_found" }, 404);
  const deploy = await prisma.deploy.findFirst({ where: { id: deployId, serverId } });
  if (!deploy) return c.json({ error: "not_found" }, 404);
  // A row without a history warning answers without the key.
  return c.json({ deploy: { ...deploy, historyWarning: deploy.historyWarning ?? undefined, outcome: classifyDeployLogOutcome(deploy.status, deploy.log) } });
});

// Shape of agent-relay's rollback result (see agent-relay
// src/services/apps.ts RollbackResult / RollbackBlockedResult and
// src/api/routes.ts POST /api/apps/:name/rollback). `preflight` is only
// present when `blocked` is true.
interface RollbackRelayPayload {
  success?: boolean;
  blocked?: boolean;
  commitBefore?: string;
  commitAfter?: string;
  preflight?: { passed: boolean; checks: Array<{ name: string; passed: boolean; message: string; critical?: boolean }> };
  /** The relay could not save its history entry. Sent at the top level only; a blocked rollback carries none. */
  historyWarning?: unknown;
}

// Rollback target guard (same rule in routes/routes/v1.ts): a present `to_commit`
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

// POST /api/servers/:serverId/apps/:name/rollback — trigger rollback
appsRouter.post("/:name/rollback", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  const parsedBody = await c.req.json().catch(() => ({}));
  if (!isJsonObject(parsedBody)) return c.json(NOT_AN_OBJECT_BODY, 400);
  const body = parsedBody as { to_commit?: string };

  // An empty to_commit is a present-but-invalid value, not "absent": it
  // fails the pattern and answers 400, so the check is `!== undefined`
  // rather than truthiness.
  if (body.to_commit !== undefined && !isValidRollbackTarget(body.to_commit)) {
    return c.json({ error: "bad_request", message: "Invalid to_commit: must be 7 to 40 hex characters (a full or abbreviated commit sha)" }, 400);
  }

  // Refuse an app name that is not a safe relay path segment BEFORE creating
  // any app or deploy row or calling the relay: same 400 invalid_app_name the
  // sibling :name routes answer, and nothing is stored or sent. This route has
  // no up-front name pattern of its own, so RELAY_APP_NAME_PATTERN (applied by
  // relayAppPath) is what stops a traversal-shaped `:name` here.
  let rollbackPath: string;
  try {
    rollbackPath = relayAppPath(name, "/rollback");
  } catch (err) {
    if (err instanceof InvalidAppNameError) return c.json({ error: "invalid_app_name" }, 400);
    throw err;
  }

  // Same refusal must hold if findOrCreateApp's OWN pattern (which is today
  // identical to the relay's, but is a separate constant) rejects the name:
  // map its typed error to the same 400 instead of letting it reach
  // app.onError as a 500. Backstop: with the two patterns equal the
  // relayAppPath check above already refused this name.
  let app: Awaited<ReturnType<typeof findOrCreateApp>>;
  try {
    app = await findOrCreateApp(serverId, name);
  } catch (err) {
    if (err instanceof InvalidAppNameForWriteError) return c.json({ error: "invalid_app_name" }, 400);
    throw err;
  }
  const deploy = await prisma.deploy.create({
    data: { serverId, appId: app.id, status: "running", triggeredBy: "panel", kind: "rollback" },
  });

  audit("rollback", `${name} on server ${serverId}`, `deployId: ${deploy.id}`, getActor(c), getActorUserId(c));

  // This route drives the deploy record itself (relayRequest, then a
  // direct prisma.deploy.update below) instead of going through
  // streamDeploy, so it must register the id here too or the periodic
  // stuck-sweep (startup.ts's recoverStuckDeploys) can finalize a rollback
  // that is still genuinely in flight once it crosses the 2-minute
  // threshold. Registration is refcounted (deploy-recovery.ts), so this
  // plain unconditional try/finally is safe even when the catch block
  // below hands the id off to recoverBrokenDeploy: recoverBrokenDeploy
  // holds its OWN registration on the same id for the duration of its
  // (fire-and-forget) run, independent of this one, so the id stays
  // registered until recovery itself releases its hold, not just until
  // this handler's own release below runs.
  registerActiveDeploy(deploy.id);

  try {
    const raw = await relayRequest<RollbackRelayPayload & { result?: RollbackRelayPayload }>({
      serverId,
      actor: getActorContext(c),
      path: rollbackPath,
      method: "POST",
      body: { to_commit: body.to_commit },
      headers: { "X-Deploy-Id": deploy.id },
    });

    // agent-relay nests the payload under a `result` key ONLY when the
    // rollback was blocked by preflight (mirrors the blocked-deploy
    // convention on POST /api/apps/:name/deploy: `{ result: { blocked:
    // true, success: false, preflight, ... } }`). A completed attempt
    // (success or a non-preflight failure) spreads those same fields at
    // the top level instead: `{ deploy, success, commitBefore, ... }`.
    // Reading only the top level (the old behaviour) silently dropped
    // `success`/`blocked`/`commitBefore`/`commitAfter` on a blocked
    // rollback, which read as an empty/failed row with no explanation.
    //
    // The `success: false` (non-preflight failure) branch of that flat
    // shape is defensive: not currently emitted by agent-relay — its real
    // non-preflight rollback failure path answers HTTP 400 `{ error }`
    // instead, which lands in the `catch` below via RelayError, not here.
    // Kept in case a future relay version starts reporting failures this way.
    const payload = raw.result ?? raw;
    const success = payload.success === true;
    const historyWarning = keptHistoryWarning(raw.historyWarning);

    await prisma.deploy.update({
      where: { id: deploy.id },
      data: {
        status: success ? "rolled_back" : "failed",
        commitBefore: storableCommit(payload.commitBefore),
        commitAfter: storableCommit(payload.commitAfter),
        log: JSON.stringify(raw),
        historyWarning,
      },
    });

    // App card: relay-reported failure -> unhealthy; relay-reported success
    // goes through the same post-deploy health gate as finalizeDeploy
    // (healthy only on a passing verdict, unhealthy otherwise). The gate can
    // take up to about a minute, so it runs after this response is sent
    // (fire and forget; the response contract is unchanged). The helper never
    // throws, so nothing here can fall into the catch block below and hand an
    // already-finalized row to recoverBrokenDeploy.
    void setAppStatusAfterRollback({
      appId: app.id,
      serverId,
      appName: name,
      relaySuccess: success,
      tag: "apps rollback",
    });

    // Set after the spread: it replaces the relay's unchecked value, and an
    // `undefined` one leaves the key out of the answer.
    return c.json({ deploy: { id: deploy.id, ...payload, historyWarning } });
  } catch (err) {
    // A RelayError with a 4xx status means agent-relay (or our own relay
    // lookup) already gave a definite answer — the request was received
    // and rejected (e.g. "no previous deploy to roll back to"), not a
    // connection that dropped mid-flight. Routing this into
    // recoverBrokenDeploy would run the post-deploy health probe, which
    // can't tell "rollback never ran, app still healthy from the prior
    // deploy" apart from "rollback succeeded" — silently turning a real
    // failure into a green success row. Mark the row failed directly and
    // hand the relay's own message back to the caller instead.
    if (err instanceof RelayError && err.status >= 400 && err.status < 500) {
      await prisma.deploy.update({
        where: { id: deploy.id },
        data: { status: "failed", log: cleanText(err.message) },
      });
      // A 4xx the relay tags after_reset means it attempted `git reset --hard`
      // (the tree may have moved or be partly rewritten): mark it unhealthy. A before-reset
      // (or untagged) 4xx leaves App.status as it was.
      await setAppStatusAfterRollbackRejection({
        appId: app.id,
        appName: name,
        relayMessage: err.message,
        relayBody: err.body,
        tag: "apps rollback",
      });
      return c.json({ error: "relay_error", message: err.message }, err.status as any);
    }

    // A rollback restarts the same container stack as a deploy, so the
    // relay connection can break the same way — especially when the
    // deploy-panel rolls back itself. Hand the deploy off to
    // recoverBrokenDeploy (same pattern as v1.ts:243 and stream-deploy)
    // instead of writing `failed` directly. Recovery runs the post-deploy
    // health gate (container run-state via `docker compose ps` + public
    // route probe, fail-closed) and flips the deploy row to `success` or
    // `failed` based on actual container health, not on the relay socket state.
    //
    // We do NOT await — recovery polls for up to ~1 minute. The HTTP caller
    // still gets the RelayError response immediately; the deploy row
    // stays `running` until recovery writes the final status, matching
    // the v1 rollback semantics.
    //
    // Reached only for transport failures (fetch/abort/timeout — not a
    // RelayError) or a non-4xx RelayError (e.g. a 5xx from the relay
    // itself), where a broken/degraded connection is still plausible.
    const errMsg = err instanceof Error ? err.message : String(err);
    // Fire-and-forget, but with its own .catch (mirrors stream-deploy.ts's
    // guard on the same call): recoverBrokenDeploy's internal prisma calls
    // already each carry a trailing .catch, but a throw before any of them
    // (e.g. verifyDeployHealth itself rejecting) would otherwise become an
    // unhandled rejection. Node >=20 treats that as fatal by default and
    // prod runs this as a single container under restart: unless-stopped.
    recoverBrokenDeploy(deploy.id, app.id, serverId, name, errMsg, "rollback", body.to_commit).catch((recoveryErr) => {
      console.error(`[stuck-sweep] recoverBrokenDeploy failed for ${deploy.id} (${name}):`, recoveryErr);
    });
    if (err instanceof RelayError) return c.json({ error: "relay_error", message: err.message }, err.status as any);
    throw err;
  } finally {
    releaseActiveDeploy(deploy.id);
  }
});

// GET /api/servers/:serverId/apps/:name/logs — get logs
appsRouter.get("/:name/logs", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);
  const lines = clampLogLines(c.req.query("lines"));

  try {
    const result = await relayRequest({
      serverId,
      actor: getActorContext(c),
      path: relayAppPath(name, "/logs", `?lines=${lines}`),
      maxResponseBytes: RELAY_LOGS_MAX_BYTES,
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof InvalidAppNameError) return c.json({ error: "invalid_app_name" }, 400);
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status as any);
    throw err;
  }
});

// GET /api/servers/:serverId/apps/:name/preflight — run preflight checks
//
// Merges in a panel-side "required-env" check on top of whatever the relay
// reports: an app that declares requiredEnvKeys (see PUT .../required-env-keys)
// hard-fails preflight (passed: false, not just an informational note) when
// one of those keys would still resolve empty/unset — accounting for both
// the relay's current .env AND any panel-managed secret that deploy-time
// provisioning would apply (lib/required-env-gate.ts). Without
// requiredEnvKeys the check appears only when the relay refuses to read the
// app's .env or the connect guard refuses that read, which would block the deploy. A second failing check,
// "app-secrets", names the stored secrets that do not decrypt, with or without
// requiredEnvKeys.
appsRouter.get("/:name/preflight", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);

  try {
    const result = await relayRequest<{ passed?: boolean; checks?: Array<{ name: string; passed: boolean; message: string }> }>({
      serverId,
      actor: getActorContext(c),
      path: relayAppPath(name, "/preflight"),
    });

    const app = await prisma.app.findUnique({
      where: { serverId_name: { serverId, name } },
      select: { id: true, requiredEnvKeys: true },
    });
    if (app) {
      const envCheck = await evaluateRequiredEnv({
        serverId,
        appId: app.id,
        appName: name,
        requiredKeys: app.requiredEnvKeys,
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
    if (err instanceof InvalidAppNameError) return c.json({ error: "invalid_app_name" }, 400);
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status as any);
    throw err;
  }
});

// POST /api/servers/:serverId/apps/bulk-deploy — deploy multiple apps in parallel.
//
// Delegates the actual relay round-trip + deploy-row bookkeeping to
// `streamDeploy()`, the same helper the single-deploy endpoint uses.
// The earlier implementation reinvented the wheel (inline `relayRequest`
// + manual prisma updates + ad-hoc error recovery), which diverged from
// the single-deploy path in three ways:
//
//   - no step streaming / SSE, so the UI saw deploys as frozen
//   - `app.status = "deploying"` was written inside the fire-and-forget
//     IIFE, racing against any follow-up poll
//   - a failing prisma.deploy.create mid-loop would leave earlier apps'
//     audit + deploy rows orphaned
//
// Routing the bulk path through `streamDeploy` gets us parity and drops
// ~30 lines of duplicated logic at the same time.
appsRouter.post("/bulk-deploy", async (c) => {
  const serverId = getServerId(c);
  const body = await c.req.json().catch(() => ({}));
  if (!isJsonObject(body)) return c.json(NOT_AN_OBJECT_BODY, 400);
  const parsed = panelDeployBodySchema.safeParse(body);
  if (!parsed.success) return c.json(badRequestBody(parsed.error), 400);
  const { force } = parsed.data;
  const { apps: rawAppNames } = body as { apps?: string[] };

  if (!rawAppNames || !Array.isArray(rawAppNames) || rawAppNames.length === 0) {
    return c.json({ error: "bad_request", message: "apps array is required" }, 400);
  }

  // Dedupe + cap so a single operator click can't spawn thousands of
  // concurrent relay calls.
  const appNames = Array.from(new Set(rawAppNames));
  if (appNames.length > 50) {
    return c.json(
      { error: "bad_request", message: "bulk deploy capped at 50 apps per call" },
      400,
    );
  }

  // Fetch the server once — streamDeploy needs relayUrl + relayToken
  // per call. Doing this upfront also gives us a clean 404 path instead
  // of discovering the missing server inside each per-app loop.
  const server = await prisma.server.findUnique({ where: { id: serverId } });
  if (!server) return c.json({ error: "not_found" }, 404);

  const actor = getActor(c);
  const actorUserId = getActorUserId(c);

  // One audit row for the whole batch, so an operator can see the full
  // group at a glance; per-app audit rows are still written below for
  // parity with the single-deploy path.
  audit(
    "bulk-deploy",
    `${appNames.length} app(s) on server ${serverId}`,
    JSON.stringify({ apps: appNames, force: force ?? false }),
    actor,
    actorUserId,
  );

  const results: Array<{
    app: string;
    deployId: string;
    status: string;
    error?: string;
  }> = [];

  for (const name of appNames) {
    // Wrap per-app setup so one bad app name (invalid chars,
    // findOrCreateApp throw, prisma hiccup) doesn't crash the batch and
    // leave earlier apps' bookkeeping committed but invisible to the
    // caller. Errors are reported in-band via the results array.
    try {
      const app = await findOrCreateApp(serverId, name);
      const deploy = await prisma.deploy.create({
        data: { serverId, appId: app.id, status: "running", triggeredBy: "panel" },
      });
      // Hoisted out of the fire-and-forget path so a follow-up poll
      // after the 202 response sees the correct state immediately.
      await prisma.app.update({ where: { id: app.id }, data: { status: "deploying" } });
      audit(
        "deploy",
        `${name} (bulk) on server ${serverId}`,
        `deployId: ${deploy.id}`,
        actor,
        actorUserId,
      );
      results.push({ app: name, deployId: deploy.id, status: "running" });

      streamDeploy({
        serverId,
        deployId: deploy.id,
        appId: app.id,
        appName: name,
        relayUrl: server.relayUrl ?? "",
        relayToken: server.relayToken ?? null,
        relayRole: server.relayRole,
        connectGuard: connectGuardRequired(server, getActorContext(c)),
        body: { force: force ?? false },
        previousStatus: app.status,
      });
    } catch (err) {
      results.push({
        app: name,
        deployId: "",
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return c.json({ deploys: results }, 202);
});

// ── Env-vars ───────────────────────────────────────────────────────────────
//
// The relay is the source of truth for .env contents (it writes them on the
// VPS filesystem). The panel is a thin proxy that never persists values — it
// only tracks *which keys changed when and by whom* in `env_var_changes` so
// the UI can show a "who touched this" history.
//
// What an answer shows is decided in lib/env-presentation.ts: the value of a
// key the app has a stored secret for is never returned, and a caller with an
// API key gets no value at all (it may still write values). PUT therefore takes
// `value: null` as "keep the value the relay has now". The `sensitive` flag is a
// keyword heuristic on the key name; the UI uses it to decide whether to hide a
// value it did get by default.

// Mirror the relay's caps locally so a malicious client can't waste a
// round-trip / bloat the proxy's memory before the relay rejects.
export const ENV_MAX_ENTRIES = 500;
export const ENV_MAX_KEY = 128;
export const ENV_MAX_VALUE = 32_768;

// The env replace route's own request-body cap, sized from the caps above:
// every entry is `{"key":"…","value":"…"}` plus a comma, so the JSON adds a
// fixed wrapper (22 bytes) around key + value; 64 per entry absorbs small
// escaping overhead, and the extra block covers the `{"entries":[…]}`
// wrapper. The route's validation counts characters, this counts bytes.
const ENV_ENTRY_JSON_OVERHEAD = 64;
export const ENV_REPLACE_MAX_BODY_BYTES =
  ENV_MAX_ENTRIES * (ENV_MAX_KEY + ENV_MAX_VALUE + ENV_ENTRY_JSON_OVERHEAD) + 4096;

// The keys of the app's stored secrets; an app the panel has no row for has none.
async function managedEnvKeys(serverId: string, name: string): Promise<ReadonlySet<string>> {
  const app = await prisma.app.findUnique({ where: { serverId_name: { serverId, name } } });
  return app ? listAppSecretKeys(app.id) : new Set<string>();
}

// GET /api/servers/:serverId/apps/:name/env
appsRouter.get("/:name/env", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);

  try {
    const result = await relayRequest<{ entries: { key: string; value: string }[] }>({
      serverId,
      actor: getActorContext(c),
      path: relayAppPath(name, "/env"),
      method: "GET",
      maxResponseBytes: RELAY_ENV_MAX_BYTES,
    });
    // Read after the relay's set, so that a secret stored in between is hidden too.
    const managedKeys = await managedEnvKeys(serverId, name);
    return c.json({ entries: presentEnvEntries(result.entries ?? [], (c as any).get("authType"), managedKeys) });
  } catch (err) {
    if (err instanceof InvalidAppNameError) return c.json({ error: "invalid_app_name" }, 400);
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status as 400 | 404 | 500);
    throw err;
  }
});

// PUT /api/servers/:serverId/apps/:name/env
//
// Body: { entries: [{ key, value }] } — the complete desired set, with two
// exceptions for what an answer does not show: `value: null` keeps the value the
// relay has now, and a managed key left out keeps its line. A string for a
// managed key is refused. The route resolves the set, writes it via the relay,
// diffs it against the state before, and records one audit row per changed key
// (create/update/delete).
//
// Own bodyLimit (the global 1 MiB cap in app.ts skips this path): the entry
// caps allow ~16 MiB of JSON, so the cap here is ENV_REPLACE_MAX_BODY_BYTES.
const envReplaceBodyLimit = bodyLimit({
  maxSize: ENV_REPLACE_MAX_BODY_BYTES,
  onError: (c) =>
    c.json(
      {
        error: "payload_too_large",
        message: `Request body exceeds the env replace limit (${ENV_REPLACE_MAX_BODY_BYTES} bytes)`,
      },
      413,
    ),
});

appsRouter.use("/:name/env", (c, next) =>
  c.req.method === "PUT" ? envReplaceBodyLimit(c, next) : next(),
);

appsRouter.put("/:name/env", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);

  // Shared guard, backstop below the pattern above (which mirrors the same
  // relay rule): refuse any name the relay path builder rejects BEFORE
  // upserting an App row or calling the relay, so a future divergence in
  // either pattern cannot leak a non-segment name into the URL or a row.
  let envPath: string;
  try {
    envPath = relayAppPath(name, "/env");
  } catch (err) {
    if (err instanceof InvalidAppNameError) return c.json({ error: "invalid_app_name" }, 400);
    throw err;
  }

  const body = await c.req.json().catch(() => null);
  if (!body || !Array.isArray(body.entries)) {
    return c.json({ error: "Body must be { entries: [{ key, value }] }" }, 400);
  }

  // Shape validation is re-enforced by the relay; we only short-circuit the
  // obvious mistakes here so we don't hit the network for malformed input.
  const rawEntries = body.entries as unknown[];
  if (rawEntries.length > ENV_MAX_ENTRIES) {
    return c.json({ error: `Too many entries (max ${ENV_MAX_ENTRIES})` }, 400);
  }
  const seen = new Set<string>();
  const entries: { key: string; value: string | null }[] = [];
  for (const row of rawEntries) {
    if (!row || typeof row !== "object") {
      return c.json({ error: "Each entry must be { key, value }" }, 400);
    }
    const { key, value } = row as { key?: unknown; value?: unknown };
    if (typeof key !== "string" || (typeof value !== "string" && value !== null)) {
      return c.json({ error: "key must be a string and value a string or null" }, 400);
    }
    if (key.length === 0 || key.length > ENV_MAX_KEY) {
      return c.json({ error: `Key length must be 1..${ENV_MAX_KEY}` }, 400);
    }
    // The change history stores the key (never the value), and is written only after the relay.
    if (!isStorableText(key)) return c.json({ error: unstorableMessage("key") }, 400);
    if (value !== null && value.length > ENV_MAX_VALUE) {
      return c.json({ error: `Value for ${key} exceeds ${ENV_MAX_VALUE} chars` }, 400);
    }
    if (seen.has(key)) return c.json({ error: `Duplicate key: ${key}` }, 400);
    seen.add(key);
    entries.push({ key, value });
  }

  // Fetch current set for diff — relay is source of truth.
  let current: { key: string; value: string }[] = [];
  try {
    const prev = await relayRequest<{ entries: { key: string; value: string }[] }>({
      serverId,
      actor: getActorContext(c),
      path: envPath,
      method: "GET",
      maxResponseBytes: RELAY_ENV_MAX_BYTES,
    });
    current = prev.entries ?? [];
  } catch (err) {
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status as 400 | 404 | 500);
    throw err;
  }

  // Resolve the set to write. The keys of the stored secrets are read after the
  // relay's set, so that a secret stored in between is hidden in the answer.
  const managedKeys = await managedEnvKeys(serverId, name);
  const prevMap = new Map(current.map((e) => [e.key, e.value]));
  const resolved: { key: string; value: string }[] = [];
  for (const { key, value } of entries) {
    if (value === null) {
      const kept = prevMap.get(key);
      if (kept === undefined) {
        return c.json(
          {
            error: "bad_request",
            message: `${key}: null keeps the value the relay has now, and it has none for this key`,
          },
          400,
        );
      }
      resolved.push({ key, value: kept });
      continue;
    }
    // Refused without a look at the stored value: an answer that depended on it
    // would tell the caller whether it guessed the secret.
    if (managedKeys.has(key)) {
      return c.json(
        {
          error: "bad_request",
          message: `${key} is managed by an app secret: change it in the app secrets, and send null here to keep its line`,
        },
        400,
      );
    }
    resolved.push({ key, value });
  }
  for (const [key, value] of prevMap) {
    if (managedKeys.has(key) && !seen.has(key)) resolved.push({ key, value });
  }

  // The write goes ahead: an app the panel has no row for gets one now, so that
  // audit rows have a home. A refused request above leaves no row behind.
  // (Backstop mapping: the APP_NAME_PATTERN check at the top of this route
  // makes this throw unreachable today; it keeps a future divergence from
  // turning the refusal into a 500.)
  let app: Awaited<ReturnType<typeof findOrCreateApp>>;
  try {
    app = await findOrCreateApp(serverId, name);
  } catch (err) {
    if (err instanceof InvalidAppNameForWriteError) return c.json({ error: "invalid_app_name" }, 400);
    throw err;
  }

  // Write first; only record history if the write actually succeeded.
  try {
    await relayRequest({
      serverId,
      actor: getActorContext(c),
      path: envPath,
      method: "PUT",
      body: { entries: resolved },
      maxResponseBytes: RELAY_ENV_MAX_BYTES,
    });
  } catch (err) {
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status as 400 | 404 | 500);
    throw err;
  }

  const nextMap = new Map(resolved.map((e) => [e.key, e.value]));
  // For a caller the values are hidden from, a sent string counts as an update,
  // so that `changes` and the history do not tell it whether the string equals
  // the stored value. The relay's answer to the write is not covered
  // (docs/configuration.md, "Env values").
  const authType: string | undefined = (c as any).get("authType");
  const sentValues = new Set(entries.filter((e) => e.value !== null).map((e) => e.key));
  const hideEquality = valuesHiddenFrom(authType);
  const actor = getActor(c);
  const changes: { key: string; changeType: "create" | "update" | "delete" }[] = [];
  for (const [key, value] of nextMap) {
    const was = prevMap.get(key);
    if (was === undefined) changes.push({ key, changeType: "create" });
    else if (hideEquality ? sentValues.has(key) : was !== value) changes.push({ key, changeType: "update" });
  }
  for (const key of prevMap.keys()) {
    if (!nextMap.has(key)) changes.push({ key, changeType: "delete" });
  }

  if (changes.length > 0) {
    await prisma.envVarChange.createMany({
      data: changes.map((ch) => ({ appId: app.id, key: ch.key, changeType: ch.changeType, actor })),
    });
    await audit(
      "app.env.updated",
      `${name} on server ${serverId}`,
      `${changes.length} key(s): ${changes
        .map((ch) => `${ch.changeType}:${ch.key}`)
        .join(", ")
        .slice(0, 500)}`,
      actor,
      getActorUserId(c),
    );
  }

  return c.json({
    entries: presentEnvEntries(resolved, authType, managedKeys),
    changes: changes.length,
    needsRedeploy: changes.length > 0,
  });
});

// GET /api/servers/:serverId/apps/:name/env/history — fact-of-change log
appsRouter.get("/:name/env/history", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!isStorableText(name)) return c.json({ error: "not_found" }, 404);
  const app = await prisma.app.findUnique({
    where: { serverId_name: { serverId, name } },
  });
  if (!app) return c.json({ changes: [] });

  const changes = await prisma.envVarChange.findMany({
    where: { appId: app.id },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return c.json({ changes });
});

// ── App secrets ──────────────────────────────────────────────────────────────
//
// Unlike the env-vars proxy above (source of truth = the VPS filesystem,
// wiped by `git clean -fdx`), secrets here are owned by the panel's own DB
// and re-applied into the relay's .env by the deploy flow on every deploy
// (see lib/provision-secrets.ts). Write-only: GET never returns a value,
// only the key name + whether it's set — see lib/app-secrets.ts.

const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_MAX_KEY = 128;
const SECRET_MAX_VALUE = 32_768;
// Defense-in-depth against .env corruption: a secret value is written
// verbatim into a `KEY=value` line by the relay (see lib/provision-secrets.ts).
// A NUL byte, newline, or CR in the value would either truncate the write or
// let it smuggle in a second "line" (a second KEY=value pair, or corrupt the
// line after it) once merged into the .env file. Reject the whole C0
// control range (\x00-\x1F) plus DEL (\x7F); ordinary secrets never
// legitimately contain any of these.
const CONTROL_CHAR_PATTERN = /[\x00-\x1F\x7F]/;

// GET /api/servers/:serverId/apps/:name/secrets
appsRouter.get("/:name/secrets", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);

  const app = await prisma.app.findUnique({ where: { serverId_name: { serverId, name } } });
  if (!app) return c.json({ secrets: [], requiredEnvKeys: [] });

  const secrets = await listMaskedAppSecrets(app.id);
  return c.json({ secrets, requiredEnvKeys: app.requiredEnvKeys });
});

// PUT /api/servers/:serverId/apps/:name/secrets/:key — set (create or update) one secret.
// Body: { value: string }. Response never echoes the value back.
appsRouter.put("/:name/secrets/:key", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  const key = c.req.param("key");
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);
  if (!SECRET_KEY_PATTERN.test(key) || key.length > SECRET_MAX_KEY) {
    return c.json({ error: "bad_request", message: `Key must match ^[A-Za-z_][A-Za-z0-9_]*$ and be <= ${SECRET_MAX_KEY} chars` }, 400);
  }

  const body = await c.req.json().catch(() => null);
  const value = body && typeof body.value === "string" ? body.value : null;
  if (!value) {
    return c.json({ error: "bad_request", message: "value is required and must be a non-empty string" }, 400);
  }
  if (value.length > SECRET_MAX_VALUE) {
    return c.json({ error: "bad_request", message: `value exceeds ${SECRET_MAX_VALUE} chars` }, 400);
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return c.json({ error: "bad_request", message: "value must not contain control characters (newline, NUL, etc.)" }, 400);
  }

  let app: Awaited<ReturnType<typeof findOrCreateApp>>;
  try {
    app = await findOrCreateApp(serverId, name);
  } catch (err) {
    if (err instanceof InvalidAppNameForWriteError) return c.json({ error: "invalid_app_name" }, 400);
    throw err;
  }
  await setAppSecret(app.id, key, value);
  // Audit the key name only — never the value.
  await audit("app.secret.set", `${name} on server ${serverId}`, `key: ${key}`, getActor(c), getActorUserId(c));

  return c.json({ key, set: true });
});

// DELETE /api/servers/:serverId/apps/:name/secrets/:key
appsRouter.delete("/:name/secrets/:key", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  const key = c.req.param("key");
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);
  if (!isStorableText(key)) return c.json({ error: "not_found" }, 404);

  const app = await prisma.app.findUnique({ where: { serverId_name: { serverId, name } } });
  if (!app) return c.json({ error: "not_found" }, 404);

  const removed = await deleteAppSecret(app.id, key);
  if (removed) {
    await audit("app.secret.delete", `${name} on server ${serverId}`, `key: ${key}`, getActor(c), getActorUserId(c));
  }
  return c.json({ deleted: removed });
});

// PUT /api/servers/:serverId/apps/:name/required-env-keys
//
// Declares which env keys this app requires to run. Body: { keys: string[] }
// (complete desired set, same replace-all convention as PUT .../env). Drives
// the hard-fail gate in GET .../preflight and in the deploy flow itself
// (lib/required-env-gate.ts, lib/provision-secrets.ts).
appsRouter.put("/:name/required-env-keys", async (c) => {
  const serverId = getServerId(c);
  const name = c.req.param("name");
  if (!APP_NAME_PATTERN.test(name)) return c.json({ error: "invalid_app_name" }, 400);

  const body = await c.req.json().catch(() => null);
  if (!body || !Array.isArray(body.keys)) {
    return c.json({ error: "bad_request", message: "Body must be { keys: string[] }" }, 400);
  }

  const keys: string[] = [];
  const seen = new Set<string>();
  for (const k of body.keys) {
    if (typeof k !== "string" || !SECRET_KEY_PATTERN.test(k) || k.length > SECRET_MAX_KEY) {
      return c.json({ error: "bad_request", message: `Invalid key: ${String(k)}` }, 400);
    }
    if (seen.has(k)) continue;
    seen.add(k);
    keys.push(k);
  }

  let app: Awaited<ReturnType<typeof findOrCreateApp>>;
  try {
    app = await findOrCreateApp(serverId, name);
  } catch (err) {
    if (err instanceof InvalidAppNameForWriteError) return c.json({ error: "invalid_app_name" }, 400);
    throw err;
  }
  const updated = await prisma.app.update({ where: { id: app.id }, data: { requiredEnvKeys: keys } });
  await audit(
    "app.required_env_keys.updated",
    `${name} on server ${serverId}`,
    keys.length > 0 ? keys.join(", ") : "(none)",
    getActor(c),
    getActorUserId(c),
  );

  return c.json({ requiredEnvKeys: updated.requiredEnvKeys });
});

// Exported for the backstop test in tests/apps-invalid-app-name-backstop.test.ts:
// the throw is unreachable from any route handler (every caller checks
// APP_NAME_PATTERN or relayAppPath first, except bulk deploy, which reports
// it in-band), so its typed-ness is what the tests pin.
export async function findOrCreateApp(serverId: string, name: string) {
  if (!APP_NAME_PATTERN.test(name)) {
    // Typed (not a bare Error) so every route that reaches this throw can map
    // it to the same 400 invalid_app_name its sibling routes answer; a bare
    // Error would reach app.onError and answer 500.
    throw new InvalidAppNameForWriteError(name);
  }

  return prisma.app.upsert({
    where: { serverId_name: { serverId, name } },
    update: {},
    create: { serverId, name, path: `/home/deploy/apps/${name}` },
  });
}
