-- Nullable columns without a default: PostgreSQL only changes its catalog, however big the table is.
-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "customerReaction" TEXT,
ADD COLUMN     "customerReactionAt" TIMESTAMP(3),
ADD COLUMN     "ownReaction" TEXT,
ADD COLUMN     "ownReactionAt" TIMESTAMP(3);
