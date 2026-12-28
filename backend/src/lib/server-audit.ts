/**
 * What the audit log says about a server's host and relay URL. A value is
 * named only when its host part is unambiguous as written; otherwise the
 * entry holds a fixed text and no part of the value.
 */
import type { Context } from "hono";
import { audit as writeAuditLog, getActor, getActorUserId } from "./audit.js";

const HIDDEN = "address hidden: @ outside the user part";

/** `scheme://`, an authority, then nothing or a path, query or fragment without "@". */
const ONE_HOST_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]*(?:[/?#\\][^@]*)?$/i;

/**
 * A host or relay URL split into its userinfo and the form the audit log may
 * show. `userinfo` is "" without one, and null when the value is hidden.
 */
function splitUserinfo(value: string): { userinfo: string | null; shown: string } {
  if (!value.includes("@")) return { userinfo: "", shown: value };
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // Not a URL: cut below.
  }
  if (url?.host) {
    // The parser finds a host even in `http:pa/ss@host`, where it is part of
    // a password, so the written form has to be unambiguous too.
    if (!ONE_HOST_URL.test(value)) return { userinfo: null, shown: HIDDEN };
    const userinfo = url.password ? `${url.username}:${url.password}` : url.username;
    url.username = "";
    url.password = "";
    return { userinfo, shown: url.toString() };
  }
  // An SSH host such as `user:pw@host`.
  const at = value.lastIndexOf("@");
  return { userinfo: value.slice(0, at), shown: value.slice(at + 1) };
}

/**
 * The old and new host or relay URL of a server edit. Says that the userinfo
 * changed only when both sides could be split.
 */
export function addressChange(previous: string | null, next: string): string {
  const from = previous ? splitUserinfo(previous) : { userinfo: "", shown: "(none)" };
  const to = splitUserinfo(next);
  const userinfoChanged = from.userinfo !== null && to.userinfo !== null && from.userinfo !== to.userinfo;
  return `${from.shown} -> ${to.shown}${userinfoChanged ? " (userinfo changed)" : ""}`;
}

/**
 * Writes the audit entry of a server route. The target is built here: the host
 * as above, after the name when the server has one. Named `audit` with the
 * action first: the frontend's action contract test reads the action literals
 * of the calls with that name.
 */
export function audit(
  action: string,
  c: Context,
  server: { host: string; name?: string },
  detail?: string,
): Promise<void> {
  const { shown } = splitUserinfo(server.host);
  const target = server.name === undefined ? shown : `${server.name} (${shown})`;
  return writeAuditLog(action, target, detail, getActor(c), getActorUserId(c));
}
