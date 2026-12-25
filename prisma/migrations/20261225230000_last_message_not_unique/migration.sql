-- "lastMessageId" was unique only because the relation was modelled one-to-one. PostgreSQL takes a
-- stronger row lock when a uniquely indexed column changes, so two messages arriving in one chat at
-- the same moment could deadlock. A plain index is enough for the foreign key.
DROP INDEX "Conversation_lastMessageId_key";
CREATE INDEX "Conversation_lastMessageId_idx" ON "Conversation"("lastMessageId");
