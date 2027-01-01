import { prisma } from "./prisma.js";
import { connectGuardRequired } from "./connect-guard.js";
import { MetricsOnlyError, relayFetch } from "./relay-fetch.js";
import { METRICS_ONLY } from "./relay-role.js";
import { openRelayToken } from "./relay-token.js";
import {
  RELAY_ERROR_BODY_MAX_BYTES,
  RELAY_RESPONSE_MAX_BYTES,
  readRelayJson,
  readRelayText,
} from "./relay-body.js";

export interface RelayRequestOptions {
  serverId: string;
  path: string;
  method?: string;
  body?: unknown;
  /** Extra request headers (e.g. X-Deploy-Id); the content type and bearer token cannot be overridden. */
  headers?: Record<string, string>;
  /** Request timeout in ms; defaults to 5 minutes (deploys can take a while). */
  timeoutMs?: number;
  /** The request actor, when there is one; an admin is never connect-guarded. See `connectGuardRequired`. */
  actor?: { isAdmin: boolean };
  /**
   * Cap on the decoded answer body; defaults to `RELAY_RESPONSE_MAX_BYTES`.
   * Over it the read is aborted and the call fails with a `RelayError` (502).
   * Only the logs routes raise it (`RELAY_LOGS_MAX_BYTES`).
   */
  maxResponseBytes?: number;
}

export async function relayRequest<T>(options: RelayRequestOptions): Promise<T> {
  const { serverId, path, method = "GET", body, headers: extraHeaders, timeoutMs = 300_000, actor, maxResponseBytes = RELAY_RESPONSE_MAX_BYTES } = options;

  const server = await prisma.server.findUnique({ where: { id: serverId } });
  if (!server) throw RelayError.local("Server not found", 404);
  if (!server.relayUrl) throw RelayError.local("No relay URL configured for this server", 400);

  const callerHeaders = Object.fromEntries(
    Object.entries(extraHeaders ?? {}).filter(([key]) => !["content-type", "authorization"].includes(key.toLowerCase())),
  );
  const headers: Record<string, string> = { ...callerHeaders, "Content-Type": "application/json" };
  if (server.relayToken) {
    // The stored value is sealed (lib/relay-token.ts); a stored token that
    // does not open throws here, BEFORE the fetch: the request is never
    // issued, so a value that fails to decrypt can never go out as a bearer.
    headers["Authorization"] = `Bearer ${openRelayToken(server.relayToken)}`;
  }

  const response = await relayFetch(server, path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  }, { guarded: connectGuardRequired(server, actor) }).catch((err: unknown) => {
    // In the shape the routes answer a relay error: 409 `metrics_only`.
    if (err instanceof MetricsOnlyError) throw RelayError.local(METRICS_ONLY.error, 409);
    throw err;
  });

  if (!response.ok) {
    // The body is bounded like any answer (cut at the cap, never an error of
    // its own) and kept whole as `RelayError.body`: callers parse it (the
    // rollback phase sits after the relay's stderr text). Only the message,
    // which is displayed and stored as a log, is cut shorter.
    const text = await readRelayText(response, { maxBytes: RELAY_RESPONSE_MAX_BYTES, truncate: true }).catch(() => "");
    const shown = text.slice(0, RELAY_ERROR_BODY_MAX_BYTES);
    throw new RelayError(`Relay error (${response.status}): ${shown}`, response.status, text);
  }

  return readRelayJson<T>(response, { maxBytes: maxResponseBytes });
}

export class RelayError extends Error {
  status: number;
  /** Raw response body text, when the error came from a relay HTTP response. */
  body?: string;
  /**
   * True when the panel raised this itself before any relay request (server
   * row missing, no relay URL configured). `status` is then the panel's own
   * HTTP code, not an answer from a relay.
   */
  local = false;
  constructor(message: string, status: number, body?: string) {
    super(message);
    this.name = "RelayError";
    this.status = status;
    this.body = body;
  }

  static local(message: string, status: number): RelayError {
    const err = new RelayError(message, status);
    err.local = true;
    return err;
  }
}

/** Cap of the message derived from the relay's env-unreadable answer. */
const ENV_UNREADABLE_MESSAGE_MAX_CHARS = 300;

/**
 * Recognises the relay's "I cannot read this app's .env file" answer: an
 * HTTP 409 actually returned by a relay for the app-env read (agent-relay
 * sends it when the `.env` is a symlink or otherwise not a regular file;
 * only the GET answers 409, the env PUT has no 409 answer). Errors the
 * panel raised itself (`local`) are never that answer, even if they happen
 * to carry a 409 code.
 *
 * Returns a bounded message (line breaks in the relay text are kept)
 * naming the unreadable env file and carrying the relay's own text (from the response body when present, which
 * is preferred, else the raw body, else the error message), or null for
 * anything else. Callers treat a non-null answer as "cannot provision or
 * check the env, block the deploy / fail the check", never as a lost
 * connection or as missing keys.
 */
export function envUnreadableRelayMessage(err: unknown): string | null {
  if (!(err instanceof RelayError) || err.status !== 409 || err.local) return null;
  const detail = relayMessageText(err.body) ?? relayMessageText(err.message) ?? "no message from the relay";
  return `Env file unreadable on the relay: ${detail.slice(0, ENV_UNREADABLE_MESSAGE_MAX_CHARS)}`;
}

/**
 * Message text of a relay error response: a JSON body's `message` field,
 * else its `error` field, else the raw text. Same parse-the-body-first order
 * as rollback-app-status.ts; returns null for blank input.
 */
function relayMessageText(raw: string | undefined): string | null {
  const text = raw?.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    for (const field of [parsed?.message, parsed?.error]) {
      if (typeof field === "string" && field.trim()) return field.trim();
    }
  } catch {
    // Not JSON: the raw text itself is the message.
  }
  return text;
}
