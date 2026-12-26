-- CreateEnum
CREATE TYPE "UnlinkReason" AS ENUM ('HERE', 'PHONE_APP', 'PHONE_UNUSED', 'LINK_UNUSED', 'NUMBER_CHANGED', 'PERSONAL_APP', 'REREGISTERED', 'META');

-- CreateEnum
CREATE TYPE "ImportState" AS ENUM ('WAITING', 'REQUESTED', 'RUNNING', 'DONE', 'DECLINED', 'STALLED', 'FAILED');

-- CreateEnum
CREATE TYPE "PhoneAppEventKind" AS ENUM ('HISTORY', 'CONTACTS', 'ACCOUNT');

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "customerWroteAt" TIMESTAMP(3),
ADD COLUMN     "phoneBookName" TEXT,
ADD COLUMN     "phoneBookNameAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "editedAt" TIMESTAMP(3),
ADD COLUMN     "importedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "WhatsAppNumber" ADD COLUMN     "linkChangedAt" TIMESTAMP(3),
ADD COLUMN     "onPhoneApp" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "unlinkReason" "UnlinkReason";

-- CreateTable
CREATE TABLE "PhoneImport" (
    "whatsappNumberId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "contactsState" "ImportState" NOT NULL DEFAULT 'WAITING',
    "contactsRequestId" TEXT,
    "historyState" "ImportState" NOT NULL DEFAULT 'WAITING',
    "historyRequestId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3),
    "progress" INTEGER NOT NULL DEFAULT 0,
    "messages" INTEGER NOT NULL DEFAULT 0,
    "skippedMessages" INTEGER NOT NULL DEFAULT 0,
    "pieces" JSONB NOT NULL DEFAULT '{}',
    "holdUntil" TIMESTAMP(3),
    "lastEventAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "PhoneImport_pkey" PRIMARY KEY ("whatsappNumberId")
);

-- CreateTable
CREATE TABLE "HeldPhoneName" (
    "whatsappNumberId" TEXT NOT NULL,
    "waId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT,
    "changedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HeldPhoneName_pkey" PRIMARY KEY ("whatsappNumberId","waId")
);

-- CreateTable
CREATE TABLE "DeletedMessageId" (
    "whatsappNumberId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeletedMessageId_pkey" PRIMARY KEY ("whatsappNumberId","waMessageId")
);

-- CreateTable
CREATE TABLE "PhoneAppEvent" (
    "id" TEXT NOT NULL,
    "kind" "PhoneAppEventKind" NOT NULL,
    "data" JSONB NOT NULL,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextTryAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PhoneAppEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PhoneImport_organizationId_idx" ON "PhoneImport"("organizationId");

-- CreateIndex
CREATE INDEX "PhoneImport_nextTryAt_idx" ON "PhoneImport"("nextTryAt");

-- CreateIndex
CREATE INDEX "HeldPhoneName_organizationId_idx" ON "HeldPhoneName"("organizationId");

-- CreateIndex
CREATE INDEX "HeldPhoneName_expiresAt_idx" ON "HeldPhoneName"("expiresAt");

-- CreateIndex
CREATE INDEX "DeletedMessageId_expiresAt_idx" ON "DeletedMessageId"("expiresAt");

-- CreateIndex
CREATE INDEX "PhoneAppEvent_nextTryAt_idx" ON "PhoneAppEvent"("nextTryAt");

-- CreateIndex
CREATE INDEX "PhoneAppEvent_expiresAt_idx" ON "PhoneAppEvent"("expiresAt");

-- CreateIndex
CREATE INDEX "WhatsAppNumber_wabaId_idx" ON "WhatsAppNumber"("wabaId");

-- AddForeignKey
ALTER TABLE "PhoneImport" ADD CONSTRAINT "PhoneImport_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneImport" ADD CONSTRAINT "PhoneImport_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HeldPhoneName" ADD CONSTRAINT "HeldPhoneName_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HeldPhoneName" ADD CONSTRAINT "HeldPhoneName_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeletedMessageId" ADD CONSTRAINT "DeletedMessageId_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

