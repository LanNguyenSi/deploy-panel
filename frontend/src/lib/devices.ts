import { getServerMetrics, type Server } from "./api";

/** A server whose relay only reports metrics: the panel measures it and never deploys to it. */
export function isDevice(server: Pick<Server, "relayRole">): boolean {
  return server.relayRole === "metrics";
}

const SYSTEMS: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

export function systemName(platform: string | null | undefined): string {
  return SYSTEMS[platform ?? ""] ?? "Unknown system";
}

/** The last test got no usable answer; a refused token is a setup problem and not this. */
export function isUnreachable(status: string): boolean {
  return status === "offline" || status === "unknown";
}

/**
 * The time of the newest stored reading, null when 30 days hold none. The
 * server's `lastSeenAt` cannot say this: a failed connection test sets it too.
 * The short range comes first for its finer steps.
 */
export async function lastReadingAt(serverId: string): Promise<string | null> {
  for (const range of ["24h", "30d"] as const) {
    const { buckets } = await getServerMetrics(serverId, range);
    const newest = buckets.findLast(
      (b) => b.cpuPercent !== null || b.memoryPercent !== null || b.diskPercent !== null,
    );
    if (newest) return newest.start;
  }
  return null;
}

/** What the panel knows about the last contact: `undefined` when the history could not be read. */
export function contactText(
  server: Pick<Server, "status" | "lastSeenAt">,
  reading: string | null | undefined,
): string {
  const word = isUnreachable(server.status) ? "Last seen" : "Last contact";
  // A successful test is a contact too, and may be newer than the history.
  const tested = server.status === "online" ? server.lastSeenAt : null;
  const times = [reading, tested].filter((t): t is string => Boolean(t)).map((t) => Date.parse(t));
  if (times.length === 0) {
    return reading === undefined ? `${word}: not known` : `${word}: no reading in the last 30 days`;
  }
  const at = new Date(Math.max(...times));
  const day = at.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const clock = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `${word} ${day}, ${clock}`;
}
