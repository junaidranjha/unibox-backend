-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "NumberHours" (
    "whatsappNumberId" TEXT NOT NULL,
    "isOn" BOOLEAN NOT NULL DEFAULT false,
    "timeZone" TEXT NOT NULL,
    "week" JSONB NOT NULL,
    "daysOff" JSONB NOT NULL DEFAULT '[]',
    "welcomeOn" BOOLEAN NOT NULL DEFAULT false,
    "welcomeText" TEXT NOT NULL,
    "awayOn" BOOLEAN NOT NULL DEFAULT false,
    "awayText" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NumberHours_pkey" PRIMARY KEY ("whatsappNumberId")
);

-- AddForeignKey
ALTER TABLE "NumberHours" ADD CONSTRAINT "NumberHours_whatsappNumberId_fkey" FOREIGN KEY ("whatsappNumberId") REFERENCES "WhatsAppNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;
