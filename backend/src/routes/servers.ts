import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { validatedJson } from "../lib/validator.js";
import { urlV3 } from "../lib/zod-url.js";
import { isStorableText, unstorableMessage } from "../lib/storable.js";
import { prisma } from "../lib/prisma.js";
import { addressChange, audit } from "../lib/server-audit.js";
import {
  findOwnedServer,
  getActorContext,
  serverOwnershipWhere,
} from "../lib/ownership.js";
import { executeSshCommand, SshError, SshTimeoutError } from "../services/ssh-executor.js";
import {
  buildInstallCommand,
  classifyInstallExit,
  extractEmittedToken, parseInstallOutput,
} from "../services/install-relay.js";
import { probeVps } from "../services/probe-vps.js";
import { activeInstalls, isServerMutating } from "../services/active-installs.js";
import {
  setServerStatus,
  probeStatusFromHttp,
  classifyProbeError,
} from "../services/server-status.js";
import {
  readRelaySelfUpdateOutcome,
  type RelayRecordOutcome,
} from "../services/relay-self-update.js";
import {
  assertHostAllowedForNonAdmin,
  assertServerTargetsAllowed,
  consumeProbeQuota,
  isTrustedRelayServer,
} from "../services/probe-guard.js";
import { denyPrivateServerTargets } from "../lib/target-guard.js";
import { isHistoryRange, readMetricHistory } from "../lib/metrics-history.js";
import { relayFetch } from "../lib/relay-fetch.js";
import { applyReportedRole, isMetricsOnly, METRICS_ONLY } from "../lib/relay-role.js";
import { readRelayJson } from "../lib/relay-body.js";
import { createProgressRelay, hideRelayToken } from "../lib/progress-relay.js";
import { connectGuardRequired, connectGuardRequiredForActor } from "../lib/connect-guard.js";
import { openRelayToken, sealRelayToken } from "../lib/relay-token.js";
import {
  computeRelayOutdated,
  fetchRelayHealth,
  getLatestRelayRevision,
  getServerRelayStatus,
  normalizeRevision,
  relayHealthAnswer,
  relayHealthEndpoint,
} from "../lib/ghcr.js";

/** Strip sensitive fields from server objects */
function sanitizeServer(server: any) {
  const { relayToken, sshKeyPath, hostKeySha256, ...safe } = server;
  return {
    ...safe,
    hasRelayToken: !!relayToken,
    // Surface the existence of a stored fingerprint so the re-install
    // UI can warn ("legacy row, no fingerprint pinned — re-TOFU on
    // re-install") without leaking the fingerprint itself.
    hasHostKeyPinned: !!hostKeySha256,
  };
}

/**
 * Answer for a non-admin whose SSH budget (`consumeProbeQuota`, shared by the
 * four routes that open SSH) is used up.
 */
const SSH_QUOTA_EXCEEDED = { error: "rate_limited", message: "SSH rate limit exceeded; retry shortly" };

/**
 * Where a server's relay is (`host`, `relayUrl`, and the installer that writes
 * them) is changed only with a panel login or PANEL_TOKEN: a route that does
 * either refuses a request this is true for, an admin key included. No authType
 * (development without PANEL_TOKEN) counts as the panel token.
 */
function isApiKeyRequest(c: Context): boolean {
  return (c as any).get("authType") === "api_key";
}

const PANEL_AUTH_REQUIRED = {
  error: "panel_auth_required",
  message:
    "an API key cannot change a server's host, relay URL or relay role or run the relay installer; use a panel login or PANEL_TOKEN",
};

/**
 * Whether storing `next` ("" stores none) changes the relay token. Compared in
 * plaintext; a stored value that does not open counts as different.
 */
function relayTokenChanges(stored: string | null, next: string): boolean {
  try {
    return (openRelayToken(stored) ?? "") !== next;
  } catch {
    return true;
  }
}

/**
 * Audit detail of a server edit: the fields whose value differs from the
 * stored row, "" when none does. Host and relay URL carry old and new value as
 * `addressChange` shows them; the token only says whether it was set or
 * cleared.
 */
function serverChangeDetail(
  before: {
    name: string;
    host: string;
    sshKeyPath: string | null;
    relayUrl: string | null;
    relayToken: string | null;
    alertsEnabled: boolean;
    alertUnreachable: boolean;
    relayRole: string | null;
  },
  data: z.infer<typeof updateServerSchema>,
): string {
  const changed: string[] = [];
  if (data.name !== undefined && data.name !== before.name) changed.push("name");
  for (const field of ["host", "relayUrl"] as const) {
    const next = data[field];
    const previous = before[field];
    if (next === undefined || next === previous) continue;
    changed.push(`${field}: ${addressChange(field, previous, next)}`);
  }
  if (data.sshKeyPath !== undefined && data.sshKeyPath !== before.sshKeyPath) changed.push("sshKeyPath");
  if (data.relayToken !== undefined && relayTokenChanges(before.relayToken, data.relayToken)) {
    changed.push(`relayToken: ${data.relayToken === "" ? "cleared" : "set"}`);
  }
  if (data.alertsEnabled !== undefined && data.alertsEnabled !== before.alertsEnabled) {
    changed.push(`alertsEnabled: ${data.alertsEnabled ? "on" : "off"}`);
  }
  if (data.alertUnreachable !== undefined && data.alertUnreachable !== before.alertUnreachable) {
    changed.push(`alertUnreachable: ${data.alertUnreachable ? "on" : "off"}`);
  }
  if (data.relayRole !== undefined && data.relayRole !== before.relayRole) {
    changed.push(`relayRole: ${before.relayRole ?? "unknown"} -> ${data.relayRole}`);
  }
  return changed.join(", ");
}

/**
 * SSE error text when a non-admin's installer reported a relay URL the panel
 * will not store: either not a URL at all (port-only installs print a
 * placeholder such as `http://<set-host-ip>:3001`) or a private address.
 */
function installerRelayUrlMessage(unparsable: boolean): string {
  return unparsable
    ? "the installer did not report a usable relay URL (it printed a placeholder); re-run the install with a public relay domain"
    : "the installer reported a relay URL on a private/loopback address; re-run the install with a public relay domain";
}

export const serversRouter = new Hono();

/**
 * The servers registered under a host, whatever its case or a trailing dot. The
 * id is read too: a caller that changes the host of one row must not count that
 * row against itself.
 */
async function serversOnHost(host: string) {
  const key = (value: string) => value.toLowerCase().replace(/\.$/, "");
  // Compared here: a case-insensitive match in the query reads `_` and `%` as patterns.
  const servers = await prisma.server.findMany({ select: { id: true, name: true, host: true, relayRole: true } });
  return servers.filter((server) => key(server.host) === key(host));
}

/** The answer of both write routes when another row already holds that host. */
const hostConflict = (c: Context) =>
  c.json({ error: "conflict", message: "Server with this host already exists" }, 409);

/** A write refused by a unique index. The host is the only unique column of a server row besides its id. */
const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

/** What the first relay install tells a caller who may not learn which server holds the host. */
const HOST_ALREADY_ONBOARDED =
  "this host is already onboarded; contact your admin if you believe this is an error";

/** A request text that the database stores, so one it cannot store is refused. */
const storable = <S extends z.ZodType<string>>(schema: S, field: string) =>
  schema.refine(isStorableText, { error: unstorableMessage(field) });

export const createServerSchema = z.object({
  name: storable(z.string().min(1).max(100), "name"),
  host: storable(z.string().min(1).max(255), "host"),
  sshKeyPath: storable(z.string(), "sshKeyPath").optional(),
  relayUrl: storable(urlV3(), "relayUrl").optional(),
  relayToken: z.string().optional(),
});

const updateServerSchema = createServerSchema.partial().extend({
  alertsEnabled: z.boolean().optional(),
  alertUnreachable: z.boolean().optional(),
  // Only back to `full`: a server becomes a device by what its relay reports.
  relayRole: z.literal("full").optional(),
});

// GET /api/servers — list all servers the actor can see
serversRouter.get("/", async (c) => {
  const actor = getActorContext(c);
  const servers = await prisma.server.findMany({
    where: serverOwnershipWhere(actor),
    orderBy: { createdAt: "desc" },
    include: { _count: { select: { apps: true } } },
  });

  return c.json({ servers: servers.map(sanitizeServer) });
});

// GET /api/servers/:id — single server (owner only)
serversRouter.get("/:id", async (c) => {
  const actor = getActorContext(c);
  const owned = await findOwnedServer(actor, c.req.param("id"));
  if (!owned) return c.json({ error: "not_found" }, 404);

  // Fetch again WITH the include-payload now that ownership is confirmed.
  const server = await prisma.server.findUnique({
    where: { id: owned.id },
    include: { apps: true, _count: { select: { deploys: true } } },
  });
  if (!server) return c.json({ error: "not_found" }, 404);
  return c.json({ server: sanitizeServer(server) });
});

// POST /api/servers — add server (owned by the actor unless admin)
serversRouter.post("/", validatedJson(createServerSchema), async (c) => {
  const actor = getActorContext(c);
  const data = c.req.valid("json");

  const denied = await denyPrivateServerTargets(c, actor, {
    host: data.host,
    relayUrl: data.relayUrl,
  });
  if (denied) return denied;

  // The host is stored as written, so the unique index of the database catches
  // only the exact string; this comparison answers the same way for a host that
  // differs from a registered one only in letter case or a trailing dot, whoever
  // owns that row. Nothing is locked, so two creates that differ in spelling and
  // run at the same moment can still both land (docs/api.md).
  const existing = await serversOnHost(data.host);
  if (existing.length > 0) {
    return hostConflict(c);
  }

  // Non-admin actors must own the server they create. Admin rows land with
  // userId=null (admin-shared) so existing flows that seed fleet via the
  // panel UI keep their prior semantics.
  const ownerUserId = actor.isAdmin ? null : actor.userId;
  if (!actor.isAdmin && !ownerUserId) {
    return c.json({ error: "forbidden" }, 403);
  }

  // relayToken arrives as plaintext and is stored sealed; "" stores null.
  let server;
  try {
    server = await prisma.server.create({
      data: {
        ...data,
        ...(data.relayToken !== undefined ? { relayToken: data.relayToken === "" ? null : sealRelayToken(data.relayToken) } : {}),
        userId: ownerUserId,
      },
    });
  } catch (err) {
    // A create that wrote this host after the comparison above ran.
    if (isUniqueViolation(err)) return hostConflict(c);
    throw err;
  }
  audit("server.create", c, server);
  return c.json({ server: sanitizeServer(server) }, 201);
});

