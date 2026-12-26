-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "QuietHours" AS ENUM ('NEVER', 'DAYS', 'CLOSED');

-- AlterTable
ALTER TABLE "Membership" ADD COLUMN     "alertsSince" TIMESTAMP(3),
ADD COLUMN     "emailAfter" INTEGER NOT NULL DEFAULT 15,
ADD COLUMN     "waitingEmailAt" TIMESTAMP(3),
ADD COLUMN     "waitingEmailChats" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "isAutomatic" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "NumberAlert" (
    "membershipId" TEXT NOT NULL,
    "whatsappNumberId" TEXT NOT NULL,
    "email" BOOLEAN NOT NULL DEFAULT true,
    "quiet" "QuietHours" NOT NULL DEFAULT 'NEVER',
    "quietDays" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "NumberAlert_pkey" PRIMARY KEY ("membershipId","whatsappNumberId")
);

-- CreateIndex
CREATE INDEX "NumberAlert_whatsappNumberId_idx" ON "NumberAlert"("whatsappNumberId");

-- AddForeignKey
ALTER TABLE "NumberAlert" ADD CONSTRAINT "NumberAlert_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NumberAlert" ADD CONSTRAINT "NumberAlert_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;
