-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "ApprovedWarning" AS ENUM ('WARNED', 'LIMITED', 'SUSPENDED');

-- AlterTable
ALTER TABLE "ApprovedAccount" ADD COLUMN     "businessId" TEXT,
ADD COLUMN     "dailyLimit" INTEGER,
ADD COLUMN     "limitReadAt" TIMESTAMP(3),
ADD COLUMN     "warnedAt" TIMESTAMP(3),
ADD COLUMN     "warnedUntil" TIMESTAMP(3),
ADD COLUMN     "warning" "ApprovedWarning";

-- AlterTable
ALTER TABLE "Membership" ADD COLUMN     "approvedSeenAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "adRefusedAt" TIMESTAMP(3),
ADD COLUMN     "approvedCategory" "ApprovedCategory",
ADD COLUMN     "approvedMessageId" TEXT,
ADD COLUMN     "approvedValues" JSONB;

-- CreateIndex
CREATE INDEX "Message_organizationId_approvedMessageId_createdAt_idx" ON "Message"("organizationId", "approvedMessageId", "createdAt");

RESET lock_timeout;
