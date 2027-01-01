/**
 * The role of a server's relay, as stored in `Server.relayRole`: `full` deploys
 * apps, `metrics` only reports health and system values (a device). Null means
 * not known yet and is treated as `full`.
 *
 * A device is never deployed to, changed or reached over SSH. lib/relay-fetch.ts
 * refuses every relay path of a device but the ones below, and each route that
 * opens SSH, streams a deploy or updates a relay asks `isMetricsOnly` itself.
 */
import { prisma } from "./prisma.js";

export type RelayRole = "full" | "metrics";

/** The body of the 409 that refuses a device. */
export const METRICS_ONLY = {
  error: "metrics_only",
  message:
    "this server's relay only reports metrics: the panel does not deploy to it, change it or open SSH to it",
} as const;

/** The note a background job or a deploy row carries for a refused device. */
export const METRICS_ONLY_NOTE = "metrics_only: the server's relay only reports metrics";

export function isMetricsOnly(server: { relayRole?: string | null } | null | undefined): boolean {
  return server?.relayRole === "metrics";
}

/** The relay paths a device is asked for: health and system values. Compared as a whole. */
export const METRICS_RELAY_PATHS: ReadonlySet<string> = new Set(["/health", "/api/health", "/api/system"]);

/** The values of Node's `process.platform`. */
const NODE_PLATFORMS: ReadonlySet<unknown> = new Set([
  "aix",
  "android",
  "cygwin",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "netbsd",
  "openbsd",
  "sunos",
  "win32",
]);

export interface RoleMismatch {
  stored: string | null;
  reported: RelayRole;
}

/**
 * Takes over what the authenticated `GET /api/health` of the relay at
 * `relayUrl` says about itself. Nothing is written once the server points at
 * another relay. The stored role changes only from null to the reported one, and
 * to `metrics` only for a server without apps; it never leaves `metrics` here.
 * A server that becomes a device stops raising the unreachable alert. The
 * platform is stored only when the reported role is the stored one. Returns the
 * two roles when they still differ, and null for an answer without a known role,
 * which changes nothing.
 */
export async function applyReportedRole(
  serverId: string,
  relayUrl: string | null,
  health: unknown,
): Promise<RoleMismatch | null> {
  const { role, platform } = (health ?? {}) as { role?: unknown; platform?: unknown };
  if (role !== "full" && role !== "metrics") return null;

  // The conditions are part of the writes, so a role or an app that changed meanwhile decides.
  if (role === "metrics") {
    await prisma.server.updateMany({
      where: { id: serverId, relayUrl, OR: [{ relayRole: null }, { relayRole: "full" }], apps: { none: {} } },
      data: { relayRole: role, alertUnreachable: false },
    });
  } else {
    await prisma.server.updateMany({ where: { id: serverId, relayUrl, relayRole: null }, data: { relayRole: role } });
  }
  await prisma.server.updateMany({
    where: { id: serverId, relayUrl, relayRole: role },
    data: { platform: NODE_PLATFORMS.has(platform) ? (platform as string) : null },
  });

  const row = await prisma.server.findUnique({ where: { id: serverId }, select: { relayRole: true } });
  return row && row.relayRole !== role ? { stored: row.relayRole, reported: role } : null;
}
