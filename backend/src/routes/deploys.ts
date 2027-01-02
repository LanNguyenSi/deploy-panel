import { Hono } from "hono";
import { prisma } from "../lib/prisma.js";
import { getActorContext } from "../lib/ownership.js";
import { BUSY_REFUSAL_LOG_MARK, classifyDeployLogOutcome, isPreflightBlockedDeployLog } from "../lib/deploy-log.js";
import { parsePagination } from "../lib/pagination.js";
import { isStorableText, unstorableMessage } from "../lib/storable.js";

export const deploysRouter = new Hono();

// GET /api/deploys — all deploys with filters, scoped to servers the actor owns
deploysRouter.get("/", async (c) => {
  const actor = getActorContext(c);
  const serverId = c.req.query("serverId");
  const appId = c.req.query("appId");
  const status = c.req.query("status");
  const pagination = parsePagination(
    { limit: c.req.query("limit"), offset: c.req.query("offset") },
    { defaultLimit: 50, maxLimit: 200 },
  );
  if ("error" in pagination) {
    return c.json({ error: "bad_request", message: pagination.error }, 400);
  }
  const { limit, offset } = pagination;
  const excludeBusy = c.req.query("excludeBusy") || "false";
  if (excludeBusy !== "true" && excludeBusy !== "false") {
    return c.json({ error: "bad_request", message: "excludeBusy must be true or false" }, 400);
  }
  for (const [field, value] of Object.entries({ serverId, appId, status })) {
    if (value !== undefined && !isStorableText(value)) {
      return c.json({ error: "bad_request", message: unstorableMessage(field) }, 400);
    }
  }

  const where: any = {};
  if (serverId) where.serverId = serverId;
  if (appId) where.appId = appId;
  if (status) where.status = status;
  // The attempts the relay refused as busy never ran. A refused row of the
  // scheduler has no such step and stays in. `not: null`: SQL would otherwise
  // leave out a refused row without a log, as neither a match nor a miss.
  if (excludeBusy === "true") where.NOT = { kind: "refused", log: { not: null, contains: BUSY_REFUSAL_LOG_MARK } };
  // Inherit ownership through the parent server. Non-admin actors only see
  // deploys on servers they own; admins see everything.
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
        server: { select: { name: true, host: true } },
      },
    }),
    prisma.deploy.count({ where }),
  ]);

  // The list never carries the raw log (it can be large); it carries only the
  // derived `blocked` flag (blocked at preflight; a relay 409 conflict is
  // not) so the UI can tell a preflight-blocked deploy from a real failure. The log column is already read by findMany, so the flag costs
  // one JSON.parse per row (at most 200) and no extra query.
  return c.json({
    deploys: deploys.map(({ log, ...rest }) => ({
      ...rest,
      blocked: isPreflightBlockedDeployLog(log),
      outcome: classifyDeployLogOutcome(rest.status, log),
    })),
    total,
  });
});

// GET /api/deploys/:id — single deploy detail with steps and commit info
deploysRouter.get("/:id", async (c) => {
  const actor = getActorContext(c);
  const id = c.req.param("id");
  if (!isStorableText(id)) return c.json({ error: "not_found" }, 404);

  const deploy = await prisma.deploy.findUnique({
    where: { id },
    include: {
      app: { select: { name: true, repoUrl: true, branch: true } },
      server: { select: { name: true, host: true, userId: true } },
    },
  });

  if (!deploy) return c.json({ error: "not_found" }, 404);
  // Ownership gate via parent server.
  if (!actor.isAdmin && deploy.server.userId !== actor.userId) {
    return c.json({ error: "not_found" }, 404);
  }

  // Parse steps from log
  let steps: unknown[] = [];
  if (deploy.log) {
    try { steps = JSON.parse(deploy.log); } catch {}
  }

  // Build GitHub compare URL if we have both commits and a repo URL
  let compareUrl: string | null = null;
  if (deploy.commitBefore && deploy.commitAfter && deploy.commitBefore !== deploy.commitAfter) {
    const repoUrl = deploy.app.repoUrl;
    if (repoUrl?.includes("github.com")) {
      const match = repoUrl.match(/github\.com[/:]([^/]+\/[^/.]+)/);
      if (match) {
        compareUrl = `https://github.com/${match[1]}/compare/${deploy.commitBefore.slice(0, 12)}...${deploy.commitAfter.slice(0, 12)}`;
      }
    }
  }

  return c.json({
    deploy: {
      ...deploy,
      steps,
      historyWarning: deploy.historyWarning ?? undefined,
      outcome: classifyDeployLogOutcome(deploy.status, deploy.log),
      compareUrl,
      log: undefined, // Don't send raw log, send parsed steps instead
    },
  });
});
