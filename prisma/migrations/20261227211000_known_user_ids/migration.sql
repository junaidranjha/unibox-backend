-- Data only: which user id WhatsApp gave for the customers we have. It came with their messages since April
-- 2026, and we stored it with them. Without it, somebody who hides their number later would get a second chat.
SET lock_timeout = '5s';

UPDATE "Conversation" c SET "customerUserId" = m."userId"
FROM (
  SELECT DISTINCT ON ("conversationId") "conversationId", "metadata"->>'from_user_id' AS "userId"
  FROM "Message"
  WHERE "direction" = 'INBOUND' AND "metadata"->>'from_user_id' <> ''
  ORDER BY "conversationId", "createdAt" DESC
) m
WHERE c."id" = m."conversationId" AND c."customerUserId" IS NULL;

RESET lock_timeout;
