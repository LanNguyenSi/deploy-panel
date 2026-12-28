import { Hono } from "hono";
import { prisma } from "../lib/prisma.js";
import { getActorContext } from "../lib/ownership.js";
import { parsePagination } from "../lib/pagination.js";
import { isStorableText, unstorableMessage } from "../lib/storable.js";

export const auditRouter = new Hono();

// GET /api/audit — list audit log entries
//
// Admin (panel token, session, legacy userless ApiKey) sees the full log.
// Non-admin actors (broker ApiKey, native OAuth session) see only entries
// attributed to their own userId via `actorUserId`. Pre-migration rows
// with actorUserId=null are treated as admin-shared and NOT visible to
// non-admin actors — a backfill can assign them to a user if needed.
auditRouter.get("/", async (c) => {
  const actor = getActorContext(c);
  const action = c.req.query("action");
  const pagination = parsePagination(
    { limit: c.req.query("limit"), offset: c.req.query("offset") },
    { defaultLimit: 100, maxLimit: 500 },
  );
  if ("error" in pagination) {
    return c.json({ error: "bad_request", message: pagination.error }, 400);
  }
  const { limit, offset } = pagination;
  if (action !== undefined && !isStorableText(action)) {
    return c.json({ error: "bad_request", message: unstorableMessage("action") }, 400);
  }

  const where: Record<string, unknown> = {};
  if (action) where.action = action;
  if (!actor.isAdmin) {
    where.actorUserId = actor.userId ?? "__no_access__";
  }

  const [entries, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    }),
    prisma.auditLog.count({ where }),
  ]);

  return c.json({ entries, total, limit, offset });
});
