/**
 * The names of the two session cookies, derived from whether they are Secure
 * (production). Everything that sets, reads or clears a session cookie takes
 * its name from here.
 *
 * Secure cookies carry the `__Host-` prefix: a browser accepts such a name
 * only from an https response with Secure, Path=/ and no Domain, so a sibling
 * subdomain cannot set or overwrite the cookie. Over plain http a browser
 * refuses the prefix, so the plain names stay. Exactly one name per cookie is
 * valid: there is no fallback to the other one.
 */
export function sessionCookieNames(secure: boolean): { panel: string; user: string } {
  const prefix = secure ? "__Host-" : "";
  return { panel: `${prefix}panel_session`, user: `${prefix}user_session` };
}