// PATCH /api/servers/:id — update server (owner only)
serversRouter.patch("/:id", validatedJson(updateServerSchema), async (c) => {
  const actor = getActorContext(c);
  const id = c.req.param("id");
  const owned = await findOwnedServer(actor, id);
  if (!owned) return c.json({ error: "not_found" }, 404);
  const data = c.req.valid("json");
  // The host this PATCH moves to, undefined when it does not move. Resending a
  // stored value does not move the relay, and it is also what decides whether
  // the host of another row is compared below.
  const newHost = data.host !== undefined && data.host !== owned.host ? data.host : undefined;
  const movesRelay = (data.relayUrl !== undefined && data.relayUrl !== owned.relayUrl) || newHost !== undefined;
  const changesRole = data.relayRole !== undefined && data.relayRole !== owned.relayRole;
  const apiKey = isApiKeyRequest(c);
  if (apiKey && (movesRelay || changesRole)) return c.json(PANEL_AUTH_REQUIRED, 403);

  // A server listed in TRUSTED_RELAY_SERVER_IDS keeps the host and relayUrl
  // the operator set: its use sites skip the private-target check, so a
  // non-admin owner must not be able to move it (for instance to a name whose
  // DNS they later repoint). Resending the stored value is a no-op and passes.
  if (!actor.isAdmin && isTrustedRelayServer(owned.id) && movesRelay) {
    return c.json(
      {
        error: "trusted_server_locked",
        message: "this server's relay target is pinned by the operator; change it with the panel token",
      },
      403,
    );
  }

  // Only the fields this PATCH changes; rows that already hold a private
  // target are caught at their use sites.
  const denied = await denyPrivateServerTargets(c, actor, {
    host: data.host,
    relayUrl: data.relayUrl,
  });
  if (denied) return denied;

  // A new host is looked up the way POST looks it up: a host another row holds
  // in another letter case or with a trailing dot is taken too, whoever owns
  // it (the answer stays the generic one). The row being edited is never that
  // row, so re-spelling its own host passes unless another row already holds
  // that host in another spelling; an unchanged host is not compared at all,
  // so a row colliding with the own host by spelling never stops a PATCH that
  // leaves the host as it is.
  if (newHost !== undefined) {
    const others = await serversOnHost(newHost);
    if (others.some((server) => server.id !== owned.id)) return hostConflict(c);
  }

  // A relay token must not be written while a mutation is in flight: the
  // re-install route stores the token the installer printed, so a token
  // PATCHed from the panel meanwhile would race that write and the caller
  // would store a token the relay never got. Same answer the three
  // mutation routes give each other. Other fields stay patchable.
  if (data.relayToken !== undefined && isServerMutating(owned.id)) {
    return c.json(
      { error: "rate_limited", message: "an install or update is already in progress for this server" },
      429,
    );
  }

  // A submitted relayToken is plaintext and is stored sealed (empty stores
  // null: a sealed "" is a truthy ciphertext, so the panel would send an
  // empty bearer and report hasRelayToken true). Sealed OUTSIDE the try: a
  // throw there (no APP_SECRETS_KEY) must not masquerade as the row's 404.
  const sealedToken = data.relayToken !== undefined ? (data.relayToken === "" ? null : sealRelayToken(data.relayToken)) : undefined;
  // A server that stops being a device raises the unreachable alert again,
  // unless this PATCH says otherwise.
  const patch =
    isMetricsOnly(owned) && data.relayRole === "full" && data.alertUnreachable === undefined
      ? { ...data, alertUnreachable: true }
      : data;
  // Against the row as it was before the write.
  const changes = serverChangeDetail(owned, patch);
  try {
    const server = await prisma.server.update({
      where: { id },
      data: {
        ...patch,
        // An API key's write carries none of these, so a stored value it
        // resends cannot overwrite one changed since `owned` was read.
        ...(apiKey ? { host: undefined, relayUrl: undefined, relayRole: undefined } : {}),
        ...(sealedToken !== undefined ? { relayToken: sealedToken } : {}),
        // Turning alerts off forgets the open problems without a message.
        ...(data.alertsEnabled === false
          ? { alertStates: { deleteMany: {} } }
          : data.alertUnreachable === false
            ? { alertStates: { deleteMany: { kind: "unreachable" } } }
            : {}),
      },
    });
    if (changes) {
      await audit("server.update", c, server, changes);
    }
    return c.json({ server: sanitizeServer(server) });
  } catch (err) {
    // The host is the only unique column of the row, so a unique violation here
    // is the conflict the check above answers: it lands here when a create or
    // another rename writes that same string between that read and this write
    // (nothing is locked, and two different spellings collide in neither).
    // Every other failure stays the answer for a write that did not happen, the
    // P2025 of a row deleted meanwhile included.
    if (isUniqueViolation(err)) return hostConflict(c);
    return c.json({ error: "not_found" }, 404);
  }
});

// DELETE /api/servers/:id — remove server (owner only)
serversRouter.delete("/:id", async (c) => {
  const actor = getActorContext(c);
  const id = c.req.param("id");
  const owned = await findOwnedServer(actor, id);
  if (!owned) return c.json({ error: "not_found" }, 404);

  try {
    const server = await prisma.server.delete({ where: { id } });
    audit("server.delete", c, server);
    return c.json({ deleted: true });
  } catch {
    return c.json({ error: "not_found" }, 404);
  }
});

// POST /api/servers/:id/test — test connection to relay
serversRouter.post("/:id/test", async (c) => {
  const actor = getActorContext(c);
  const server = await findOwnedServer(actor, c.req.param("id"));
  if (!server) return c.json({ error: "not_found" }, 404);

  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: server.relayUrl }, server.id);
  if (denied) return denied;

  if (!server.relayUrl) {
    await setServerStatus({ serverId: server.id, status: "no-relay", source: "probe" });
    return c.json({
      status: "no-relay",
      message: "No relay URL configured",
      relayRevision: null,
      latestRevision: null,
      relayOutdated: null,
    });
  }

  // With a stored relay token the probe is the authenticated GET /api/health,
  // the only source of the relay's revision and version; without one it is the
  // public GET /health, a liveness answer only (relayHealthEndpoint, lib/ghcr.ts).
  // A token that does not open throws before any request: a 500 with no bearer.
  const endpoint = relayHealthEndpoint(server);

  try {
    const response = await relayFetch(server, endpoint.path, {
      headers: endpoint.headers,
      signal: AbortSignal.timeout(5000),
    }, { guarded: connectGuardRequired(server, actor) });

    if (response.ok) {
      const data = (await readRelayJson(response)) as Record<string, unknown> | null;
      // The documented `{ status, version, revision }`, its build fields
      // filled only by an answer from the authenticated endpoint.
      const answer = relayHealthAnswer(data, endpoint.reportsBuild);
      // The role and platform come from the authenticated answer only.
      const roleMismatch = endpoint.reportsBuild
        ? await applyReportedRole(server.id, server.relayUrl, data)
        : null;
      const latestRevision = await getLatestRelayRevision();
      const relayOutdated = computeRelayOutdated(answer.revision, latestRevision);
      // Probe source — an in-flight install / re-install / update-image
      // on this server will short-circuit the write so its final
      // authoritative status wins.
      await setServerStatus({ serverId: server.id, status: "online", source: "probe" });
      return c.json({
        status: "online",
        relay: answer,
        relayRevision: answer.revision,
        latestRevision,
        relayOutdated,
        ...(roleMismatch ? { roleMismatch } : {}),
      });
    }

    // The relay answered, so never "offline": 401/403 is a wrong
    // or missing relay token ("auth"), any other non-2xx is "unknown".
    const status = probeStatusFromHttp(response.status);
    await setServerStatus({ serverId: server.id, status, source: "probe" });
    const latestRevision = await getLatestRelayRevision();
    return c.json({
      status,
      message:
        status === "auth"
          ? `Relay rejected the token (${response.status}); check the relay token`
          : `Relay responded with ${response.status}`,
      relayRevision: null,
      latestRevision,
      relayOutdated: null,
    });
  } catch (err: any) {
    // Shared classifier: only network failures are "offline"; a timeout or a
    // relay answer that cannot be parsed is "unknown"; a local exception
    // (Prisma, panel bug) is not a relay status, so it surfaces as a 500
    // and leaves Server.status untouched.
    const status = classifyProbeError(err);
    if (status === null) throw err;
    await setServerStatus({ serverId: server.id, status, source: "probe" });
    const latestRevision = await getLatestRelayRevision();
    return c.json({
      status,
      message:
        err instanceof SyntaxError
          ? `Relay answered ${endpoint.path} but the response could not be parsed`
          : err.message ?? "Connection failed",
      relayRevision: null,
      latestRevision,
      relayOutdated: null,
    });
  }
});

// GET /api/servers/:id/metrics — stored CPU/RAM/Disk history
serversRouter.get("/:id/metrics", async (c) => {
  const actor = getActorContext(c);
  const server = await findOwnedServer(actor, c.req.param("id"));
  if (!server) return c.json({ error: "not_found" }, 404);

  const range = c.req.query("range");
  if (!isHistoryRange(range)) {
    return c.json({ error: "bad_request", message: "range must be 24h, 7d or 30d" }, 400);
  }
  return c.json(await readMetricHistory(server.id, range, new Date()));
});

// GET /api/servers/:id/system — get CPU/RAM/Disk from relay
serversRouter.get("/:id/system", async (c) => {
  const actor = getActorContext(c);
  const server = await findOwnedServer(actor, c.req.param("id"));
  if (!server) return c.json({ error: "not_found" }, 404);
  if (!server.relayUrl) return c.json({ error: "no_relay" }, 400);

  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: server.relayUrl }, server.id);
  if (denied) return denied;

  try {
    const headers: Record<string, string> = {};
    // Stored sealed (lib/relay-token.ts); a decrypt failure lands in the
    // catch below (502) and the stored value is never sent.
    if (server.relayToken) headers["Authorization"] = `Bearer ${openRelayToken(server.relayToken)}`;

    const res = await relayFetch(server, "/api/system", {
      headers,
      signal: AbortSignal.timeout(5000),
    }, { guarded: connectGuardRequired(server, actor) });

    if (!res.ok) return c.json({ error: "relay_error", status: res.status }, 502);
    return c.json(await readRelayJson(res));
  } catch {
    return c.json({ error: "unreachable" }, 502);
  }
});

/**
 * One concurrent install per actor. Guards against accidental double-
 * click during the 2–5 minute install window and against concurrency
 * collisions (two installs racing to create the same Server row).
 * Stored in-process — fine for single-instance panel deployments; a
 * multi-instance deploy would need Redis-backed tracking. The Set
 * itself now lives in `services/active-installs.ts` so the status-
 * coordination helper can consult it without importing this route
 * file.
 */

