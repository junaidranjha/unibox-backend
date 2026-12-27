-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "openFrom" TIMESTAMP(3),
ADD COLUMN     "quotedWaId" TEXT;

-- CreateTable
CREATE TABLE "SentReaction" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "waId" TEXT,
    "emoji" TEXT,
    "userId" TEXT,
    "isFromPhone" BOOLEAN NOT NULL DEFAULT false,
    "askedById" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "beforeEmoji" TEXT,
    "beforeAt" TIMESTAMP(3),
    "isRefused" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SentReaction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SentReaction_organizationId_idx" ON "SentReaction"("organizationId");

-- CreateIndex
CREATE INDEX "SentReaction_messageId_createdAt_idx" ON "SentReaction"("messageId", "createdAt");

-- CreateIndex
CREATE INDEX "SentReaction_waId_idx" ON "SentReaction"("waId");

-- CreateIndex
CREATE INDEX "SentReaction_userId_idx" ON "SentReaction"("userId");

-- AddForeignKey
ALTER TABLE "SentReaction" ADD CONSTRAINT "SentReaction_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentReaction" ADD CONSTRAINT "SentReaction_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentReaction" ADD CONSTRAINT "SentReaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


RESET lock_timeout;
