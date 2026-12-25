-- Everything here only adds: new columns, tables and indexes, plus values derived from existing rows.
-- The one rewrite is in the last block, for QR numbers.

-- Text search. The extension is "trusted", so a database owner can create it without superuser rights.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateEnum
CREATE TYPE "NumberColor" AS ENUM ('BLUE', 'PURPLE', 'ORANGE', 'PINK', 'CYAN', 'BROWN', 'INDIGO', 'SLATE');

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "handledUntil" TIMESTAMP(3),
ADD COLUMN     "lastMessageId" TEXT,
ADD COLUMN     "waitingSince" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "canRetry" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "clientId" TEXT,
ADD COLUMN     "fileName" TEXT;

-- AlterTable
ALTER TABLE "WhatsAppNumber" ADD COLUMN     "color" "NumberColor" NOT NULL DEFAULT 'BLUE',
ADD COLUMN     "isConnected" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "ConversationNote" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConversationNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NoteMention" (
    "noteId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "seenAt" TIMESTAMP(3),

    CONSTRAINT "NoteMention_pkey" PRIMARY KEY ("noteId","userId")
);

-- CreateTable
CREATE TABLE "Label" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Label_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConversationLabel" (
    "conversationId" TEXT NOT NULL,
    "labelId" TEXT NOT NULL,

    CONSTRAINT "ConversationLabel_pkey" PRIMARY KEY ("conversationId","labelId")
);

-- CreateTable
CREATE TABLE "SavedReply" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SavedReply_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ConversationNote_organizationId_idx" ON "ConversationNote"("organizationId");

-- CreateIndex
CREATE INDEX "ConversationNote_conversationId_createdAt_idx" ON "ConversationNote"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "NoteMention_userId_seenAt_idx" ON "NoteMention"("userId", "seenAt");

-- CreateIndex
CREATE UNIQUE INDEX "Label_organizationId_name_key" ON "Label"("organizationId", "name");

-- CreateIndex
CREATE INDEX "ConversationLabel_labelId_idx" ON "ConversationLabel"("labelId");

-- CreateIndex
CREATE INDEX "SavedReply_organizationId_idx" ON "SavedReply"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_lastMessageId_key" ON "Conversation"("lastMessageId");

-- CreateIndex
CREATE INDEX "Conversation_organizationId_lastMessageAt_idx" ON "Conversation"("organizationId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "Conversation_organizationId_waitingSince_idx" ON "Conversation"("organizationId", "waitingSince");

-- CreateIndex
CREATE INDEX "Conversation_contactId_idx" ON "Conversation"("contactId");

-- CreateIndex
CREATE INDEX "Message_text_idx" ON "Message" USING GIN ("text" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "Message_conversationId_clientId_key" ON "Message"("conversationId", "clientId");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_lastMessageId_fkey" FOREIGN KEY ("lastMessageId") REFERENCES "Message"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationNote" ADD CONSTRAINT "ConversationNote_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationNote" ADD CONSTRAINT "ConversationNote_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationNote" ADD CONSTRAINT "ConversationNote_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NoteMention" ADD CONSTRAINT "NoteMention_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "ConversationNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NoteMention" ADD CONSTRAINT "NoteMention_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Label" ADD CONSTRAINT "Label_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationLabel" ADD CONSTRAINT "ConversationLabel_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationLabel" ADD CONSTRAINT "ConversationLabel_labelId_fkey" FOREIGN KEY ("labelId") REFERENCES "Label"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedReply" ADD CONSTRAINT "SavedReply_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedReply" ADD CONSTRAINT "SavedReply_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- A message now points at its sender properly. Clear ids of users that no longer exist first.
UPDATE "Message" m SET "sentByUserId" = NULL
WHERE m."sentByUserId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = m."sentByUserId");
CREATE INDEX "Message_sentByUserId_idx" ON "Message"("sentByUserId");
ALTER TABLE "Message" ADD CONSTRAINT "Message_sentByUserId_fkey" FOREIGN KEY ("sentByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Give each organization's existing numbers different colours, oldest first.
UPDATE "WhatsAppNumber" n
SET "color" = (ARRAY['BLUE', 'PURPLE', 'ORANGE', 'PINK', 'CYAN', 'BROWN', 'INDIGO', 'SLATE']::"NumberColor"[])[o.place]
FROM (
  SELECT "id",
         ((row_number() OVER (PARTITION BY "organizationId" ORDER BY "createdAt", "id") - 1) % 8 + 1)::int AS place
  FROM "WhatsAppNumber"
) o
WHERE o."id" = n."id";

-- Point each conversation at its newest message.
UPDATE "Conversation" c
SET "lastMessageId" = m."id"
FROM (
  SELECT DISTINCT ON ("conversationId") "conversationId", "id"
  FROM "Message"
  ORDER BY "conversationId", "createdAt" DESC, "id" DESC
) m
WHERE m."conversationId" = c."id";

-- Old chats are not "waiting": only customer messages of the last 7 days can still need a reply.
UPDATE "Conversation" SET "handledUntil" = now() - interval '7 days';

UPDATE "Conversation" c
SET "waitingSince" = w."since"
FROM (
  SELECT m."conversationId", min(m."createdAt") AS "since"
  FROM "Message" m
  WHERE m."direction" = 'INBOUND'
    AND m."type" <> 'SYSTEM'
    AND m."createdAt" > now() - interval '7 days'
    AND NOT EXISTS (
      SELECT 1 FROM "Message" o
      WHERE o."conversationId" = m."conversationId"
        AND o."direction" = 'OUTBOUND'
        AND o."type" <> 'SYSTEM'
        AND o."status" IN ('SENT', 'DELIVERED', 'READ')
        AND o."createdAt" >= m."createdAt"
    )
  GROUP BY m."conversationId"
) w
WHERE w."conversationId" = c."id" AND c."status" = 'OPEN';

-- QR numbers used "isActive" for "linked". Move that meaning to "isConnected".
UPDATE "WhatsAppNumber"
SET "isConnected" = false, "isActive" = true
WHERE "provider" = 'UNOFFICIAL' AND NOT "isActive";
