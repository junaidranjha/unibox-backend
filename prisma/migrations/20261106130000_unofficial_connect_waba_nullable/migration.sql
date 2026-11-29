-- An UNOFFICIAL (OpenWA gateway) number has no WhatsApp Business Account, so wabaId becomes optional.
-- Existing Meta / 360dialog rows keep their value; this only drops the NOT NULL constraint.
ALTER TABLE "WhatsAppNumber" ALTER COLUMN "wabaId" DROP NOT NULL;
