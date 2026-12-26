-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "OutageCause" AS ENUM ('PHONE_APP', 'PHONE_UNUSED', 'LINK_UNUSED', 'NUMBER_CHANGED', 'PERSONAL_APP', 'REREGISTERED', 'META', 'ACCESS', 'QR');

-- CreateEnum
CREATE TYPE "OutageResult" AS ENUM ('FETCHING', 'ALL', 'PART', 'NOT_SHARED', 'NOTHING');

-- AlterTable
ALTER TABLE "WhatsAppNumber" ADD COLUMN     "lastInboundAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "NumberOutage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "whatsappNumberId" TEXT NOT NULL,
    "cause" "OutageCause" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "lastMessageAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "result" "OutageResult",
    "checkerId" TEXT,
    "checkedAt" TIMESTAMP(3),
    "askedAt" TIMESTAMP(3),
    "askedById" TEXT,

    CONSTRAINT "NumberOutage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HiddenNotice" (
    "membershipId" TEXT NOT NULL,
    "whatsappNumberId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "hiddenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HiddenNotice_pkey" PRIMARY KEY ("membershipId","key")
);

-- CreateIndex
CREATE INDEX "NumberOutage_organizationId_idx" ON "NumberOutage"("organizationId");

-- CreateIndex
CREATE INDEX "NumberOutage_whatsappNumberId_endedAt_idx" ON "NumberOutage"("whatsappNumberId", "endedAt");

-- CreateIndex
CREATE INDEX "HiddenNotice_whatsappNumberId_idx" ON "HiddenNotice"("whatsappNumberId");

-- AddForeignKey
ALTER TABLE "NumberOutage" ADD CONSTRAINT "NumberOutage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NumberOutage" ADD CONSTRAINT "NumberOutage_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NumberOutage" ADD CONSTRAINT "NumberOutage_checkerId_fkey" FOREIGN KEY ("checkerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NumberOutage" ADD CONSTRAINT "NumberOutage_askedById_fkey" FOREIGN KEY ("askedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HiddenNotice" ADD CONSTRAINT "HiddenNotice_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HiddenNotice" ADD CONSTRAINT "HiddenNotice_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- What we know already about the newest live message of each number.
UPDATE "WhatsAppNumber" n SET "lastInboundAt" = c."at"
FROM (SELECT "whatsappNumberId", MAX("customerWroteAt") AS "at" FROM "Conversation" GROUP BY 1) c
WHERE c."whatsappNumberId" = n."id" AND c."at" IS NOT NULL;

-- Numbers that do not work right now. For QR numbers nobody can tell whether the link broke or was ended here.
INSERT INTO "NumberOutage" ("id", "organizationId", "whatsappNumberId", "cause", "startedAt", "lastMessageAt")
SELECT gen_random_uuid()::text, "organizationId", "id",
  CASE WHEN "onPhoneApp" THEN "unlinkReason"::text ELSE 'ACCESS' END::"OutageCause",
  CASE WHEN "onPhoneApp" THEN COALESCE("linkChangedAt", "updatedAt") ELSE "updatedAt" END,
  "lastInboundAt"
FROM "WhatsAppNumber"
WHERE "provider" = 'META' AND NOT "isConnected"
  AND (("onPhoneApp" AND "unlinkReason" <> 'HERE') OR (NOT "onPhoneApp" AND "metaLink" = 'TOKEN_REFUSED'));

RESET lock_timeout;