const installEnvSchema = z.object({
  // FQDN for Traefik TLS — validated as a conservative hostname shape.
  // Letters, digits, dot, hyphen. 253 is the DNS-name cap.
  relayDomain: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[a-zA-Z0-9.-]+$/, "relayDomain must be a valid hostname")
    .optional(),
  // Let's Encrypt email — zod's built-in email suffices.
  traefikEmail: z.string().email().optional(),
  // Absolute path on the VPS. No shell metachars, no `..` segments
  // (same shape rule agent-relay enforces on compose_file paths since
  // v0.1.1).
  appsDir: z
    .string()
    .min(1)
    .max(255)
    .regex(/^\/[A-Za-z0-9._/-]*$/, "appsDir must be an absolute, simple path")
    .refine((v) => !v.split("/").includes(".."), "appsDir must not contain `..`")
    .optional(),
  // install.sh v0.2.0 mode selector. Optional: if omitted, install.sh
  // auto-detects. The wizard's pre-install probe pre-fills this based
  // on what's already running on the VPS so the user can confirm/override.
  relayMode: z
    .enum(["auto", "greenfield", "existing-traefik", "port-only"])
    .optional(),
  // Docker network for existing-traefik mode. Network names follow
  // docker's `[a-zA-Z0-9][a-zA-Z0-9_.-]+` rule.
  traefikNetwork: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "traefikNetwork must be a valid docker network name")
    .optional(),
  // ACME resolver name on an existing Traefik. Traefik config keys
  // are alnum + `_` / `-`.
  traefikCertResolver: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, "traefikCertResolver must be alnum/underscore/hyphen")
    .optional(),
  // Host bind IP (port-only and greenfield; ignored with existing Traefik). IPv4 / IPv6 shape (loose).
  relayBind: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[0-9a-fA-F:.]+$/, "relayBind must be an IP address")
    .optional(),
  // Absolute path on the VPS where install.sh puts compose + .env.
  // Strict shape: starts with `/`, alnum + `_.-/`, no `..` segments,
  // no shell metachars. The value is templated into `cd <dir>` in
  // update-image / re-install SSH commands.
  relayDir: z
    .string()
    .min(2)
    .max(255)
    .regex(/^\/[A-Za-z0-9._/-]*$/, "relayDir must be an absolute, simple path")
    .refine((v) => !v.split("/").includes(".."), "relayDir must not contain `..`")
    .optional(),
  // Compose filename (basename only, no path). Default is
  // `docker-compose.yml`. Non-default values like
  // `docker-compose.prod.yml` are needed for prod-override installs
  // that carry Traefik labels / custom container_name. Strict shape
  // to be shell-safe when templated into `-f <file>`.
  relayComposeFile: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._-]+\.ya?ml$/, "relayComposeFile must be a YAML filename (no path)")
    .optional(),
});

// password XOR privateKey. Both optional per field, but the body must
// carry exactly one authentication method. Validated by the refine
// below so the error message is stable. Exported for schema pins.
export const sshAuthSchema = z
  .object({
    sshUser: z.string().min(1).max(64).default("root"),
    sshPort: z.number().int().min(1).max(65535).default(22),
    sshPassword: z.string().min(1).optional(),
    sshPrivateKey: z.string().min(1).optional(),
    sshPassphrase: z.string().min(1).optional(),
  })
  .refine(
    (v) => (v.sshPassword ? 1 : 0) + (v.sshPrivateKey ? 1 : 0) === 1,
    {
      message: "exactly one of sshPassword or sshPrivateKey must be provided",
    },
  );

// Covers a slow VPS plus a cold Docker pull; install.sh itself typically
// finishes in 2-5 minutes. Shared by the install and re-install routes.
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

export const installRelaySchema = z
  .object({
    // Server identity the resulting DB row will carry. Validated the
    // same way the create-server form validates these.
    name: storable(z.string().min(1).max(100), "name"),
    host: storable(z.string().min(1).max(255), "host"),
    // Optional: base64 SHA-256 host-key fingerprint captured during
    // the pre-install probe. When present, ssh-executor pins it and
    // rejects with `host_key_rejected` on mismatch — closes the MITM
    // window between probe and install. Format matches `onHostKey`
    // output: base64, 44 chars.
    // SHA-256 base64 is exactly 44 chars (32 bytes → 44 base64 chars
    // including the trailing `=`). A pasted `SHA256:abc=` prefix or a
    // truncated value would never match downstream and produce a
    // confusing host_key_rejected — reject loudly here instead.
    expectedHostKeySha256: z
      .string()
      .length(44)
      .regex(/^[A-Za-z0-9+/]+=$/, "expectedHostKeySha256 must be raw base64 sha256 (no SHA256: prefix)")
      .optional(),
  })
  .merge(installEnvSchema)
  .and(sshAuthSchema);

export const probeVpsSchema = z
  .object({
    host: storable(z.string().min(1).max(255), "host"),
  })
  .and(sshAuthSchema);

// POST /api/servers/probe-vps — run a pre-install diagnostic over
// ephemeral SSH and return the parsed state (what's on :80 / :443,
// running docker containers, suggested install mode).
//
// Open to non-admin actors (user-bound API key or OAuth session) so a
// per-user onboarding flow can run the same wizard. Two SSRF-style
// guards apply *only* to non-admin callers:
//   - Literal-IP host filter via `isPrivateOrLoopbackHost` rejects
//     loopback / RFC1918 / link-local / IPv6 ULA so the probe can't
//     be turned into an internal-network scanner.
//   - Per-actor sliding-window rate limit via `consumeProbeQuota`
//     caps how fast one actor can fan out probes.
// Admins keep their existing behavior (no host filter, no rate limit).
serversRouter.post("/probe-vps", async (c) => {
  const actor = getActorContext(c);
  if (!actor.isAdmin && !actor.userId) {
    return c.json({ error: "forbidden", message: "auth required" }, 403);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "bad_request", message: "body must be JSON" }, 400);
  }
  const parsed = probeVpsSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "bad_request",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      },
      400,
    );
  }
  const input = parsed.data;

  if (!actor.isAdmin) {
    const hostCheck = await assertHostAllowedForNonAdmin(input.host);
    if (!hostCheck.ok) {
      return c.json(
        {
          error: "private_host",
          message:
            hostCheck.reason === "literal"
              ? "non-admin actors cannot probe private/loopback addresses"
              : "host resolves to a private/loopback address",
        },
        400,
      );
    }
    if (!consumeProbeQuota(actor.userId!)) {
      return c.json(SSH_QUOTA_EXCEEDED, 429);
    }
  }

  // The probe opens SSH: refused for the host of a server stored as a device,
  // whoever owns it. Looked up after the checks above, so it costs a non-admin
  // a request of the SSH budget to learn that a host is one.
  if ((await serversOnHost(input.host)).some(isMetricsOnly)) return c.json(METRICS_ONLY, 409);

  try {
    const outcome = await probeVps({
      guardTarget: connectGuardRequiredForActor(actor),
      host: input.host,
      port: input.sshPort,
      user: input.sshUser,
      auth: input.sshPassword
        ? { kind: "password", password: input.sshPassword }
        : {
            kind: "privateKey",
            privateKey: input.sshPrivateKey!,
            passphrase: input.sshPassphrase,
          },
      acceptAnyHostKey: true,
    });
    await audit(
      "server.probe-vps.success",
      c,
      { host: input.host },
      `mode=${outcome.probe.suggestedMode} port80=${outcome.probe.port80.kind}`,
    );
    return c.json({
      probe: outcome.probe,
      // Fingerprint of the host key seen during the probe. The wizard
      // passes it back on install-relay so the backend can MATCH
      // instead of another blind TOFU accept — MITM between probe and
      // install is the narrow window we're closing here.
      ...(outcome.hostKeySha256 ? { hostKeySha256: outcome.hostKeySha256 } : {}),
    });
  } catch (err) {
    let kind = "probe_failed";
    const message = (err as Error).message ?? "probe failed";
    if (err instanceof SshTimeoutError) {
      kind = "timeout";
    } else if (err instanceof SshError) {
      kind = err.kind;
    }
    await audit("server.probe-vps.failed", c, { host: input.host }, kind);
    return c.json({ error: kind, message }, 502);
  }
});

