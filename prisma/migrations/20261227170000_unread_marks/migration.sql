-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "UnreadMark" (
    "conversationId" TEXT NOT NULL,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnreadMark_pkey" PRIMARY KEY ("conversationId")
);

-- CreateIndex
CREATE INDEX "UnreadMark_userId_idx" ON "UnreadMark"("userId");

-- AddForeignKey
ALTER TABLE "UnreadMark" ADD CONSTRAINT "UnreadMark_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnreadMark" ADD CONSTRAINT "UnreadMark_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


RESET lock_timeout;
