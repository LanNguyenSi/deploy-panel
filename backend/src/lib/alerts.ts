/**
 * The one evaluator of the alerts: RAM, disk and reachability (CPU never
 * alerts). The metrics sampler hands it every sample it has stored.
 *
 * An open problem is one `ServerAlertState` row, so a restart of the panel
 * neither repeats a message nor forgets one. Its `phase`:
 *   starting  the start message is not accepted yet
 *   open      the start message is out
 *   ending    the problem is over, the end message is not accepted yet
 * A message ntfy does not accept is tried again with the next sample. A
 * problem that ends while "starting" sends nothing, and one that comes back
 * while "ending" is open again without a new message.
 *
 * Only a server with `alertsEnabled` that has no owner or is listed in
 * `ALERT_SERVER_IDS` alerts (the topic is the operator's, so a user's server
 * does not write to it unasked); the unreachable alert needs
 * `alertUnreachable` too. An evaluation that finds its state gone, or alerts
 * turned off, while it waited for ntfy sends nothing more.
 */
import { config } from "../config/index.js";
import { prisma } from "./prisma.js";
import { ntfyConfigured, publishNtfy } from "./ntfy.js";

const MEMORY_START_PERCENT = 90;
const MEMORY_END_PERCENT = 85;
const MEMORY_WINDOW_MS = 5 * 60_000;
const MEMORY_WINDOW_SAMPLES = 5;
const DISK_START_PERCENT = 85;
const DISK_END_PERCENT = 83;
const UNREACHABLE_SAMPLES = 3;

export interface StoredSample {
  serverId: string;
  takenAt: Date;
  reachable: boolean;
  /** A failed sample taken while an install or relay update ran. */
  duringInstall: boolean;
  memoryUsedMb: number | null;
  memoryTotalMb: number | null;
  diskPercent: number | null;
}

const KINDS = ["memory", "disk", "unreachable"] as const;
type Kind = (typeof KINDS)[number];
/** What a sample says about one kind; null neither starts nor ends a problem. */
type Verdict = "start" | "end" | null;

const MESSAGES: Record<Kind, Record<"start" | "end", { title: string; message: string }>> = {
  memory: {
    start: { title: "RAM high", message: "RAM was at or above 90 % for 5 minutes." },
    end: { title: "RAM back to normal", message: "RAM is below 85 % again." },
  },
  disk: {
    start: { title: "disk full", message: "The disk is at or above 85 %." },
    end: { title: "disk back to normal", message: "The disk is below 83 % again." },
  },
  unreachable: {
    start: { title: "unreachable", message: "The panel could not read the server's relay 3 times in a row." },
    end: { title: "reachable again", message: "The panel reads the server's relay again." },
  },
};

/** Whether the used memory is at or above `percent` of the total; null when either is missing. */
function memoryAtLeast(
  sample: Pick<StoredSample, "memoryUsedMb" | "memoryTotalMb">,
  percent: number,
): boolean | null {
  if (sample.memoryUsedMb === null || sample.memoryTotalMb === null) return null;
  return sample.memoryUsedMb * 100 >= percent * sample.memoryTotalMb;
}

async function memoryVerdict(sample: StoredSample): Promise<Verdict> {
  const aboveEnd = memoryAtLeast(sample, MEMORY_END_PERCENT);
  if (aboveEnd === null) return null;
  if (!aboveEnd) return "end";
  const window = await prisma.serverMetricSample.findMany({
    where: {
      serverId: sample.serverId,
      duringInstall: false,
      takenAt: { gte: new Date(sample.takenAt.getTime() - MEMORY_WINDOW_MS), lte: sample.takenAt },
    },
    select: { memoryUsedMb: true, memoryTotalMb: true },
  });
  const high =
    window.length >= MEMORY_WINDOW_SAMPLES &&
    window.every((s) => memoryAtLeast(s, MEMORY_START_PERCENT) === true);
  return high ? "start" : null;
}

function diskVerdict({ diskPercent }: StoredSample): Verdict {
  if (diskPercent === null) return null;
  if (diskPercent >= DISK_START_PERCENT) return "start";
  return diskPercent < DISK_END_PERCENT ? "end" : null;
}

