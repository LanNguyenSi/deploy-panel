import type { Context, Next } from "hono";
import { parsePanelSessionCookie } from "../lib/panel-token.js";
import { presentedUserSession } from "./auth.js";

/** Methods that change no state; every other method is checked. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** A `panel_session` or `user_session` cookie is on the request, valid or not. */
function carriesSessionCookie(c: Context): boolean {
  const cookie = c.req.header("Cookie");
  return parsePanelSessionCookie(cookie) !== null || presentedUserSession(cookie).carried;
}

/**
 * The request comes from the panel's own origin: `Origin` is exactly one of the
 * allowed origins, or the browser says the request is same-origin. Nothing is
 * derived from `Host`, `X-Forwarded-*` or the request URL: behind a TLS proxy
 * the backend does not see the public origin.
 */
function fromOwnOrigin(c: Context, allowedOrigins: readonly string[]): boolean {
  const origin = c.req.header("Origin");
  // A blank CORS_ORIGINS entry is an empty string and must match nothing.
  if (origin && allowedOrigins.includes(origin)) return true;
  return c.req.header("Sec-Fetch-Site") === "same-origin";
}

/**
 * The framing headers announce a body. The adapter gives a body stream to a
 * POST or DELETE without one too, so the stream itself says nothing.
 */
function hasBody(c: Context): boolean {
  if (c.req.header("Transfer-Encoding") !== undefined) return true;
  const length = c.req.header("Content-Length");
  return length !== undefined && length !== "0";
}

function isJson(contentType: string | undefined): boolean {
  return contentType?.split(";")[0].trim().toLowerCase() === "application/json";
}

/**
 * Guard for requests that change state, mounted once over `/api/*` in app.ts,
 * before any route:
 *
 * 1. With a session cookie, only the panel's own origin passes (403
 *    `origin_not_allowed`). A browser attaches the cookie by itself, also to a
 *    request another origin of the same site starts. A request without a
 *    session cookie (a Bearer client) is not checked.
 * 2. A body must be sent as `application/json` (415
 *    `unsupported_media_type`), whatever the credential. A request without a
 *    body needs no content type.
 */
export function requestOrigin(allowedOrigins: readonly string[]) {
  return async (c: Context, next: Next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();

    if (carriesSessionCookie(c) && !fromOwnOrigin(c, allowedOrigins)) {
      return c.json(
        { error: "origin_not_allowed", message: "Requests with a session cookie are accepted from the panel's own origin only" },
        403,
      );
    }

    if (hasBody(c) && !isJson(c.req.header("Content-Type"))) {
      return c.json(
        { error: "unsupported_media_type", message: "Request bodies must be sent as application/json" },
        415,
      );
    }

    return next();
  };
}
