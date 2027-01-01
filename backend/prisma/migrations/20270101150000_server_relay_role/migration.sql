-- AlterTable
ALTER TABLE "servers" ADD COLUMN     "alertUnreachable" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "platform" TEXT,
ADD COLUMN     "relayRole" TEXT;

