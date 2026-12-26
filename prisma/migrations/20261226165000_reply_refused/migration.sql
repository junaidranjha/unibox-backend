-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "replyRefusedAt" TIMESTAMP(3);

RESET lock_timeout;
