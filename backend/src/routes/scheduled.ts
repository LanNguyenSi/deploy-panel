import { Hono } from "hono";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { audit, getActor, getActorUserId } from "../lib/audit.js";
import { AMBIGUOUS_SERVER_BODY, findOwnedServerByIdOrName, getActorContext } from "../lib/ownership.js";
import { badRequestBody, isJsonObject, scheduledBodySchema } from "../lib/deploy-request-schemas.js";
import { isValidAppName } from "../lib/app-name.js";
import { isMetricsOnly, METRICS_ONLY } from "../lib/relay-role.js";
import { isStorableText, unstorableMessage } from "../lib/storable.js";

export const scheduledRouter = new Hono();

// GET /api/scheduled — list scheduled deploys on servers the actor can see
scheduledRouter.get("/", async (c) => {
  const actor = getActorContext(c);
  const status = c.req.query("status") ?? "pending";
  if (!isStorableText(status)) return c.json({ error: "bad_request", message: unstorableMessage("status") }, 400);
  const where: Record<string, unknown> = status === "all" ? {} : { status };
  if (!actor.isAdmin) {
    where.server = { userId: actor.userId ?? "__no_access__" };
  }
  const entries = await prisma.scheduledDeploy.findMany({
    where,
    orderBy: { scheduledFor: "asc" },
    include: { server: { select: { name: true } } },
    take: 50,
  });
  return c.json({ scheduled: entries });
});

// POST /api/scheduled — schedule a deploy (on an owned server)
scheduledRouter.post("/", async (c) => {
  const actor = getActorContext(c);
  const body = await c.req.json().catch(() => ({}));
  if (!isJsonObject(body)) return c.json({ error: "bad_request", message: "Request body must be a JSON object" }, 400);
  const { server, app, scheduledFor, force } = body as {
    server?: string; app?: string; scheduledFor?: string; force?: boolean;
  };

  if (!server || !app || !scheduledFor) {
    return c.json({ error: "bad_request", message: "server, app, and scheduledFor are required" }, 400);
  }

  // The type check matters: `app: 123` would reach isValidAppName, whose regex
  // coerces it to "123" and passes, then Prisma, which 500s on a non-string.
  const parsed = scheduledBodySchema.safeParse(body);
  if (!parsed.success) return c.json(badRequestBody(parsed.error), 400);

  // The scheduler later puts this name into an app row path
  // (`/home/deploy/apps/${appName}`) and into streamDeploy's relay deploy
  // call, so reject anything the v1 deploy route would reject, before any
  // DB write (same message v1.ts uses for this case).
  if (!isValidAppName(app)) {
    return c.json({ error: "invalid_app_name", message: "Invalid app name: must be alphanumeric, dots, hyphens, or underscores" }, 400);
  }

  const scheduledDate = new Date(scheduledFor);
  if (isNaN(scheduledDate.getTime()) || scheduledDate <= new Date()) {
    return c.json({ error: "bad_request", message: "scheduledFor must be a future date" }, 400);
  }

  // Resolve + ownership-gate server.
  const resolved = await findOwnedServerByIdOrName(actor, server);
  if (resolved.kind === "ambiguous") return c.json(AMBIGUOUS_SERVER_BODY, 409);
  if (resolved.kind !== "found") {
    return c.json({ error: "not_found", message: `Server "${server}" not found` }, 404);
  }
  const srv = resolved.server;
  if (isMetricsOnly(srv)) return c.json(METRICS_ONLY, 409);

  const entry = await prisma.scheduledDeploy.create({
    data: {
      serverId: srv.id,
      appName: app,
      scheduledFor: scheduledDate,
      force: force ?? false,
    },
  });

  audit("schedule.create", `${app} on ${srv.name}`, `at ${scheduledDate.toISOString()}`, getActor(c), getActorUserId(c));

  return c.json({ scheduled: entry }, 201);
});

// DELETE /api/scheduled/:id — cancel a scheduled deploy (on an owned server)
scheduledRouter.delete("/:id", async (c) => {
  const actor = getActorContext(c);
  const id = c.req.param("id");
  if (!isStorableText(id)) {
    return c.json({ error: "not_found", message: "Scheduled deploy not found or already triggered" }, 404);
  }
  // Load with server to enforce ownership before mutating.
  const existing = await prisma.scheduledDeploy.findUnique({
    where: { id },
    include: { server: { select: { userId: true } } },
  });
  if (!existing || existing.status !== "pending") {
    return c.json({ error: "not_found", message: "Scheduled deploy not found or already triggered" }, 404);
  }
  if (!actor.isAdmin && existing.server.userId !== actor.userId) {
    return c.json({ error: "not_found", message: "Scheduled deploy not found or already triggered" }, 404);
  }

  try {
    const entry = await prisma.scheduledDeploy.update({
      where: { id, status: "pending" },
      data: { status: "cancelled" },
    });
    audit("schedule.cancel", `${entry.appName}`, undefined, getActor(c), getActorUserId(c));
    return c.json({ cancelled: true });
  } catch (err) {
    // P2025 = Prisma's "record to update does not exist" — a genuine
    // not-found (e.g. the row was cancelled/triggered between the guard
    // above and this update). Any other rejection (dropped connection,
    // constraint violation, etc.) is a real DB/infra failure and must not
    // be masked as a 404; rethrow so app.onError reports it as a 500.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      return c.json({ error: "not_found", message: "Scheduled deploy not found or already triggered" }, 404);
    }
    throw err;
  }
});