// POST /api/servers/install-relay — run the agent-relay installer on a
// fresh VPS via ephemeral SSH, parse the emitted URL + token, and
// create the Server row. Streams the installer output as SSE so the
// wizard can show a live progress view.
//
// Authorization: a panel login or PANEL_TOKEN; an API key is refused
// (`isApiKeyRequest`). Non-admin actors land their new server with
// `userId = actor.userId` so it's only visible to them (mirrors how the
// re-install / deploy / env routes already work). Admins keep landing rows
// with `userId = null` (admin-shared fleet).
//
// Security posture (see agent-tasks 252556e3):
// - Credentials live in the zod-parsed body for the scope of this
//   handler and get zeroed by ssh-executor after the connect phase.
// - No DB write on failure paths — failed installs leave no trace
//   beyond the audit log entry.
// - Audit log captures host + success, never creds.
// - Installer URL is compile-time; not a body field.
// - Per-actor concurrency lock (`activeInstalls`) prevents fan-out.
serversRouter.post("/install-relay", async (c) => {
  const actor = getActorContext(c);
  if (!actor.isAdmin && !actor.userId) {
    return c.json({ error: "forbidden", message: "auth required" }, 403);
  }
  if (isApiKeyRequest(c)) return c.json(PANEL_AUTH_REQUIRED, 403);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "bad_request", message: "body must be JSON" }, 400);
  }
  const parsed = installRelaySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "bad_request",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      },
      400,
    );
  }
  const input = parsed.data;

  // Same SSRF guard as probe-vps for non-admin actors. install.sh
  // SSH-execs against the supplied host as root, so the same
  // private-IP / DNS-resolved-private filter applies — otherwise a
  // non-admin could bypass the probe gate by jumping straight to
  // install.
  if (!actor.isAdmin) {
    const hostCheck = await assertHostAllowedForNonAdmin(input.host);
    if (!hostCheck.ok) {
      return c.json(
        {
          error: "private_host",
          message:
            hostCheck.reason === "literal"
              ? "non-admin actors cannot install against private/loopback addresses"
              : "host resolves to a private/loopback address",
        },
        400,
      );
    }
  }

  // Uniqueness pre-check. Running install.sh takes 2–5 minutes; if the
  // caller accidentally re-onboards an existing host we'd waste the
  // install window and surface a confusing DB-conflict error at the
  // very end. Bail fast before any SSH happens.
  //
  // The 409 message leaks another tenant's server name to a non-admin
  // caller, so condition the rich detail on `actor.isAdmin` and give
  // non-admins a generic conflict instead.
  const [existing] = await serversOnHost(input.host);
  if (existing) {
    return c.json(
      {
        error: "conflict",
        message: actor.isAdmin
          ? `a server with host ${input.host} is already registered (${existing.name}). Delete it or use the manual form to update its credentials.`
          : HOST_ALREADY_ONBOARDED,
      },
      409,
    );
  }

  const actorKey = actor.userId ?? "admin";
  if (activeInstalls.has(actorKey)) {
    return c.json(
      { error: "rate_limited", message: "an install is already in progress for this actor" },
      429,
    );
  }
  // After every refusal above, so a refused request uses no budget; before the
  // lock and the stream, so this one answers 429 without opening SSH.
  if (!actor.isAdmin && !consumeProbeQuota(actor.userId!)) {
    return c.json(SSH_QUOTA_EXCEEDED, 429);
  }
  activeInstalls.add(actorKey);

  const startTime = Date.now();
  return streamSSE(c, async (stream) => {
    const outputRelay = createProgressRelay(stream);
    // Collect the full stdout so we can parse URL + Token from it
    // after the command finishes. Stderr is streamed to the client
    // for diagnostics but not scanned for success markers.
    let stdoutBuffer = "";
    // Last non-empty stderr line: when the installer download fails, this is
    // curl's own message and goes into the error event.
    let lastStderrLine = "";
    const forwardProgress = (streamKind: "stdout" | "stderr", line: string) => {
      if (streamKind === "stdout") stdoutBuffer += line + "\n";
      else if (line.trim() !== "") lastStderrLine = hideRelayToken(line);
      outputRelay.progress(streamKind, line);
    };

    try {
      const command = buildInstallCommand({
        relayDomain: input.relayDomain,
        traefikEmail: input.traefikEmail,
        appsDir: input.appsDir,
        relayMode: input.relayMode,
        traefikNetwork: input.traefikNetwork,
        traefikCertResolver: input.traefikCertResolver,
        relayBind: input.relayBind,
        relayDir: input.relayDir,
      });

      let observedHostKeySha256: string | undefined;

      const sshResult = await executeSshCommand({
        guardTarget: connectGuardRequiredForActor(actor),
        host: input.host,
        port: input.sshPort,
        user: input.sshUser,
        auth: input.sshPassword
          ? { kind: "password", password: input.sshPassword }
          : {
              kind: "privateKey",
              privateKey: input.sshPrivateKey!,
              passphrase: input.sshPassphrase,
            },
        command,
        onStdout: (line) => {
          forwardProgress("stdout", line);
        },
        onStderr: (line) => {
          forwardProgress("stderr", line);
        },
        acceptAnyHostKey: true,
        onHostKey: (fp) => {
          observedHostKeySha256 = fp.sha256;
        },
        // Pin the host-key fingerprint the wizard captured during the
        // probe. If a MITM swapped hosts between probe and install,
        // the fingerprint differs → ssh2 rejects → we abort before
        // running install.sh on the attacker's box.
        ...(input.expectedHostKeySha256
          ? { expectedHostKeySha256: input.expectedHostKeySha256 }
          : {}),
        timeoutMs: INSTALL_TIMEOUT_MS,
      });

      // The exit code decides first: a non-zero exit is a failed install
      // whatever the output looks like (an installer can print its
      // URL/Token block and fail afterwards).
      if (!sshResult.finished) throw new SshTimeoutError(INSTALL_TIMEOUT_MS);
      const exitError = classifyInstallExit(sshResult.exitCode, lastStderrLine);
      if (exitError) {
        await audit("server.install-relay.failed", c, { host: input.host }, exitError.kind);
        await outputRelay.writeFinal({
          event: "error",
          data: JSON.stringify({ kind: exitError.kind, message: exitError.message }),
        });
        return;
      }

      const parsedOutput = parseInstallOutput(stdoutBuffer);
      if (!parsedOutput.ok) {
        await audit("server.install-relay.failed", c, { host: input.host }, parsedOutput.error.kind);
        await outputRelay.writeFinal({
          event: "error",
          data: JSON.stringify({
            kind: parsedOutput.error.kind,
            message: parsedOutput.error.message,
          }),
        });
        return;
      }

      // The relay URL comes from the installer's stdout, which a host the
      // non-admin controls can set freely. Apply the registration check
      // before it is persisted, or a public host could register an
      // internal relay URL.
      const relayCheck = await assertServerTargetsAllowed(actor, {
        relayUrl: parsedOutput.value.relayUrl,
      });
      if (!relayCheck.ok) {
        const unusable = relayCheck.reason === "unparsable";
        const kind = unusable ? "relay_url_invalid" : "private_host";
        await audit("server.install-relay.failed", c, { host: input.host }, kind);
        await outputRelay.writeFinal({
          event: "error",
          data: JSON.stringify({ kind, message: installerRelayUrlMessage(unusable) }),
        });
        return;
      }

      // Token-parse succeeded — create the Server row now.
      // Persist the host-key fingerprint so re-install can pin it later: the
      // one the caller pinned (`expectedHostKeySha256`, from the wizard's
      // probe), else the one this connection saw. Also record the resolved
      // `relayMode` so the re-install UI can default to the same mode without
      // asking.
      const hostKeySha256 = input.expectedHostKeySha256 ?? observedHostKeySha256;
      const server = await prisma.server.create({
        data: {
          name: input.name,
          host: input.host,
          relayUrl: parsedOutput.value.relayUrl,
          // The installer emits the plaintext token; it is stored sealed
          // (lib/relay-token.ts).
          relayToken: sealRelayToken(parsedOutput.value.relayToken),
          userId: actor.isAdmin ? null : actor.userId,
          ...(hostKeySha256 ? { hostKeySha256 } : {}),
          ...(parsedOutput.value.relayMode
            ? { relayMode: parsedOutput.value.relayMode }
            : {}),
          ...(input.relayDir ? { relayDir: input.relayDir } : {}),
          ...(input.relayComposeFile ? { relayComposeFile: input.relayComposeFile } : {}),
        },
      });
      await audit(
        "server.install-relay.success",
        c,
        server,
        `took ${Math.round((Date.now() - startTime) / 1000)}s`,
      );
      await outputRelay.writeFinal({
        event: "done",
        data: JSON.stringify({
          serverId: server.id,
          name: server.name,
          host: server.host,
          relayUrl: server.relayUrl,
          // v0.2.0 installers emit a Mode line; older ones don't.
          // Surfacing it here lets the wizard's Done step show the
          // resolved mode (purely advisory — not persisted).
          ...(parsedOutput.value.relayMode
            ? { relayMode: parsedOutput.value.relayMode }
            : {}),
        }),
      });
    } catch (err) {
      // Map typed SSH errors into a stable taxonomy the wizard can
      // branch on. Generic JS errors get a catch-all category so the
      // client still gets a useful message.
      let kind: string = "install_failed";
      let message = (err as Error).message ?? "install failed";
      if (err instanceof SshTimeoutError) {
        kind = "timeout";
      } else if (err instanceof SshError) {
        kind = err.kind;
      } else if (isUniqueViolation(err)) {
        // Another write took the host while the installer ran. The stream has
        // its status already, so the conflict is an error event; it names no
        // server, whoever the caller is.
        kind = "conflict";
        message = HOST_ALREADY_ONBOARDED;
      }
      await audit("server.install-relay.failed", c, { host: input.host }, kind);
      await outputRelay.writeFinal({
        event: "error",
        data: JSON.stringify({ kind, message }),
      });
    } finally {
      activeInstalls.delete(actorKey);
    }
  });
});

export const reinstallRelaySchema = z
  .object({
    // Opt-in auth-token rotation. Default: false — install.sh re-uses
    // the existing /opt/agent-relay/.env token, so the relay stays
    // reachable with the same token recorded in our DB. Flip on when
    // the operator believes the token has leaked.
    rotateToken: z.boolean().optional(),
  })
  .merge(installEnvSchema)
  .and(sshAuthSchema);

