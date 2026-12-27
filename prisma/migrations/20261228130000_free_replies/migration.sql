-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "ReplyPrice" AS ENUM ('FREE', 'CHARGED', 'EXEMPT');

-- CreateTable
CREATE TABLE "DeliveredReply" (
    "whatsappNumberId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "price" "ReplyPrice",
    "deliveredAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeliveredReply_pkey" PRIMARY KEY ("whatsappNumberId","waMessageId")
);

-- CreateTable
CREATE TABLE "ReplyCount" (
    "whatsappNumberId" TEXT NOT NULL,
    "countedFrom" TIMESTAMP(3),
    "refusedAt" TIMESTAMP(3),
    "askedAt" TIMESTAMP(3),
    "askedById" TEXT,

    CONSTRAINT "ReplyCount_pkey" PRIMARY KEY ("whatsappNumberId")
);

-- CreateTable
CREATE TABLE "MetaAccount" (
    "organizationId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "timeZone" TEXT,
    "paymentAt" TIMESTAMP(3),

    CONSTRAINT "MetaAccount_pkey" PRIMARY KEY ("organizationId","wabaId")
);

-- CreateIndex
CREATE INDEX "DeliveredReply_whatsappNumberId_deliveredAt_idx" ON "DeliveredReply"("whatsappNumberId", "deliveredAt");

-- CreateIndex
CREATE INDEX "DeliveredReply_createdAt_idx" ON "DeliveredReply"("createdAt");

-- CreateIndex
CREATE INDEX "ReplyCount_askedById_idx" ON "ReplyCount"("askedById");

-- AddForeignKey
ALTER TABLE "DeliveredReply" ADD CONSTRAINT "DeliveredReply_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReplyCount" ADD CONSTRAINT "ReplyCount_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReplyCount" ADD CONSTRAINT "ReplyCount_askedById_fkey" FOREIGN KEY ("askedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetaAccount" ADD CONSTRAINT "MetaAccount_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- What was sent before today was not counted, and the app says so.
INSERT INTO "ReplyCount" ("whatsappNumberId", "countedFrom")
SELECT "id", CURRENT_TIMESTAMP FROM "WhatsAppNumber" WHERE "provider" = 'META';

-- Ask Meta about them in the next minutes rather than within a day: their time zones are not known yet.
UPDATE "WhatsAppNumber" SET "metaCheckedAt" = NULL WHERE "provider" = 'META';
