-- AlterTable
ALTER TABLE "servers" ADD COLUMN     "alertsEnabled" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "server_metric_samples" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reachable" BOOLEAN NOT NULL,
    "cpuPercent" DOUBLE PRECISION,
    "memoryUsedMb" DOUBLE PRECISION,
    "memoryTotalMb" DOUBLE PRECISION,
    "diskPercent" DOUBLE PRECISION,

    CONSTRAINT "server_metric_samples_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "server_metric_samples_serverId_takenAt_idx" ON "server_metric_samples"("serverId", "takenAt");

-- AddForeignKey
ALTER TABLE "server_metric_samples" ADD CONSTRAINT "server_metric_samples_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "servers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