// POST /api/servers/:id/install-relay — re-install against an already-
// registered server. Mirrors the first-install flow (same SSH exec, same
// output parsing, same refusal of an API key) but:
//   - Operates on an existing Server row (ownership gate, no create).
//   - Pins the host-key fingerprint from DB when present (legacy rows
//     without one fall back to TOFU and capture for next time).
//   - Preserves relayToken by default — install.sh itself re-uses the
//     token in /opt/agent-relay/.env, so we only overwrite the DB when
//     the caller explicitly passes rotateToken=true.
//   - Updates relayUrl / relayMode (and hostKeySha256 on first capture).
//   - A relay URL the installer printed that the guard refuses (private
//     host, or an unparsable placeholder) is never stored, but a rotated
//     or otherwise changed relay token still is: the installer already
//     wrote it on the VPS, so the refusal writes that one field alone
//     (status and URL untouched) before its failure audit and error event.
serversRouter.post("/:id/install-relay", async (c) => {
  const actor = getActorContext(c);
  const server = await findOwnedServer(actor, c.req.param("id"));
  if (!server) return c.json({ error: "not_found" }, 404);
  if (isApiKeyRequest(c)) return c.json(PANEL_AUTH_REQUIRED, 403);
  if (isMetricsOnly(server)) return c.json(METRICS_ONLY, 409);

  // SSH-only route: the host is the target. The row may predate the
  // registration check, so re-check here before any SSH.
  const denied = await denyPrivateServerTargets(c, actor, { host: server.host }, server.id);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "bad_request", message: "body must be JSON" }, 400);
  }
  const parsed = reinstallRelaySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "bad_request",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      },
      400,
    );
  }
  const input = parsed.data;

  // Two locks:
  //   1. Per-server: the same server can never be re-installed twice
  //      in parallel. Two concurrent re-installs of DIFFERENT servers
  //      are fine. Also blocks an in-flight update-image on the same
  //      server — both routes mutate the relay container.
  //   2. Per-actor: a single non-admin user can't fan out 50 parallel
  //      re-installs against their owned fleet (would self-DoS the
  //      panel + spawn 50 SSH sessions). Admin actors share a single
  //      "admin" key, same as first-install.
  const installKey = `reinstall:${server.id}`;
  const updateImageKey = `update-image:${server.id}`;
  const actorKey = `reinstall-actor:${actor.userId ?? "admin"}`;
  if (isServerMutating(server.id) || activeInstalls.has(updateImageKey)) {
    return c.json(
      { error: "rate_limited", message: "an install or update is already in progress for this server" },
      429,
    );
  }
  if (activeInstalls.has(actorKey)) {
    return c.json(
      { error: "rate_limited", message: "another re-install is already in progress for your account" },
      429,
    );
  }
  // Same place as in the first install: after the refusals, before the lock.
  if (!actor.isAdmin && !consumeProbeQuota(actor.userId!)) {
    return c.json(SSH_QUOTA_EXCEEDED, 429);
  }
  activeInstalls.add(installKey);
  activeInstalls.add(actorKey);

  const startTime = Date.now();
  return streamSSE(c, async (stream) => {
    const outputRelay = createProgressRelay(stream);
    let stdoutBuffer = "";
    // Last non-empty stderr line: when the installer download fails, this is
    // curl's own message and goes into the error event.
    let lastStderrLine = "";
    // Set once a token write was tried, so no failure path writes it twice.
    let tokenWriteTried = false;
    // The stored token, opened for comparison. A stored value that does not
    // open counts as changed: the freshly installed relay is the source of
    // truth (see the verdict below).
    const openStoredToken = (): string | null => {
      try {
        return openRelayToken(server.relayToken);
      } catch (err) {
        console.error(
          `[reinstall-relay] Server ${server.id} stores a relay token that does not decrypt; treating it as changed:`,
          err,
        );
        return null;
      }
    };
    // Writes the token field alone, never status, URL, lastSeenAt or mode.
    // A failing write is logged here, without the token, and rethrown: the
    // caller decides which error the client sees, and the write is never
    // retried (tokenWriteTried).
    const writeTokenOnly = async (token: string): Promise<void> => {
      tokenWriteTried = true;
      try {
        await prisma.server.update({
          where: { id: server.id },
          data: { relayToken: sealRelayToken(token) },
        });
      } catch (err) {
        console.error(
          `[reinstall-relay] Server ${server.id}: the new relay token could not be stored and is lost; the panel keeps its older one (${(err as Error).name})`,
        );
        throw err;
      }
    };
    // A failed re-install with token rotation: the installer may already have
    // written a new token, and the old one is deleted on the VPS, so the
    // panel keeps the new one when its `Token:` line reached stdout complete.
    // Without rotation the VPS keeps its old token and a failed install
    // stores nothing. The caller's error stays the one that is reported: a
    // failing write is logged by writeTokenOnly and swallowed here.
    const keepRotatedTokenAfterFailure = async (): Promise<void> => {
      if (!input.rotateToken || tokenWriteTried) return;
      const emitted = extractEmittedToken(stdoutBuffer);
      if (emitted === null || emitted === openStoredToken()) return;
      try {
        await writeTokenOnly(emitted);
      } catch {
        // Already logged by writeTokenOnly.
      }
    };
    // Every forwarded line gets a line break here, so extractEmittedToken's
    // line-break check cannot reject anything in this route. A token cut off
    // mid-line is kept out by the SSH executor instead: it forwards complete
    // lines only and drops an unterminated last line (ssh-executor.test.ts,
    // "a trailing remainder without newline is not a line").
    const forwardProgress = (streamKind: "stdout" | "stderr", line: string) => {
      if (streamKind === "stdout") stdoutBuffer += line + "\n";
      else if (line.trim() !== "") lastStderrLine = hideRelayToken(line);
      outputRelay.progress(streamKind, line);
    };

    try {
      // Resolve effective mode: caller-supplied override > stored mode
      // from last install > undefined (let install.sh auto-detect).
      // Stored value is a free-form string column; narrow it to the
      // enum before forwarding so a corrupted DB value can't end up
      // shell-injected.
      const knownModes = ["auto", "greenfield", "existing-traefik", "port-only"] as const;
      const storedMode = knownModes.find((m) => m === server.relayMode);
      const effectiveMode = input.relayMode ?? storedMode ?? undefined;

      // Effective install dir. Input override wins, else the value
      // stored on first install, else the installer default.
      const effectiveRelayDir = input.relayDir ?? server.relayDir ?? "/opt/agent-relay";

      // Token rotation. install.sh preserves an existing AUTH_TOKEN
      // when it sees <RELAY_DIR>/.env. If the operator wants a fresh
      // token, that file has to go first. The removal runs inside the
      // remote command AFTER the installer was downloaded, so a failed
      // download never costs the VPS its token. buildInstallCommand
      // re-checks the path as a shell-safe absolute path.
      const command = buildInstallCommand(
        {
          relayDomain: input.relayDomain,
          traefikEmail: input.traefikEmail,
          appsDir: input.appsDir,
          relayMode: effectiveMode,
          traefikNetwork: input.traefikNetwork,
          traefikCertResolver: input.traefikCertResolver,
          relayBind: input.relayBind,
          // Forward the resolved dir as an explicit RELAY_DIR so
          // install.sh writes compose/.env at the correct location
          // (matches whatever the prior install used).
          relayDir: effectiveRelayDir,
        },
        input.rotateToken ? { removeBeforeRun: `${effectiveRelayDir}/.env` } : {},
      );

      // Capture the fingerprint we see during this connect so we can
      // update the DB when the stored value is null (legacy row first
      // re-install). We still advertise acceptAnyHostKey: true because
      // ssh-executor's hostVerifier needs that flag to fire, even when
      // expectedHostKeySha256 is set — the latter just turns the verifier
      // from "accept any" into "accept only this one".
      let observedHostKeySha256: string | undefined;

      const sshResult = await executeSshCommand({
        guardTarget: connectGuardRequired(server, actor),
        host: server.host,
        port: input.sshPort,
        user: input.sshUser,
        auth: input.sshPassword
          ? { kind: "password", password: input.sshPassword }
          : {
              kind: "privateKey",
              privateKey: input.sshPrivateKey!,
              passphrase: input.sshPassphrase,
            },
        command,
        onStdout: (line) => {
          forwardProgress("stdout", line);
        },
        onStderr: (line) => {
          forwardProgress("stderr", line);
        },
        acceptAnyHostKey: true,
        onHostKey: (fp) => {
          observedHostKeySha256 = fp.sha256;
        },
        // Pin to the fingerprint captured at first install when we have
        // one. Mismatch → ssh2 rejects the handshake → executeSshCommand
        // throws SshError("host_key_rejected") → the `catch` below maps
        // it to a stream error with a clearer "was this VPS rebuilt?"
        // message.
        ...(server.hostKeySha256
          ? { expectedHostKeySha256: server.hostKeySha256 }
          : {}),
        timeoutMs: INSTALL_TIMEOUT_MS,
      });

      // Persist the freshly-observed fingerprint BEFORE parsing the
      // installer output. Even if parseInstallOutput fails (e.g.
      // install.sh succeeded on the VPS but its output drifted), the
      // SSH handshake completed and the fingerprint we saw is the
      // correct one to pin against next time. Skipping this would
      // leave a legacy row in TOFU mode forever despite a successful
      // connect.
      if (!server.hostKeySha256 && observedHostKeySha256) {
        await prisma.server.update({
          where: { id: server.id },
          data: { hostKeySha256: observedHostKeySha256 },
        });
      }

      // The exit code decides before the output is read: a non-zero exit is
      // a failed re-install whatever the output looks like, and it writes
      // nothing to the row. Two exceptions: the fingerprint above, and with
      // rotateToken the rotated token (keepRotatedTokenAfterFailure).
      if (!sshResult.finished) throw new SshTimeoutError(INSTALL_TIMEOUT_MS);
      const exitError = classifyInstallExit(sshResult.exitCode, lastStderrLine);
      if (exitError) {
        // 97: the download failed before the installer and before the .env
        // removal, so the VPS still holds its token.
        if (exitError.kind !== "installer_fetch_failed") await keepRotatedTokenAfterFailure();
        await audit("server.reinstall-relay.failed", c, server, exitError.kind);
        await outputRelay.writeFinal({
          event: "error",
          data: JSON.stringify({ kind: exitError.kind, message: exitError.message }),
        });
        return;
      }

      const parsedOutput = parseInstallOutput(stdoutBuffer);
      if (!parsedOutput.ok) {
        await keepRotatedTokenAfterFailure();
        await audit("server.reinstall-relay.failed", c, server, parsedOutput.error.kind);
        await outputRelay.writeFinal({
          event: "error",
          data: JSON.stringify({
            kind: parsedOutput.error.kind,
            message: parsedOutput.error.message,
          }),
        });
        return;
      }

      // Token handling:
      //   - install.sh preserves the existing AUTH_TOKEN if it sees
      //     /opt/agent-relay/.env. When the operator opts into
      //     rotation we wipe that file BEFORE the install runs (see
      //     command construction above), so install.sh generates a
      //     fresh token and the emittedToken differs from DB.
      //   - When rotateToken=false but the emitted token still
      //     differs (the VPS-side .env was wiped out-of-band), we
      //     surface that as `tokenDiverged` on the done event so the
      //     UI can flag the tampering signal AND we update the DB
      //     because the VPS is now the source of truth.
      //   - Steady-state: rotateToken=false + emittedToken equals DB →
      //     no relayToken write at all (idempotent re-install).
      //
      // This verdict is computed BEFORE the installer-URL check below on
      // purpose: install.sh has already rewritten the relay's .env by the
      // time its output is read, so a refused relay URL must not leave the
      // row pointing at a token the relay no longer accepts. A changed token
      // is stored before that check.
      const emittedToken = parsedOutput.value.relayToken;
      // The stored token is sealed (lib/relay-token.ts) and install.sh emits
      // plaintext, so the comparison runs on the OPENED stored value: it
      // compares plaintext against plaintext. A stored value that does not
      // open cannot be compared; the freshly installed relay is the source
      // of truth, so it counts as changed and the sealed emitted token
      // replaces the unusable one (and a no-token row vs an emitted token
      // differs anyway).
      const storedToken = openStoredToken();
      const tokenChanged = emittedToken !== storedToken;
      const tokenDiverged = tokenChanged && !input.rotateToken;
      // `tokenRotated` (on the done event) reports the operator-visible
      // outcome: was the relay token actually replaced as a result of
      // this re-install? Only true when we both wiped the .env upstream
      // AND a different token came back.
      const tokenRotated = input.rotateToken === true && tokenChanged;

      // The installer output is parsed completely, so a changed token is
      // stored now, before the URL check and the closing update: the relay
      // on the VPS already answers to the emitted token, and a failure
      // below must not leave the panel holding an older one.
      if (tokenChanged) await writeTokenOnly(emittedToken);

      // Same check as first install: the installer's relay URL is
      // host-controlled output and must not reach the row unchecked. A
      // refusal keeps the token stored above; the refused URL itself never
      // reaches the row, and nothing else is written here: no `status`, no
      // `lastSeenAt`, no `relayUrl`, no `relayMode` / `relayDir` /
      // `relayComposeFile`, no success audit and no `done` event.
      const relayCheck = await assertServerTargetsAllowed(actor, {
        relayUrl: parsedOutput.value.relayUrl,
      });
      if (!relayCheck.ok) {
        const unusable = relayCheck.reason === "unparsable";
        const kind = unusable ? "relay_url_invalid" : "private_host";
        await audit("server.reinstall-relay.failed", c, server, kind);
        await outputRelay.writeFinal({
          event: "error",
          data: JSON.stringify({ kind, message: installerRelayUrlMessage(unusable) }),
        });
        return;
      }

      // Don't persist `auto` as a stored mode — re-install would then
      // pass RELAY_MODE=auto next time, which is identical to omitting
      // the env entirely. Either way install.sh re-detects from
      // scratch, so the stored value carries no information.
      const persistableMode =
        parsedOutput.value.relayMode && parsedOutput.value.relayMode !== "auto"
          ? parsedOutput.value.relayMode
          : undefined;

      // A non-admin re-installing a server listed in TRUSTED_RELAY_SERVER_IDS
      // keeps the stored relayUrl: the listed row skips the use-site check, so
      // the installer's output must not move it. The check above still ran.
      const relayUrlPinned = !actor.isAdmin && isTrustedRelayServer(server.id);

      await prisma.server.update({
        where: { id: server.id },
        data: {
          ...(relayUrlPinned ? {} : { relayUrl: parsedOutput.value.relayUrl }),
          // Reinstall completed successfully. Install.sh just brought
          // the relay up and pulled the latest image — assert
          // `status: online` here as the authoritative post-action
          // state. Without this, probe writes skipped during the
          // install window would have left whatever stale value the
          // last pre-install /test wrote (which could be `offline`
          // from the brief container-missing gap).
          status: "online",
          lastSeenAt: new Date(),
          ...(persistableMode ? { relayMode: persistableMode } : {}),
          // relayToken was already stored above when it changed.
          // Persist relayDir on backfill (legacy rows with a
          // non-default path — /root/git/agent-relay etc). Future
          // calls default to the stored value.
          ...(input.relayDir && input.relayDir !== server.relayDir
            ? { relayDir: input.relayDir }
            : {}),
          // relayComposeFile semantics on re-install: install.sh
          // always writes `$RELAY_DIR/docker-compose.yml`, so after a
          // re-install the prior `docker-compose.prod.yml` override
          // (if any) is effectively gone. Clear the stored value
          // unless the operator explicitly set a new one this run.
          // Update-image will then default to docker-compose.yml,
          // matching install.sh's post-state.
          ...(input.relayComposeFile
            ? { relayComposeFile: input.relayComposeFile }
            : server.relayComposeFile
              ? { relayComposeFile: null }
              : {}),
          // hostKeySha256 was already persisted right after the SSH
          // handshake (see above), so no need to repeat here.
        },
      });

      const auditDetail = [
        `took ${Math.round((Date.now() - startTime) / 1000)}s`,
        persistableMode ? `mode=${persistableMode}` : undefined,
        tokenRotated ? "token-rotated" : undefined,
        tokenDiverged ? "token-divergence" : undefined,
        !server.hostKeySha256 && observedHostKeySha256 ? "fingerprint-captured" : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      await audit("server.reinstall-relay.success", c, server, auditDetail);
      await outputRelay.writeFinal({
        event: "done",
        data: JSON.stringify({
          serverId: server.id,
          name: server.name,
          host: server.host,
          // The stored URL when it is pinned (`relayUrlPinned`), else the one
          // the installer printed.
          relayUrl: relayUrlPinned ? server.relayUrl : parsedOutput.value.relayUrl,
          ...(relayUrlPinned ? { relayUrlPinned: true } : {}),
          tokenRotated,
          tokenDiverged,
          ...(persistableMode ? { relayMode: persistableMode } : {}),
        }),
      });
    } catch (err) {
      await keepRotatedTokenAfterFailure();
      let kind: string = "install_failed";
      let message = (err as Error).message ?? "install failed";
      if (err instanceof SshTimeoutError) {
        kind = "timeout";
      } else if (err instanceof SshError) {
        kind = err.kind;
        if (err.kind === "host_key_rejected") {
          message =
            "Host key does not match the fingerprint captured on first install. Was the VPS rebuilt? Delete this server and onboard it again to re-TOFU.";
        }
      }
      await audit("server.reinstall-relay.failed", c, server, kind);
      await outputRelay.writeFinal({
        event: "error",
        data: JSON.stringify({ kind, message }),
      });
    } finally {
      activeInstalls.delete(installKey);
      activeInstalls.delete(actorKey);
    }
  });
});

