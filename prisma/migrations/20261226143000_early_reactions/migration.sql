-- CreateTable
CREATE TABLE "EarlyReaction" (
    "whatsappNumberId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "isOwn" BOOLEAN NOT NULL,
    "organizationId" TEXT NOT NULL,
    "emoji" TEXT,
    "at" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EarlyReaction_pkey" PRIMARY KEY ("whatsappNumberId","waMessageId","isOwn")
);

-- CreateIndex
CREATE INDEX "EarlyReaction_organizationId_idx" ON "EarlyReaction"("organizationId");

-- CreateIndex
CREATE INDEX "EarlyReaction_expiresAt_idx" ON "EarlyReaction"("expiresAt");

-- AddForeignKey
ALTER TABLE "EarlyReaction" ADD CONSTRAINT "EarlyReaction_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarlyReaction" ADD CONSTRAINT "EarlyReaction_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;
