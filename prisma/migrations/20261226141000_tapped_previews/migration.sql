-- Apart from the migration before it, so that the messages table is not locked while this runs.
-- Chats whose newest message is a tapped button or a reaction said "Unsupported message" in the list.
-- Found through the chats, so the messages table is only read by its primary key. The last condition is
-- checked again when a row is written, so a message that arrives meanwhile keeps its own preview.
UPDATE "Conversation" v
SET "lastMessagePreview" = LEFT(n."preview", 160)
FROM (
  SELECT c."id", CASE m."metadata"->>'type'
      WHEN 'reaction' THEN COALESCE('Reacted ' || NULLIF(LEFT(m."metadata"->'reaction'->>'emoji', 40), ''), 'Took back a reaction')
      WHEN 'button' THEN m."metadata"->'button'->>'text'
      ELSE COALESCE(m."metadata"->'interactive'->'button_reply'->>'title', m."metadata"->'interactive'->'list_reply'->>'title')
    END AS "preview"
  FROM "Conversation" c JOIN "Message" m ON m."id" = c."lastMessageId"
  WHERE c."lastMessagePreview" = 'Unsupported message'
    AND m."metadata"->>'type' IN ('reaction', 'button', 'interactive')
) n
WHERE v."id" = n."id" AND n."preview" <> '' AND v."lastMessagePreview" = 'Unsupported message';
