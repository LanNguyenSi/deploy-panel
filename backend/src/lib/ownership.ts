/**
 * Resource ownership helpers.
 *
 * Ownership is modeled at the Server level only — App, Deploy, EnvVarChange,
 * and ScheduledDeploy all hang off a Server via `serverId`, so their access
 * is gated transitively. This avoids adding a userId column to every child
 * table and keeps the migration story small.
 *
 * Access rules:
 *   - Admin actors (panel token, session, legacy admin ApiKey) see every row.
 *   - Non-admin actors (GitHub session, ApiKey with userId) only see Servers
 *     whose `userId` equals theirs. Admin-shared Servers (userId = null)
 *     are NOT visible to non-admin actors, because a signed-in user gets
 *     per-user resources of their own and no access to the existing
 *     panel-managed fleet.
 */
import type { Context } from "hono";
import type { Server } from "@prisma/client";
import { prisma } from "./prisma.js";

export interface ActorContext {
  userId: string | null;
  isAdmin: boolean;
}

/**
 * Pull the ownership-relevant parts of the actor off the Hono context.
 * Routes call this after `requireAuth` has set the values.
 */
export function getActorContext(c: Context): ActorContext {
  // Hono's generic context typing makes these `any`-ish; the requireAuth
  // middleware is the single source of truth for these keys.
  const isAdmin = Boolean((c as { get: (k: string) => unknown }).get("isAdmin"));
  const rawUserId = (c as { get: (k: string) => unknown }).get("userId");
  const userId = typeof rawUserId === "string" ? rawUserId : null;
  return { userId, isAdmin };
}

/**
 * Prisma `where` clause that scopes a Server query to the actor's visible
 * fleet. Admin gets no filter (baseline where); non-admin gets userId match.
 */
export function serverOwnershipWhere(
  actor: ActorContext,
  baseWhere: Record<string, unknown> = {},
): Record<string, unknown> {
  if (actor.isAdmin) return baseWhere;
  if (!actor.userId) {
    // Non-admin actor without a userId is a misconfiguration; return a
    // where that matches nothing rather than falling back to "see all".
    return { ...baseWhere, id: "__no_access__" };
  }
  return { ...baseWhere, userId: actor.userId };
}

/**
 * Returns the Server row if the actor is allowed to see it, otherwise null.
 * Use this before any mutation that touches a server directly or any of its
 * child resources (apps, deploys, env vars, schedules).
 */
export async function findOwnedServer(actor: ActorContext, serverId: string) {
  const server = await prisma.server.findUnique({ where: { id: serverId } });
  if (!server) return null;
  if (actor.isAdmin) return server;
  if (server.userId && server.userId === actor.userId) return server;
  return null;
}

/**
 * Same as `findOwnedServer` but keyed on host (used by POST /servers which
 * upserts / detects duplicates by host).
 */
export async function findOwnedServerByHost(actor: ActorContext, host: string) {
  const server = await prisma.server.findUnique({ where: { host } });
  if (!server) return null;
  if (actor.isAdmin) return server;
  if (server.userId && server.userId === actor.userId) return server;
  return null;
}

/**
 * Outcome of resolving a server identifier. A foreign server and a missing one
 * are both `not_found`, so a caller cannot tell them apart.
 */
export type ServerResolution =
  | { kind: "found"; server: Server }
  | { kind: "not_found" }
  | { kind: "ambiguous" };

/** Body of the 409 that answers an `ambiguous` resolution. */
export const AMBIGUOUS_SERVER_BODY = {
  error: "ambiguous_server",
  message: "More than one server has this name. Use the server id instead.",
} as const;

/** Whether the string holds a high surrogate without its low half, or a low half alone. */
function hasLoneSurrogate(identifier: string): boolean {
  for (let i = 0; i < identifier.length; i++) {
    const code = identifier.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = identifier.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve a server id or name from request input to at most one Server the
 * actor may use. The ownership filter is part of both queries. An id match
 * wins over a name match; a name shared by several visible servers is
 * `ambiguous`, for admin and non-admin actors alike. The id is looked up on
 * its own, so that a row limit on the name lookup cannot cut it off.
 *
 * Every route that accepts an id or a name resolves it here: GET /apps,
 * /deploys and /logs and POST /deploy, /rollback and /preflight of /api/v1,
 * and POST /api/scheduled.
 */
export async function findOwnedServerByIdOrName(
  actor: ActorContext,
  identifier: string,
): Promise<ServerResolution> {
  // A NUL character or a lone surrogate cannot be sent to the database, so
  // such a value can only ever be an unknown server: answer `not_found`
  // without querying, the same answer a missing server gets.
  if (identifier.includes("\0") || hasLoneSurrogate(identifier)) return { kind: "not_found" };

  const byId = await prisma.server.findFirst({
    where: serverOwnershipWhere(actor, { id: identifier }),
  });
  if (byId) return { kind: "found", server: byId };

  const byName = await prisma.server.findMany({
    where: serverOwnershipWhere(actor, { name: identifier }),
    take: 2,
  });
  if (byName.length > 1) return { kind: "ambiguous" };
  if (byName.length === 0) return { kind: "not_found" };
  return { kind: "found", server: byName[0] };
}
