-- Message ids are unique within a conversation, not across all tenants. This relaxes the old
-- constraint, so existing rows always satisfy the new one. Deploy together with the matching
-- backend: older code upserts on "waMessageId" alone and fails without the dropped index.

-- DropIndex
DROP INDEX "Message_waMessageId_key";

-- CreateIndex
CREATE INDEX "Message_waMessageId_idx" ON "Message"("waMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "Message_conversationId_waMessageId_key" ON "Message"("conversationId", "waMessageId");