/**
 * Build the SSH preflight command that greps a relay's compose file for a
 * `build:` directive. When `composeFile` is given, grep exactly that file
 * (matching what `docker compose -f <file>` would use). When it is null,
 * mirror docker compose's base-file NAME precedence within `relayDir`
 * (compose.yaml > compose.yml > docker-compose.yaml > docker-compose.yml)
 * and `exec grep` the FIRST that exists — so a hand-rolled `compose.yaml`
 * is inspected, not just the install.sh default `docker-compose.yml`.
 * `exec` makes grep's exit code (0 = build present, 1 = absent) the
 * command's exit code; if none of the four names exist the loop falls
 * through to `exit 1` ("not build-based"), leaving the missing-file error
 * to the docker step.
 *
 * Out of scope (pre-existing limitation): compose override files and
 * docker's parent-directory discovery walk — a `build:` in those still
 * bypasses this preflight.
 *
 * Shell-safe: the four names are literals, and both `relayDir` and
 * `composeFile` are zod-validated upstream (absolute path / bare YAML
 * filename, no metachars or quotes) before reaching here.
 */
export function buildComposeInspectCommand(
  relayDir: string,
  composeFile: string | null,
): string {
  const buildGrep = `grep -qE "^[[:space:]]+build:"`;
  if (composeFile) {
    return `bash -c 'cd ${relayDir} && ${buildGrep} "${composeFile}"'`;
  }
  return `bash -c 'cd ${relayDir} && for f in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do [ -f "$f" ] && exec ${buildGrep} "$f"; done; exit 1'`;
}

// POST /api/servers/:id/update-relay-image — fast-path "pull latest
// image and restart container" for an already-installed relay. Does
// NOT touch install.sh, Traefik, networks, compose file, env file, or
// DB fields other than `lastSeenAt` / `status`. Takes ~10-30s vs
// re-install's 2-5min. Use re-install instead when you need to switch
// modes, re-configure Traefik, or recover from a broken install.
//
// Contract:
// - Ownership gate (admin or owner).
// - Ephemeral SSH credentials in the body; not persisted.
// - Pins stored host-key fingerprint — mismatch aborts before any
//   docker command runs.
// - Command is a single `bash -c` that cd's into /opt/agent-relay and
//   runs docker compose pull + up -d. Hardcoded path matches the
//   installer's RELAY_DIR default; if the wizard ever exposes a
//   custom RELAY_DIR, template it in.
export const updateRelayImageSchema = z
  .object({
    // Optional overrides for the relay's install dir + compose file
    // on the VPS. When present and valid, the route persists them to
    // `server.relayDir` / `server.relayComposeFile` so subsequent
    // calls default to the same values.
    relayDir: z
      .string()
      .min(2)
      .max(255)
      .regex(/^\/[A-Za-z0-9._/-]*$/, "relayDir must be an absolute, simple path")
      .refine((v) => !v.split("/").includes(".."), "relayDir must not contain `..`")
      .optional(),
    relayComposeFile: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9._-]+\.ya?ml$/, "relayComposeFile must be a YAML filename (no path)")
      .optional(),
  })
  .and(sshAuthSchema);

