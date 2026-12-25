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
 * The values of the cookies called `name` in a Cookie header, in header order.
 * The name must match exactly, letter case included. Only spaces and tabs are
 * removed around a `name=value` pair: any other character, white space or not,
 * is part of the name or the value, as it is for the browser that enforces the
 * prefix rules. A value is everything after the first `=`, not decoded.
 */
export function cookieValues(cookieHeader: string | undefined | null, name: string): string[] {
  if (!cookieHeader) return [];
  const start = `${name}=`;
  return cookieHeader
    .split(";")
    .map((part) => part.replace(/^[ \t]+|[ \t]+$/g, ""))
    .filter((pair) => pair.startsWith(start))
    .map((pair) => pair.slice(start.length));
}
