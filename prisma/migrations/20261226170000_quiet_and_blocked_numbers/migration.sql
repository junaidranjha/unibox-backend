-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "TestAnswer" AS ENUM ('TWO_TICKS', 'ONE_TICK');

-- CreateEnum
CREATE TYPE "LinkedCause" AS ENUM ('BLOCKED', 'TEST', 'UNPROVEN');

-- AlterTable
ALTER TABLE "NumberOutage" ADD COLUMN     "linkedCause" "LinkedCause",
ADD COLUMN     "until" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "WhatsAppNumber" ADD COLUMN     "metaCheckedAt" TIMESTAMP(3),
ADD COLUMN     "quietSince" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "NumberTest" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "whatsappNumberId" TEXT NOT NULL,
    "userId" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "arrivedAt" TIMESTAMP(3),
    "answer" "TestAnswer",
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "NumberTest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NumberTest_organizationId_idx" ON "NumberTest"("organizationId");

-- CreateIndex
CREATE INDEX "NumberTest_whatsappNumberId_sentAt_idx" ON "NumberTest"("whatsappNumberId", "sentAt");

-- AddForeignKey
ALTER TABLE "NumberTest" ADD CONSTRAINT "NumberTest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NumberTest" ADD CONSTRAINT "NumberTest_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NumberTest" ADD CONSTRAINT "NumberTest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


RESET lock_timeout;