serversRouter.post("/:id/update-relay-image", async (c) => {
  const actor = getActorContext(c);
  const server = await findOwnedServer(actor, c.req.param("id"));
  if (!server) return c.json({ error: "not_found" }, 404);
  if (isMetricsOnly(server)) return c.json(METRICS_ONLY, 409);

  // SSH to the host, then a health fetch of the relay URL: both targets.
  // Checked once up front, before the SSE stream and any SSH.
  const denied = await denyPrivateServerTargets(
    c,
    actor,
    { host: server.host, relayUrl: server.relayUrl },
    server.id,
  );
  if (denied) return denied;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "bad_request", message: "body must be JSON" }, 400);
  }
  const parsed = updateRelayImageSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "bad_request",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      },
      400,
    );
  }
  const input = parsed.data;

  // Same two-level lock as re-install: one per server, one per actor.
  // The per-server key is distinct from the reinstall key, and we also
  // block against an in-flight reinstall — the re-install route
  // symmetrically blocks against this one. Both routes mutate the
  // relay container.
  const updateKey = `update-image:${server.id}`;
  const reinstallKey = `reinstall:${server.id}`;
  const actorKey = `update-image-actor:${actor.userId ?? "admin"}`;
  if (isServerMutating(server.id) || activeInstalls.has(reinstallKey)) {
    return c.json(
      {
        error: "rate_limited",
        message: "an install or update is already in progress for this server",
      },
      429,
    );
  }
  if (activeInstalls.has(actorKey)) {
    return c.json(
      { error: "rate_limited", message: "another image update is already in progress for your account" },
      429,
    );
  }
  // Same place as in the install routes: after the refusals, before the lock.
  if (!actor.isAdmin && !consumeProbeQuota(actor.userId!)) {
    return c.json(SSH_QUOTA_EXCEEDED, 429);
  }
  activeInstalls.add(updateKey);
  activeInstalls.add(actorKey);

  const startTime = Date.now();
  return streamSSE(c, async (stream) => {
    const outputRelay = createProgressRelay(stream);
    let stdoutBuffer = "";
    const forwardProgress = (streamKind: "stdout" | "stderr", line: string) => {
      if (streamKind === "stdout") stdoutBuffer += line + "\n";
      outputRelay.progress(streamKind, line);
    };

    try {
      // Resolve effective install dir + compose file: body override >
      // stored value > installer default. Zod validated both fields
      // as shell-safe (absolute path / YAML filename, no `..`, no
      // metachars) and the stored values originate from the same
      // validated source, so templating into the command body is safe.
      const effectiveRelayDir = input.relayDir ?? server.relayDir ?? "/opt/agent-relay";
      const effectiveComposeFile =
        input.relayComposeFile ?? server.relayComposeFile ?? null;
      const composeFlag = effectiveComposeFile ? `-f ${effectiveComposeFile} ` : "";

      // `set -e` + chained `&&`s make any step failure terminate the
      // command non-zero, which executeSshCommand surfaces via the
      // exit code check below. No silent-swallow of pull errors.
      const command = `bash -c 'set -e; cd ${effectiveRelayDir} && docker compose ${composeFlag}pull && docker compose ${composeFlag}up -d'`;

      let observedHostKeySha256: string | undefined;
      let fingerprintPersisted = false;
      const persistFingerprintIfNeeded = async () => {
        if (fingerprintPersisted) return;
        if (!server.hostKeySha256 && observedHostKeySha256) {
          await prisma.server.update({
            where: { id: server.id },
            data: { hostKeySha256: observedHostKeySha256 },
          });
          fingerprintPersisted = true;
        }
      };

      // Preflight: detect compose files that build the image locally
      // (`build: .`) instead of pulling from a registry. `docker compose
      // pull` skips build-based services with "relay Skipped No image to
      // be pulled" and `up -d` is a no-op when config matches the running
      // container — net effect is a silent success that leaves the relay
      // on the previous image. Surface a clear error before touching
      // docker so the operator can fix the compose file (or re-install).
      //
      // Two-stage SSH (preflight → docker) was preferred over compounding
      // both into a single bash command because it keeps the existing
      // command intact, makes the failure mode trivially testable, and
      // doesn't entangle exit-code semantics across two unrelated steps.
      // The grep pattern matches a `build:` directive at any service-key
      // indentation level (`docker-compose.yml` services typically sit at
      // 2- or 4-space indent under `services:`); shell metachars are
      // already shut out by the zod regex on relayDir / relayComposeFile.
      // Probe the compose file (or docker's name-fallback order when none
      // is stored) for a `build:` directive. See buildComposeInspectCommand
      // for the fallback rationale, exit-code mapping, and shell-safety.
      const inspectCommand = buildComposeInspectCommand(
        effectiveRelayDir,
        effectiveComposeFile,
      );
      const inspectResult = await executeSshCommand({
        guardTarget: connectGuardRequired(server, actor),
        host: server.host,
        port: input.sshPort,
        user: input.sshUser,
        auth: input.sshPassword
          ? { kind: "password", password: input.sshPassword }
          : {
              kind: "privateKey",
              privateKey: input.sshPrivateKey!,
              passphrase: input.sshPassphrase,
            },
        command: inspectCommand,
        acceptAnyHostKey: true,
        onHostKey: (fp) => {
          observedHostKeySha256 = fp.sha256;
        },
        ...(server.hostKeySha256
          ? { expectedHostKeySha256: server.hostKeySha256 }
          : {}),
        // 30s is plenty for a single grep over a file that's typically
        // <100 lines; the SSH handshake itself is the dominant cost.
        timeoutMs: 30 * 1000,
      });

      // Persist captured fingerprint NOW so the early-return branch
      // below doesn't throw away a fresh capture from a legacy row.
      await persistFingerprintIfNeeded();

      // grep -q exits 0 when at least one line matches (build: present)
      // and 1 when nothing matched. Higher exit codes (e.g. 2 for "file
      // not found") fall through to the existing docker step — that
      // path's failure handling already explains the missing-relay-dir
      // recovery, so we don't double-up the error here.
      if (inspectResult.exitCode === 0) {
        const kind = "compose_is_build_based";
        const message =
          "This server's compose file uses `build:` instead of pulling a registry image. " +
          "`Update Relay Image` only works with image-based compose. " +
          "Options: (a) Edit the compose file to use `image: ghcr.io/lannguyensi/agent-relay:latest` and re-run; " +
          "(b) use `Re-install Relay` to regenerate the compose from install.sh's template.";
        await audit("server.update-relay-image.failed", c, server, kind);
        await outputRelay.writeFinal({
          event: "error",
          data: JSON.stringify({ kind, message }),
        });
        return;
      }

      const result = await executeSshCommand({
        guardTarget: connectGuardRequired(server, actor),
        host: server.host,
        port: input.sshPort,
        user: input.sshUser,
        auth: input.sshPassword
          ? { kind: "password", password: input.sshPassword }
          : {
              kind: "privateKey",
              privateKey: input.sshPrivateKey!,
              passphrase: input.sshPassphrase,
            },
        command,
        onStdout: (line) => {
          forwardProgress("stdout", line);
        },
        onStderr: (line) => {
          forwardProgress("stderr", line);
        },
        acceptAnyHostKey: true,
        onHostKey: (fp) => {
          observedHostKeySha256 = fp.sha256;
        },
        ...(server.hostKeySha256
          ? { expectedHostKeySha256: server.hostKeySha256 }
          : {}),
        // Image pulls over slow links can take a minute; 3-minute
        // ceiling is generous but still well below the 10-minute
        // install-scale timeout.
        timeoutMs: 3 * 60 * 1000,
      });

      // Persist newly observed fingerprint for legacy rows. The
      // preflight already attempted this; this second call is a no-op
      // unless the preflight call somehow didn't fire onHostKey but the
      // docker call did (defense-in-depth — fingerprintPersisted gates
      // a duplicate write).
      await persistFingerprintIfNeeded();

      // executeSshCommand resolves even on non-zero exit; inspect the
      // exit code and surface a loud error if compose failed. The
      // most common cause is "compose file missing" (someone removed
      // /opt/agent-relay out-of-band) — point them at re-install.
      if (result.exitCode !== 0) {
        const kind = "update_failed";
        const message =
          "docker compose pull/up failed — see stderr above. If /opt/agent-relay is missing, the relay was never installed or was wiped; run 'Re-install Relay' to bootstrap it.";
        await audit("server.update-relay-image.failed", c, server, `exit=${result.exitCode}`);
        await outputRelay.writeFinal({
          event: "error",
          data: JSON.stringify({ kind, message }),
        });
        return;
      }

      // Post-update health check: liveness only, so it stays on the public
      // GET /health and its body is never read (no build field comes from it).
      // The request carries no credential at all: this endpoint answers
      // without one, so the stored relay token is never opened and never sent
      // to a public endpoint, and a stored value that does not open cannot
      // fail the poll either (the build fields come from /api/health only,
      // relayHealthEndpoint in lib/ghcr.ts).
      // The relay may take a few seconds to come back up after compose
      // recreated the container, so try a couple of times with short backoffs
      // before marking offline. Success sets status online; a failure keeps
      // the previous status (the update DID happen, the window was short).
      let healthOk = false;
      if (server.relayUrl) {
        for (const delay of [0, 2000, 4000]) {
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          try {
            const response = await relayFetch(server, "/health", {
              signal: AbortSignal.timeout(5000),
            }, { guarded: connectGuardRequired(server, actor) });
            // Only the status counts here; release the connection unread.
            await response.body?.cancel().catch(() => undefined);
            if (response.ok) {
              healthOk = true;
              break;
            }
          } catch {
            // fall through to retry
          }
        }
      }

      await prisma.server.update({
        where: { id: server.id },
        data: {
          lastSeenAt: new Date(),
          ...(healthOk ? { status: "online" } : {}),
          // Persist relayDir / relayComposeFile if the operator
          // supplied either this run (typically backfilling a legacy
          // row that installed at a non-default path or with a prod
          // compose override). Subsequent calls default to the stored
          // value.
          ...(input.relayDir && input.relayDir !== server.relayDir
            ? { relayDir: input.relayDir }
            : {}),
          ...(input.relayComposeFile && input.relayComposeFile !== server.relayComposeFile
            ? { relayComposeFile: input.relayComposeFile }
            : {}),
        },
      });

      const healthMarker = !server.relayUrl
        ? "health=skipped"
        : healthOk
          ? "health=ok"
          : "health=failed";
      const auditDetail = [
        `took ${Math.round((Date.now() - startTime) / 1000)}s`,
        healthMarker,
        !server.hostKeySha256 && observedHostKeySha256 ? "fingerprint-captured" : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      await audit("server.update-relay-image.success", c, server, auditDetail);
      await outputRelay.writeFinal({
        event: "done",
        data: JSON.stringify({
          serverId: server.id,
          name: server.name,
          host: server.host,
          healthOk,
        }),
      });
    } catch (err) {
      let kind: string = "update_failed";
      let message = (err as Error).message ?? "update failed";
      if (err instanceof SshTimeoutError) {
        kind = "timeout";
      } else if (err instanceof SshError) {
        kind = err.kind;
        if (err.kind === "host_key_rejected") {
          message =
            "Host key does not match the fingerprint captured on first install. Was the VPS rebuilt? Run 'Re-install Relay' to re-establish trust.";
        }
      }
      await audit("server.update-relay-image.failed", c, server, kind);
      await outputRelay.writeFinal({
        event: "error",
        data: JSON.stringify({ kind, message }),
      });
    } finally {
      activeInstalls.delete(updateKey);
      activeInstalls.delete(actorKey);
    }
  });
});

// GET /api/servers/:id/relay-status: compare the running relay revision (its /api/health) with GHCR :latest
serversRouter.get("/:id/relay-status", async (c) => {
  const actor = getActorContext(c);
  const server = await findOwnedServer(actor, c.req.param("id"));
  if (!server) return c.json({ error: "not_found" }, 404);

  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: server.relayUrl }, server.id);
  if (denied) return denied;

  const status = await getServerRelayStatus(server, connectGuardRequired(server, actor));
  return c.json(status);
});

const relaySelfUpdateSchema = z
  .object({
    tag: z
      .string()
      .regex(/^(latest|main-[0-9a-f]{7,40})$/, "tag must be 'latest' or 'main-<hex sha>'")
      .optional(),
  })
  .strict();

