import { errorStatus, getServerMetrics, getServerSystem, type Server, type SystemMetrics } from "./api";

/** A server whose relay only reports metrics: the panel measures it and never deploys to it. */
export function isDevice(server: Pick<Server, "relayRole">): boolean {
  return server.relayRole === "metrics";
}

const SYSTEMS: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

export function systemName(platform: string | null | undefined): string {
  return SYSTEMS[platform ?? ""] ?? "Unknown system";
}

/** What a live reading said about the relay; null when it says nothing. */
export type Live = "answered" | "unreachable" | null;

/**
 * Asks the relay for its system values. Only the panel's `502` `unreachable`
 * says the relay was not reached. Any other failure says nothing: the relay
 * answered an error, or the request to the panel itself failed.
 */
export async function readLive(serverId: string): Promise<{ system?: SystemMetrics; live: Live }> {
  try {
    return { system: await getServerSystem(serverId), live: "answered" };
  } catch (err) {
    const notReached = errorStatus(err) === 502 && (err as Error).message === "unreachable";
    return { live: notReached ? "unreachable" : null };
  }
}

/**
 * The status a device shows. The stored one changes only with a connection test
 * or sync, so a live reading goes first. A refused token or a missing relay
 * stays until the relay answers.
 */
export function deviceStatus(stored: string, live: Live | undefined): string {
  if (live === "answered") return "online";
  if (live === "unreachable" && stored !== "auth" && stored !== "no-relay") return "offline";
  return stored;
}

/** No usable answer from the relay; a refused token is a setup problem and not this. */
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
  status: string,
  server: Pick<Server, "status" | "lastSeenAt">,
  reading: string | null | undefined,
): string {
  const word = isUnreachable(status) ? "Last seen" : "Last contact";
  // A successful test is a contact too, and may be newer than the history.
  // Only the stored status tells whether `lastSeenAt` is from a successful one.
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
