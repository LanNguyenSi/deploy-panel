-- AlterTable
ALTER TABLE "server_metric_samples" ADD COLUMN     "duringInstall" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "server_alert_states" (
    "serverId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "phase" TEXT NOT NULL,

    CONSTRAINT "server_alert_states_pkey" PRIMARY KEY ("serverId","kind")
);

-- AddForeignKey
ALTER TABLE "server_alert_states" ADD CONSTRAINT "server_alert_states_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "servers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

