/**
 * The names of the two session cookies, derived from whether they are Secure
 * (production), and the one reader that finds them in a Cookie header.
 * Everything that sets, reads or clears a session cookie takes its name from
 * here.
 *
 * Secure cookies carry the `__Host-` prefix: a browser stores such a name only
 * with Secure, Path=/ and no Domain, and only from a secure origin, so a
 * sibling subdomain cannot set or overwrite the cookie. Over plain http by
 * host name or IP address a browser refuses such a cookie, so outside
 * production the plain names stay (browsers differ on http://localhost, some
 * treat it as a secure origin). Exactly one name per cookie is valid: there is
 * no fallback to the other one.
 */
export function sessionCookieNames(secure: boolean): { panel: string; user: string } {
  const prefix = secure ? "__Host-" : "";
  return { panel: `${prefix}panel_session`, user: `${prefix}user_session` };
}

/**
 * The name of the cookie that holds the OAuth `state` between
 * GET /api/auth/github/start and the callback. Same rule as the session
 * cookies: Secure (production) names carry `__Host-`, so a sibling subdomain
 * cannot plant a state of its own, and the other name is not accepted.
 */
export function oauthStateCookieName(secure: boolean): string {
  return `${secure ? "__Host-" : ""}dp_oauth_state`;
}

/**
 * `part` without the spaces and tabs at its two ends. An index scan: a pattern
 * anchored at the end of a string would not be linear.
 */
function stripSpacesAndTabs(part: string): string {
  let from = 0;
  let to = part.length;
  while (from < to && (part[from] === " " || part[from] === "\t")) from++;
  while (to > from && (part[to - 1] === " " || part[to - 1] === "\t")) to--;
  return part.slice(from, to);
}

/**
 * The values of the cookies called `name` in a Cookie header, in header order.
 * The name must match exactly, letter case included. Only spaces and tabs are
 * removed around a `name=value` pair: any other character, white space or not,
 * is part of the name or the value, as it is for the browser that enforces the
 * prefix rules. A value is everything after the first `=`, not decoded. It
 * works in time linear in the length of the header.
 */
export function cookieValues(cookieHeader: string | undefined | null, name: string): string[] {
  if (!cookieHeader) return [];
  const start = `${name}=`;
  return cookieHeader
    .split(";")
    .map(stripSpacesAndTabs)
    .filter((pair) => pair.startsWith(start))
    .map((pair) => pair.slice(start.length));
}
