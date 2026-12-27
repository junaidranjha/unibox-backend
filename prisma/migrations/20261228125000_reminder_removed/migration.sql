-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "ConversationEvent" ADD COLUMN "byUserId" TEXT;

-- CreateIndex
CREATE INDEX "ConversationEvent_byUserId_idx" ON "ConversationEvent"("byUserId");

-- AddForeignKey
ALTER TABLE "ConversationEvent" ADD CONSTRAINT "ConversationEvent_byUserId_fkey" FOREIGN KEY ("byUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

RESET lock_timeout;
