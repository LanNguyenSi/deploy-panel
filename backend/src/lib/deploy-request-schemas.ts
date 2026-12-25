/**
 * Body schemas of the routes that take a server identifier: POST /api/v1/deploy,
 * /rollback and /preflight, and POST /api/scheduled. A route checks that the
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

export const deployBodySchema = serverAppBodySchema.extend({
  ref: z.string({ error: "ref must be a string" }).optional(),
  force,
});

export const scheduledBodySchema = serverAppBodySchema.extend({
  scheduledFor: z.string({ error: "scheduledFor must be a string" }),
  force,
});

/** The `bad_request` body for a failed parse, naming the first refused value. */
export function badRequestBody(error: z.ZodError) {
  return { error: "bad_request", message: error.issues[0].message } as const;
}
