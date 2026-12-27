-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "FirstSteps" AS ENUM ('OPEN', 'HIDDEN', 'DONE');

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN "worksAlone" BOOLEAN NOT NULL DEFAULT false;

-- In two steps, so that everybody who is here already gets null and never sees the first steps.
ALTER TABLE "Membership" ADD COLUMN "firstSteps" "FirstSteps";
ALTER TABLE "Membership" ALTER COLUMN "firstSteps" SET DEFAULT 'OPEN';

-- CreateTable
CREATE TABLE "QrConsent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "whatsappNumberId" TEXT,
    "userId" TEXT,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "QrConsent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "QrConsent_whatsappNumberId_key" ON "QrConsent"("whatsappNumberId");

-- CreateIndex
CREATE INDEX "QrConsent_organizationId_idx" ON "QrConsent"("organizationId");

-- CreateIndex
CREATE INDEX "QrConsent_userId_idx" ON "QrConsent"("userId");

-- AddForeignKey
ALTER TABLE "QrConsent" ADD CONSTRAINT "QrConsent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QrConsent" ADD CONSTRAINT "QrConsent_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QrConsent" ADD CONSTRAINT "QrConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
