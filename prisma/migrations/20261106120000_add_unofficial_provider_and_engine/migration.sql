-- AlterEnum
-- Additive, backfill-free: existing rows keep their current provider value.
ALTER TYPE "WhatsAppProvider" ADD VALUE 'UNOFFICIAL';

-- AlterTable
-- UNOFFICIAL engine hint. NULL = provider default. Values: 'BAILEYS' | 'WWEBJS' (reserved).
ALTER TABLE "WhatsAppNumber" ADD COLUMN "engine" VARCHAR(32);
