-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Contact" ADD COLUMN     "username" TEXT;

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "customerUserId" TEXT,
ADD COLUMN     "numberAskedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "asksForNumber" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "ConversationAssignment" ADD COLUMN     "isAutomatic" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ChatEvent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "sourceId" TEXT NOT NULL,

    CONSTRAINT "ChatEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerIdChange" (
    "organizationId" TEXT NOT NULL,
    "whatsappNumberId" TEXT NOT NULL,
    "previousUserId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerIdChange_pkey" PRIMARY KEY ("whatsappNumberId","previousUserId","userId")
);

-- CreateIndex
CREATE INDEX "CustomerIdChange_organizationId_previousUserId_idx" ON "CustomerIdChange"("organizationId", "previousUserId");

-- CreateIndex
CREATE INDEX "ChatEvent_organizationId_sourceId_idx" ON "ChatEvent"("organizationId", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "ChatEvent_conversationId_kind_sourceId_key" ON "ChatEvent"("conversationId", "kind", "sourceId");

-- CreateIndex
CREATE INDEX "Conversation_organizationId_customerUserId_idx" ON "Conversation"("organizationId", "customerUserId");

-- AddForeignKey
ALTER TABLE "ChatEvent" ADD CONSTRAINT "ChatEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatEvent" ADD CONSTRAINT "ChatEvent_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerIdChange" ADD CONSTRAINT "CustomerIdChange_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerIdChange" ADD CONSTRAINT "CustomerIdChange_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The files of a joined chat keep the name of the chat they came to. When the chat is deleted, they have to go
-- too, also by the version before, which does not know about joined chats.
CREATE FUNCTION "clean_joined_files"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "FileCleanup" ("conversationId") VALUES (OLD."sourceId") ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER "clean_joined_files" AFTER DELETE ON "ChatEvent"
  FOR EACH ROW WHEN (OLD."kind" = 'JOINED') EXECUTE FUNCTION "clean_joined_files"();

RESET lock_timeout;
