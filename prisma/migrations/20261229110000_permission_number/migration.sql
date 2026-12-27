-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "ContactPermission" ADD COLUMN "whatsappNumberId" TEXT;

-- CreateIndex
CREATE INDEX "ContactPermission_whatsappNumberId_idx" ON "ContactPermission"("whatsappNumberId");

-- AddForeignKey
ALTER TABLE "ContactPermission" ADD CONSTRAINT "ContactPermission_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE SET NULL ON UPDATE CASCADE;

RESET lock_timeout;
