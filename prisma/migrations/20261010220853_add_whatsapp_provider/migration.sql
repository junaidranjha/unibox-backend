-- CreateEnum
CREATE TYPE "WhatsAppProvider" AS ENUM ('META', 'THREESIXTYDIALOG');

-- AlterTable
ALTER TABLE "WhatsAppNumber" ADD COLUMN     "externalId" TEXT,
ADD COLUMN     "provider" "WhatsAppProvider" NOT NULL DEFAULT 'META';