async function unreachableVerdict(sample: StoredSample): Promise<Verdict> {
  if (sample.reachable) return "end";
  if (sample.duringInstall) return null;
  const last = await prisma.serverMetricSample.findMany({
    where: { serverId: sample.serverId, duringInstall: false, takenAt: { lte: sample.takenAt } },
    orderBy: { takenAt: "desc" },
    take: UNREACHABLE_SAMPLES,
    select: { reachable: true },
  });
  return last.length === UNREACHABLE_SAMPLES && last.every((s) => !s.reachable) ? "start" : null;
}

/** Whether a new problem of this kind may still be opened, read now. */
async function stillAlerts(serverId: string, kind: Kind): Promise<boolean> {
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    select: { alertsEnabled: true, alertUnreachable: true },
  });
  return Boolean(server?.alertsEnabled && (kind !== "unreachable" || server.alertUnreachable));
}

/**
 * Moves one kind of one server on by one sample and sends the message that is
 * due. False when the evaluation is to send nothing more: its state is gone, or
 * alerts were turned off, since it started.
 */
async function advance(
  serverId: string,
  serverName: string,
  kind: Kind,
  stored: string | undefined,
  verdict: Verdict,
): Promise<boolean> {
  // `updateMany` and `deleteMany` count 0 when the row is gone meanwhile
  // (alerts turned off, server deleted), so such a row is not brought back.
  const where = { serverId, kind };
  let phase = stored;
  if (phase === undefined) {
    if (verdict !== "start") return true;
    if (!(await stillAlerts(serverId, kind))) return false;
    await prisma.serverAlertState.create({ data: { ...where, phase: "starting" } });
    phase = "starting";
  } else if (phase === "starting" && verdict === "end") {
    await prisma.serverAlertState.deleteMany({ where });
    return true;
  } else {
    if (phase === "open" && verdict !== "end") return true;
    const reopened = phase === "ending" && verdict === "start";
    const next = phase === "open" ? "ending" : reopened ? "open" : phase;
    const { count } = await prisma.serverAlertState.updateMany({ where, data: { phase: next } });
    if (count === 0) return false;
    if (reopened) return true;
    phase = next;
  }

  const { title, message } = MESSAGES[kind][phase === "starting" ? "start" : "end"];
  // The name is a panel user's text: it stays on the title's one line.
  const name = serverName.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
  if (!(await publishNtfy(`${name}: ${title}`, message))) return true;
  const { count } =
    phase === "starting"
      ? await prisma.serverAlertState.updateMany({ where, data: { phase: "open" } })
      : await prisma.serverAlertState.deleteMany({ where });
  return count > 0;
}

async function evaluate(sample: StoredSample): Promise<void> {
  if (!ntfyConfigured()) return;
  const { serverId } = sample;
  const server = await prisma.server.findUnique({
    where: { id: serverId },
    select: { name: true, userId: true, alertsEnabled: true, alertUnreachable: true },
  });
  if (!server || (server.userId && !config.ALERT_SERVER_IDS.includes(serverId))) return;
  if (!server.alertsEnabled) {
    await prisma.serverAlertState.deleteMany({ where: { serverId } });
    return;
  }

  const states = await prisma.serverAlertState.findMany({ where: { serverId } });
  const verdicts: Record<Kind, Verdict> = {
    memory: await memoryVerdict(sample),
    disk: diskVerdict(sample),
    unreachable: await unreachableVerdict(sample),
  };
  for (const kind of KINDS) {
    const stored = states.find((s) => s.kind === kind)?.phase;
    // Turned off for this kind alone: its open problem is forgotten without a message.
    if (kind === "unreachable" && !server.alertUnreachable) {
      if (stored !== undefined) await prisma.serverAlertState.deleteMany({ where: { serverId, kind } });
      continue;
    }
    if (!(await advance(serverId, server.name, kind, stored, verdicts[kind]))) return;
  }
}

/**
 * The function the sampler calls with a stored sample. It returns at once, so a
 * slow ntfy never holds up sampling. Evaluations of one server run one after
 * another, so the same message is not sent twice.
 */
export function createAlertEvaluator(): (sample: StoredSample) => void {
  const queues = new Map<string, Promise<void>>();
  return (sample) => {
    const previous = queues.get(sample.serverId) ?? Promise.resolve();
    const run = previous
      .then(() => evaluate(sample))
      .catch((err) => console.error(`[alerts] evaluating server ${sample.serverId} failed:`, err));
    queues.set(sample.serverId, run);
  };
}
