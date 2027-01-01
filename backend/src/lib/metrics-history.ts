/**
 * The stored samples of one server (lib/metrics-sampler.ts) as fixed time
 * buckets, averaged by the database.
 */
import { prisma } from "./prisma.js";

const RANGES = {
  "24h": { spanSeconds: 24 * 60 * 60, bucketSeconds: 5 * 60 },
  "7d": { spanSeconds: 7 * 24 * 60 * 60, bucketSeconds: 30 * 60 },
  "30d": { spanSeconds: 30 * 24 * 60 * 60, bucketSeconds: 2 * 60 * 60 },
};

export type HistoryRange = keyof typeof RANGES;

export function isHistoryRange(value: string | undefined): value is HistoryRange {
  return value !== undefined && Object.hasOwn(RANGES, value);
}

interface BucketRow {
  bucket: bigint;
  cpuPercent: number | null;
  memoryUsedMb: number | null;
  memoryTotalMb: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
}

/**
 * Buckets start at multiples of the bucket size since the Unix epoch, from the
 * one holding `now - range` to the one holding `now` (at most 361). A value
 * with no reading in a bucket is null.
 */
export async function readMetricHistory(serverId: string, range: HistoryRange, now: Date) {
  const { spanSeconds, bucketSeconds } = RANGES[range];
  const nowSeconds = now.getTime() / 1000;
  const first = Math.floor((nowSeconds - spanSeconds) / bucketSeconds);
  const last = Math.floor(nowSeconds / bucketSeconds);
  const from = new Date(first * bucketSeconds * 1000);

  // `takenAt` is a timestamp without time zone holding UTC, whose epoch
  // PostgreSQL reads as UTC. Prisma binds a Date in raw SQL as timestamptz, so
  // `from` is turned into UTC wall time first: compared as it is, the session's
  // time zone would shift the window. The memory percentage is taken per
  // sample, so a sample that lacks used or total does not count into it.
  const rows = await prisma.$queryRaw<BucketRow[]>`
    SELECT
      floor(extract(epoch FROM "takenAt") / ${bucketSeconds})::bigint AS "bucket",
      avg("cpuPercent") AS "cpuPercent",
      avg("memoryUsedMb") AS "memoryUsedMb",
      avg("memoryTotalMb") AS "memoryTotalMb",
      avg("memoryUsedMb" * 100 / "memoryTotalMb") AS "memoryPercent",
      avg("diskPercent") AS "diskPercent"
    FROM "server_metric_samples"
    WHERE "serverId" = ${serverId} AND "takenAt" >= ${from}::timestamptz AT TIME ZONE 'UTC'
    GROUP BY 1`;
  const byBucket = new Map(rows.map((row) => [Number(row.bucket), row]));

  const buckets = [];
  for (let bucket = first; bucket <= last; bucket++) {
    const row = byBucket.get(bucket);
    buckets.push({
      start: new Date(bucket * bucketSeconds * 1000).toISOString(),
      cpuPercent: row?.cpuPercent ?? null,
      memoryPercent: row?.memoryPercent ?? null,
      memoryUsedMb: row?.memoryUsedMb ?? null,
      memoryTotalMb: row?.memoryTotalMb ?? null,
      diskPercent: row?.diskPercent ?? null,
    });
  }
  return { range, bucketSeconds, buckets };
}
