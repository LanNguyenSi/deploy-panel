/**
 * Body schemas of the routes that take a server identifier: POST /api/v1/deploy,
 * /rollback and /preflight, and POST /api/scheduled (plus the optional values
 * of the panel's deploy routes, `panelDeployBodySchema`). A route checks that the
 * required values are present, then parses with its schema; a value of the wrong
 * type is answered before any database lookup.
 *
 * `to_commit` of /rollback is not listed here: the route's own rule
 * (isValidRollbackTarget) demands a string.
 */
import { z } from "zod";

// Above the length of any name the panel stores (createServerSchema allows 100).
const MAX_IDENTIFIER_LENGTH = 255;

const identifier = z
  .string({ error: "server and app must be strings" })
  .max(MAX_IDENTIFIER_LENGTH, { error: "server and app must be at most 255 characters" });

export const serverAppBodySchema = z.object({
  server: identifier,
  app: identifier,
});

const force = z.boolean({ error: "force must be a boolean" }).optional();

const ref = z.string({ error: "ref must be a string" }).optional();

export const deployBodySchema = serverAppBodySchema.extend({ ref, force });

/**
 * The optional values of the panel's single and bulk deploy bodies
 * (routes/apps.ts). `ref` and `force` follow the v1 rule; `branch` is only
 * checked to be a string here, its syntax stays the relay's check.
 */
export const panelDeployBodySchema = z.object({
  ref,
  branch: z.string({ error: "branch must be a string" }).optional(),
  force,
});

export const scheduledBodySchema = serverAppBodySchema.extend({
  scheduledFor: z.string({ error: "scheduledFor must be a string" }),
  force,
});

/**
 * Whether a parsed JSON body is a plain object. A missing or invalid body
 * arrives as the `{}` fallback the routes read with, so it stays on the
 * required-value check; only a parsed value of another shape (`null`, a
 * number, a string, a boolean or an array) is refused here, before destructuring.
 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The answer for a JSON body that `isJsonObject` refuses. */
export const NOT_AN_OBJECT_BODY = { error: "bad_request", message: "Request body must be a JSON object" } as const;

/** The `bad_request` body for a failed parse, naming the first refused value. */
export function badRequestBody(error: z.ZodError) {
  return { error: "bad_request", message: error.issues[0].message } as const;
}
