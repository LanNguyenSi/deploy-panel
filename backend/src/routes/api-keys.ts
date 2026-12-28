import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { hashApiKey } from "../middleware/auth.js";
import { audit, getActor, getActorUserId } from "../lib/audit.js";
import { isStorableText, unstorableMessage } from "../lib/storable.js";
import { isJsonObject, NOT_AN_OBJECT_BODY } from "../lib/deploy-request-schemas.js";

export const apiKeysRouter = new Hono();

// GET /api/api-keys — list all keys (no secret shown), each with the GitHub
// login of its user (`owner`, null for a key that belongs to no user).
apiKeysRouter.get("/", async (c) => {
  const keys = await prisma.apiKey.findMany({
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      keyPrefix: true,
      lastUsedAt: true,
      createdAt: true,
      user: { select: { githubLogin: true } },
    },
  });
  return c.json({ keys: keys.map(({ user, ...key }) => ({ ...key, owner: user?.githubLogin ?? null })) });
});

// POST /api/api-keys — create a new key
apiKeysRouter.post("/", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!isJsonObject(body)) return c.json(NOT_AN_OBJECT_BODY, 400);
  const { name } = body;

  if (typeof name !== "string" || name.trim().length === 0) {
    return c.json({ error: "bad_request", message: "name is required" }, 400);
  }
  if (!isStorableText(name)) return c.json({ error: "bad_request", message: unstorableMessage("name") }, 400);

  // Generate key: dp_ prefix + 40 random hex chars
  const secret = randomBytes(20).toString("hex");
  const key = `dp_${secret}`;
  const keyHash = hashApiKey(key);
  const keyPrefix = key.slice(0, 10);

  const apiKey = await prisma.apiKey.create({
    data: { name: name.trim(), keyHash, keyPrefix },
  });

  audit("api_key.create", apiKey.name, `prefix: ${keyPrefix}`, getActor(c), getActorUserId(c));

  // Return the full key ONCE — it's never shown again
  return c.json({
    key: {
      id: apiKey.id,
      name: apiKey.name,
      secret: key,
      prefix: keyPrefix,
      createdAt: apiKey.createdAt,
    },
    warning: "Save this key now — it will not be shown again.",
  }, 201);
});

// DELETE /api/api-keys/:id — revoke a key
apiKeysRouter.delete("/:id", async (c) => {
  const id = c.req.param("id");
  if (!isStorableText(id)) return c.json({ error: "not_found", message: "API key not found" }, 404);

  try {
    const key = await prisma.apiKey.delete({ where: { id } });
    audit("api_key.revoke", key.name, `prefix: ${key.keyPrefix}`, getActor(c), getActorUserId(c));
    return c.json({ deleted: true });
  } catch (err) {
    // P2025 = Prisma's "record to delete does not exist" — a genuine
    // not-found. Any other rejection (dropped connection, constraint
    // violation, etc.) is a real DB/infra failure and must not be masked
    // as a 404; rethrow so app.onError reports it as a 500.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      return c.json({ error: "not_found", message: "API key not found" }, 404);
    }
    throw err;
  }
});
