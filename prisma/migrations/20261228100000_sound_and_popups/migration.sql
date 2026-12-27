-- Give up rather than hold up messages behind a waiting table change. Running it again is safe then.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Membership" ADD COLUMN     "popupText" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "NumberAlert" ADD COLUMN     "heldSince" TIMESTAMP(3),
ADD COLUMN     "popup" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "sound" BOOLEAN NOT NULL DEFAULT true;

RESET lock_timeout;
