-- Off for everyone until an owner or admin allows it per agent.
ALTER TABLE "Membership" ADD COLUMN "canHandOver" BOOLEAN NOT NULL DEFAULT false;

-- Given to somebody who has not opened it yet. Chats that already have someone are not news.
ALTER TABLE "ConversationAssignment" ADD COLUMN "isNew" BOOLEAN NOT NULL DEFAULT false;

-- The column had no foreign key, so forget people who no longer exist before adding one.
UPDATE "ConversationAssignment" SET "assignedById" = NULL
WHERE "assignedById" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "User" WHERE "User"."id" = "assignedById");
ALTER TABLE "ConversationAssignment" ADD CONSTRAINT "ConversationAssignment_assignedById_fkey"
FOREIGN KEY ("assignedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
