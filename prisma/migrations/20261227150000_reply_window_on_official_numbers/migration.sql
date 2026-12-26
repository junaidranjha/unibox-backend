-- Give up rather than hold up messages behind a waiting change. Running it again is safe then.
SET lock_timeout = '5s';

-- From now on "customerWroteAt" also limits replies from official numbers that are not in a phone app. It is only
-- written since such phone numbers exist here, so take it from the messages of the chats before that. Without
-- it, a chat whose customer wrote an hour ago would look closed. Copied messages (importedAt) never opened it,
-- and neither do Meta's own notices (type "system"), such as a changed number.
UPDATE "Conversation" c SET "customerWroteAt" = f."at"
FROM (
  SELECT v."id", (
    SELECT MAX(m."createdAt") FROM "Message" m
    WHERE m."conversationId" = v."id" AND m."direction" = 'INBOUND' AND m."importedAt" IS NULL
      AND m."metadata"->>'type' IS DISTINCT FROM 'system'
  ) AS "at"
  FROM "Conversation" v JOIN "WhatsAppNumber" n ON n."id" = v."whatsappNumberId"
  WHERE n."provider" IN ('META', 'THREESIXTYDIALOG') AND NOT n."onPhoneApp"
) f
WHERE f."id" = c."id" AND f."at" IS NOT NULL
  AND (c."customerWroteAt" IS NULL OR c."customerWroteAt" < f."at");

RESET lock_timeout;
