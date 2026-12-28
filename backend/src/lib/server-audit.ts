/**
 * What the audit log says about a server's host and relay URL. A value is
 * named only when its host part is unambiguous as written; otherwise the
 * entry holds a fixed text and no part of the value.
 */
import type { Context } from "hono";
import { audit as writeAuditLog, getActor, getActorUserId } from "./audit.js";

const HIDDEN = "address hidden: host unclear as written";

/** `scheme://`, an authority, then nothing or a path, query or fragment without "@". */
const ONE_HOST_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]*(?:[/?#\\][^@]*)?$/i;

/**
 * A host or relay URL split into its userinfo and the form the audit log may
 * show. `userinfo` is "" without one, and null when the value is hidden. A
 * value that is no URL with a host is an SSH host (`user:pw@host`), whose host
 * follows the last "@"; as a relay URL it names no host and is hidden.
 */
function splitUserinfo(value: string, kind: "host" | "relayUrl"): { userinfo: string | null; shown: string } {
  if (!value.includes("@")) return { userinfo: "", shown: value };
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // Not a URL: decided below.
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
  if (kind === "relayUrl") return { userinfo: null, shown: HIDDEN };
  const at = value.lastIndexOf("@");
  return { userinfo: value.slice(0, at), shown: value.slice(at + 1) };
}

/**
 * The old and new host or relay URL of a server edit. Says that the userinfo
 * changed only when both sides could be split.
 */
export function addressChange(kind: "host" | "relayUrl", previous: string | null, next: string): string {
  const from = previous ? splitUserinfo(previous, kind) : { userinfo: "", shown: "(none)" };
  const to = splitUserinfo(next, kind);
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
  const { shown } = splitUserinfo(server.host, "host");
  const target = server.name === undefined ? shown : `${server.name} (${shown})`;
  return writeAuditLog(action, target, detail, getActor(c), getActorUserId(c));
}
