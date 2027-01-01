/**
 * The one way the panel fetches a server's `relayUrl`, apart from the deploy
 * stream (lib/stream-deploy.ts), whose routes refuse a device themselves.
 *
 * A server stored as `metrics` is asked for health and system values only
 * (lib/relay-role.ts); every other path is refused before any request. The
 * caller hands over the row's role with the URL, so a new call falls under this
 * rule without doing anything.
 *
 * Redirects are never followed. The non-admin target guard checks the host
 * of the stored `relayUrl`; a relay that answers `302 Location:
 * http://169.254.169.254/...` would otherwise make the panel fetch an address
 * the guard never saw and hand its body back to the caller. A relay has no
 * reason to redirect (post-deploy-gate.ts uses `redirect: "manual"` for the
 * same reason), so any 3xx is turned into a generic 502 with a fixed body:
 * every caller already treats a non-2xx answer as a relay error, and nothing
 * the redirecting host sent is passed on.
 */
import { guardedFetch } from "./guarded-fetch.js";
import { isMetricsOnly, METRICS_RELAY_PATHS } from "./relay-role.js";

export const RELAY_REDIRECT_MESSAGE =
  "the relay answered with a redirect, which the panel does not follow";

export interface RelayFetchOptions {
  /**
   * Resolve the host inside the connection and refuse private, loopback or
   * reserved addresses (a lookup error is a refusal too). Set it from
   * `connectGuardRequired(serverRow)`; see lib/connect-guard.ts.
   */
  guarded?: boolean;
}

/** Thrown for a path a device is not asked for; no request was made. */
export class MetricsOnlyError extends Error {
  constructor(path: string) {
    super(`metrics_only: the panel does not ask a metrics relay for ${path}`);
    this.name = "MetricsOnlyError";
  }
}

export async function relayFetch(
  server: { relayUrl: string | null; relayRole: string | null },
  path: string,
  init: RequestInit = {},
  options: RelayFetchOptions = {},
): Promise<Response> {
  if (isMetricsOnly(server) && !METRICS_RELAY_PATHS.has(path)) throw new MetricsOnlyError(path);
  const url = `${server.relayUrl}${path}`;
  const res = options.guarded
    ? await guardedFetch(url, init)
    : await fetch(url, { ...init, redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    return new Response(RELAY_REDIRECT_MESSAGE, {
      status: 502,
      headers: { "content-type": "text/plain" },
    });
  }
  return res;
}
