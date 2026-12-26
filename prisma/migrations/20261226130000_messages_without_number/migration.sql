-- CreateTable
CREATE TABLE "MessageWithoutNumber" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "whatsappNumberId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "aboutId" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MessageWithoutNumber_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MessageWithoutNumber_organizationId_idx" ON "MessageWithoutNumber"("organizationId");

-- CreateIndex
CREATE INDEX "MessageWithoutNumber_receivedAt_idx" ON "MessageWithoutNumber"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MessageWithoutNumber_whatsappNumberId_waMessageId_key" ON "MessageWithoutNumber"("whatsappNumberId", "waMessageId");

-- AddForeignKey
ALTER TABLE "MessageWithoutNumber" ADD CONSTRAINT "MessageWithoutNumber_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MessageWithoutNumber" ADD CONSTRAINT "MessageWithoutNumber_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