// POST /api/servers/:id/relay-self-update: trigger relay self-update without SSH, poll its health endpoint
serversRouter.post("/:id/relay-self-update", async (c) => {
  const actor = getActorContext(c);
  const server = await findOwnedServer(actor, c.req.param("id"));
  if (!server) return c.json({ error: "not_found" }, 404);
  if (isMetricsOnly(server)) return c.json(METRICS_ONLY, 409);

  if (!server.relayUrl) {
    return c.json(
      { error: "no_relay", message: "No relay URL configured for this server" },
      400,
    );
  }

  const denied = await denyPrivateServerTargets(c, actor, { relayUrl: server.relayUrl }, server.id);
  if (denied) return denied;

  let rawBody: unknown = {};
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "bad_request", message: "body must be JSON" }, 400);
    }
  }
  const parsed = relaySelfUpdateSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return c.json(
      {
        error: "bad_request",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      },
      400,
    );
  }

  const selfUpdateKey = `self-update:${server.id}`;
  if (isServerMutating(server.id)) {
    return c.json(
      {
        error: "rate_limited",
        message: "an install or update is already in progress for this server",
      },
      429,
    );
  }
  activeInstalls.add(selfUpdateKey);

  const startTime = Date.now();

  type RecordCtx = {
    previousRevision: string | null;
    targetRevision: string | null;
    latestRevision: string | null;
    /** Revision seen on the relay health endpoint at the end of the poll, if any. */
    relayRevision: string | null;
  };

  // Turn the relay's own self-update record into the panel's answer.
  // Returns null for "no usable record": the caller then keeps its result.
  async function respondFromRecord(outcome: RelayRecordOutcome, ctx: RecordCtx) {
    if (outcome.kind === "none") return null;
    const effectiveLatest = ctx.targetRevision ?? ctx.latestRevision;
    if (outcome.kind === "succeeded") {
      const finalRevision = outcome.revision ?? ctx.relayRevision;
      await setServerStatus({ serverId: server!.id, status: "online", source: "action" });
      const durationSec = Math.round((Date.now() - startTime) / 1000);
      await audit(
        "server.relay-self-update.success",
        c,
        server!,
        `took ${durationSec}s rev=${finalRevision?.slice(0, 7) ?? "unknown"} (relay record)`,
      );
      return c.json({
        status: "online",
        source: "relay_record",
        previousRevision: ctx.previousRevision,
        relayRevision: finalRevision,
        latestRevision: effectiveLatest,
        relayOutdated: computeRelayOutdated(finalRevision, effectiveLatest),
      });
    }
    const base = {
      relayStatus: outcome.relayStatus,
      relayError: outcome.error,
      previousRevision: ctx.previousRevision,
      relayRevision: ctx.relayRevision,
      latestRevision: effectiveLatest,
      relayOutdated: computeRelayOutdated(ctx.relayRevision, effectiveLatest),
    };
    if (outcome.kind === "failed") {
      await audit("server.relay-self-update.failed", c, server!, "relay_reported_failed");
      return c.json(
        {
          error: "self_update_failed",
          kind: "relay_reported_failed",
          message: `${outcome.error ? outcome.error.replace(/[.\s]+$/, "") : `The relay marked the self-update as ${outcome.relayStatus}`}. Use 'Update via SSH (fallback)' to recover.`,
          ...base,
        },
        502,
      );
    }
    // in_progress / unverified: not a failure, the outcome is not known yet.
    await audit("server.relay-self-update.pending", c, server!, outcome.relayStatus);
    return c.json(
      {
        status: "pending",
        kind: outcome.relayStatus === "in_progress" ? "relay_in_progress" : "relay_unverified",
        message:
          outcome.relayStatus === "in_progress"
            ? "It is still running on the relay. Check the relay status again in a minute."
            : `The relay finished the self-update but could not verify the new revision${outcome.error ? ` (${outcome.error})` : ""}. Check the relay status.`,
        ...base,
      },
      202,
    );
  }

  try {
    const previousProbe = await fetchRelayHealth(server, 5000, connectGuardRequired(server, actor));
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (server.relayToken) {
      // Stored sealed (lib/relay-token.ts); a decrypt failure leaves the
      // try/finally below uncaught (a 500 from the route), before the
      // trigger fetch: the stored value is never sent as a bearer.
      headers["Authorization"] = `Bearer ${openRelayToken(server.relayToken)}`;
    }

    let triggerRes: Response;
    try {
      triggerRes = await relayFetch(server, "/api/self-update", {
        method: "POST",
        headers,
        body: JSON.stringify(parsed.data.tag ? { tag: parsed.data.tag } : {}),
        signal: AbortSignal.timeout(60_000),
      }, { guarded: connectGuardRequired(server, actor) });
    } catch (err) {
      // A timeout means the relay accepted the connection but is still busy
      // (it pulls the image before answering 202), so it is not offline.
      if ((err as Error)?.name === "TimeoutError") {
        // The relay may well have accepted the update: ask its own record
        // before reporting a bare timeout.
        const timeoutRecord = await readRelaySelfUpdateOutcome({
          server,
          guarded: connectGuardRequired(server, actor),
          previousRevision: previousProbe.revision,
          targetRevision: null,
          mode: "timeout",
          notBefore: startTime,
        });
        const fromRecord = await respondFromRecord(timeoutRecord, {
          previousRevision: previousProbe.revision,
          targetRevision: null,
          latestRevision: await getLatestRelayRevision(),
          relayRevision: null,
        });
        if (fromRecord) return fromRecord;
        await audit("server.relay-self-update.failed", c, server, "trigger_timeout");
        return c.json(
          {
            error: "self_update_failed",
            kind: "trigger_timeout",
            message:
              "Relay did not answer /api/self-update within 60 s; it may still be pulling the image. Check the relay status before retrying.",
          },
          504,
        );
      }
      const unreachableStatus = classifyProbeError(err);
      if (unreachableStatus) {
        await setServerStatus({
          serverId: server.id,
          status: unreachableStatus,
          source: "action",
        });
      }
      await audit("server.relay-self-update.failed", c, server, "trigger_unreachable");
      return c.json(
        {
          error: "self_update_failed",
          kind: "trigger_unreachable",
          message:
            (err as Error).message ??
            "Could not reach relay /api/self-update. Use 'Update via SSH (fallback)' instead.",
        },
        502,
      );
    }

    const triggerBody = (await readRelayJson(triggerRes).catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const relayErrorMsg =
      typeof triggerBody?.message === "string"
        ? triggerBody.message
        : typeof triggerBody?.error === "string"
          ? triggerBody.error
          : null;

    if (triggerRes.status === 409) {
      await audit("server.relay-self-update.failed", c, server, "relay_busy");
      return c.json(
        {
          error: "conflict",
          kind: "relay_busy",
          message:
            relayErrorMsg ??
            "Relay is currently busy with a deploy, rollback, or self-update. Try again once it finishes.",
        },
        409,
      );
    }

    if (triggerRes.status === 400 || triggerRes.status === 422) {
      const kind =
        typeof triggerBody?.kind === "string"
          ? triggerBody.kind
          : "unsupported_compose";
      await audit("server.relay-self-update.failed", c, server, kind);
      return c.json(
        {
          error: "self_update_refused",
          kind,
          message:
            relayErrorMsg ??
            "Relay refused self-update (for example a build-based compose file or missing compose labels). Use 'Update via SSH (fallback)' instead.",
        },
        422,
      );
    }

    // A relay whose health probe failed before the trigger is down, not old:
    // Traefik answers 404 (no router) or 502/503 for a stopped relay container.
    if (!triggerRes.ok && !previousProbe.online) {
      await setServerStatus({
        serverId: server.id,
        status: previousProbe.failureStatus ?? "unknown",
        source: "action",
      });
      // A 401/403 on the pre-trigger probe means the relay is up and rejects the
      // stored token: the operator must fix the token, not recover over SSH.
      if (previousProbe.failureStatus === "auth") {
        await audit("server.relay-self-update.failed", c, server, "auth");
        return c.json(
          {
            error: "self_update_failed",
            kind: "auth",
            message: `The relay rejected the stored relay token (trigger returned HTTP ${triggerRes.status}). Check the relay token of this server.`,
          },
          502,
        );
      }
      await audit("server.relay-self-update.failed", c, server, "relay_down");
      return c.json(
        {
          error: "self_update_failed",
          kind: "relay_down",
          message: `Relay is not answering its health check (trigger returned HTTP ${triggerRes.status}). Use 'Update via SSH (fallback)' to recover.`,
        },
        502,
      );
    }

    if (triggerRes.status === 404 || triggerRes.status === 405) {
      await audit("server.relay-self-update.failed", c, server, "self_update_unsupported");
      return c.json(
        {
          error: "self_update_refused",
          kind: "self_update_unsupported",
          message:
            "This relay does not support self-update yet (older relay image). Update it once with 'Update via SSH (fallback)'; later updates can use 'Update relay'.",
        },
        422,
      );
    }

    // The health probe answered before the trigger, so the relay is up; only the self-update failed.
    if (!triggerRes.ok) {
      await audit("server.relay-self-update.failed", c, server, `http_${triggerRes.status}`);
      return c.json(
        {
          error: "self_update_failed",
          kind: `http_${triggerRes.status}`,
          message:
            relayErrorMsg ??
            `Relay returned HTTP ${triggerRes.status} on /api/self-update. Use 'Update via SSH (fallback)' if the relay does not support self-update yet.`,
        },
        502,
      );
    }

    const latestRevision = await getLatestRelayRevision();
    const targetRevision =
      normalizeRevision(triggerBody?.targetRevision ?? triggerBody?.revision) ??
      latestRevision;
    const previousRevision =
      normalizeRevision(triggerBody?.previousRevision) ?? previousProbe.revision;

    const pollDelays =
      process.env.NODE_ENV === "test"
        ? [0, 5, 5, 5]
        : [1000, 2000, 3000, 4000, 5000, 5000, 5000, 5000];

    let lastProbe = previousProbe;
    let updatedReady = false;

    for (const delay of pollDelays) {
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      const probe = await fetchRelayHealth(server, 5000, connectGuardRequired(server, actor));
      lastProbe = probe;
      if (!probe.online) continue;

      if (targetRevision) {
        if (probe.revision === targetRevision) {
          updatedReady = true;
          break;
        }
      } else if (
        previousRevision &&
        probe.revision &&
        probe.revision !== previousRevision
      ) {
        updatedReady = true;
        break;
      } else if (!previousRevision) {
        updatedReady = true;
        break;
      }
    }

    if (!updatedReady) {
      const finalStatus = lastProbe.online
        ? "online"
        : (lastProbe.failureStatus ?? "unknown");
      await setServerStatus({
        serverId: server.id,
        status: finalStatus,
        source: "action",
      });
      // The revision poll did not settle it. The relay's own record can: it tells a
      // slow compose (in progress) from a real failure (helper exit code
      // and logs). Only reached when no verified revision was seen.
      const windowRecord = await readRelaySelfUpdateOutcome({
        server,
        guarded: connectGuardRequired(server, actor),
        previousRevision,
        targetRevision,
        mode: "window",
        notBefore: startTime,
      });
      const fromRecord = await respondFromRecord(windowRecord, {
        previousRevision,
        targetRevision,
        latestRevision,
        relayRevision: lastProbe.online ? lastProbe.revision : null,
      });
      if (fromRecord) return fromRecord;
      const kind = lastProbe.online ? "revision_unchanged" : "health_timeout";
      await audit("server.relay-self-update.failed", c, server, kind);
      const relayRevision = lastProbe.online ? lastProbe.revision : null;
      const effectiveLatest = targetRevision ?? latestRevision;
      return c.json(
        {
          error: "self_update_failed",
          kind,
          message: lastProbe.online
            ? "Relay answered its health endpoint after self-update, but its revision did not reach the target image revision within the poll window. Use 'Update via SSH (fallback)' if it stays outdated."
            : "Relay did not come back healthy within the poll window after self-update. Use 'Update via SSH (fallback)' to recover.",
          previousRevision,
          relayRevision,
          latestRevision: effectiveLatest,
          relayOutdated: computeRelayOutdated(relayRevision, effectiveLatest),
        },
        502,
      );
    }

    const finalRevision = lastProbe.revision;
    const effectiveLatest = targetRevision ?? latestRevision;
    const relayOutdated = computeRelayOutdated(finalRevision, effectiveLatest);

    await setServerStatus({
      serverId: server.id,
      status: "online",
      source: "action",
    });

    const durationSec = Math.round((Date.now() - startTime) / 1000);
    await audit(
      "server.relay-self-update.success",
      c,
      server,
      `took ${durationSec}s rev=${finalRevision?.slice(0, 7) ?? "unknown"}`,
    );

    return c.json({
      status: "online",
      previousRevision,
      relayRevision: finalRevision,
      latestRevision: effectiveLatest,
      relayOutdated,
    });
  } finally {
    activeInstalls.delete(selfUpdateKey);
  }
});
