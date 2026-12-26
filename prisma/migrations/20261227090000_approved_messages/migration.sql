-- Do not hold up the app: give up quickly when a table is busy, and try again later.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "ApprovedStatus" AS ENUM ('DRAFT', 'SENDING', 'WAITING', 'APPROVED', 'REFUSED', 'PAUSED', 'DISABLED', 'ARCHIVED', 'GONE');

-- CreateEnum
CREATE TYPE "ApprovedCategory" AS ENUM ('UTILITY', 'MARKETING', 'AUTHENTICATION');

-- CreateEnum
CREATE TYPE "ApprovedPurpose" AS ENUM ('ASKED_US', 'FIRST_MESSAGE', 'ASK_NUMBER');

-- CreateTable
CREATE TABLE "ApprovedAccount" (
    "organizationId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextReadAt" TIMESTAMP(3) NOT NULL,
    "lastReadAt" TIMESTAMP(3),

    CONSTRAINT "ApprovedAccount_pkey" PRIMARY KEY ("organizationId","wabaId")
);

-- CreateTable
CREATE TABLE "ApprovedMessage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "language" VARCHAR(16) NOT NULL,
    "examples" JSONB NOT NULL,
    "purpose" "ApprovedPurpose",
    "status" "ApprovedStatus" NOT NULL DEFAULT 'DRAFT',
    "statusAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "metaId" TEXT,
    "metaName" TEXT,
    "oldMetaId" TEXT,
    "oldMetaName" TEXT,
    "category" "ApprovedCategory" NOT NULL DEFAULT 'UTILITY',
    "askedCategory" "ApprovedCategory" NOT NULL DEFAULT 'UTILITY',
    "categoryAt" TIMESTAMP(3),
    "adSince" TIMESTAMP(3),
    "comingCategory" "ApprovedCategory",
    "comingAt" TIMESTAMP(3),
    "adAllowedAt" TIMESTAMP(3),
    "adAllowedById" TEXT,
    "openedAt" TIMESTAMP(3),
    "openedById" TEXT,
    "pauses" INTEGER NOT NULL DEFAULT 0,
    "pausedUntil" TIMESTAMP(3),
    "refusedReason" VARCHAR(64),
    "metaAdvice" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApprovedMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ApprovedAccount_nextReadAt_idx" ON "ApprovedAccount"("nextReadAt");

-- CreateIndex
CREATE INDEX "ApprovedMessage_organizationId_wabaId_idx" ON "ApprovedMessage"("organizationId", "wabaId");

-- CreateIndex
CREATE INDEX "ApprovedMessage_wabaId_metaId_idx" ON "ApprovedMessage"("wabaId", "metaId");

-- CreateIndex
CREATE INDEX "ApprovedMessage_wabaId_metaName_idx" ON "ApprovedMessage"("wabaId", "metaName");

-- CreateIndex
CREATE INDEX "ApprovedMessage_adAllowedById_idx" ON "ApprovedMessage"("adAllowedById");

-- CreateIndex
CREATE INDEX "ApprovedMessage_openedById_idx" ON "ApprovedMessage"("openedById");

-- CreateIndex
CREATE UNIQUE INDEX "ApprovedMessage_organizationId_metaId_key" ON "ApprovedMessage"("organizationId", "metaId");

-- AddForeignKey
ALTER TABLE "ApprovedAccount" ADD CONSTRAINT "ApprovedAccount_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedMessage" ADD CONSTRAINT "ApprovedMessage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedMessage" ADD CONSTRAINT "ApprovedMessage_adAllowedById_fkey" FOREIGN KEY ("adAllowedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedMessage" ADD CONSTRAINT "ApprovedMessage_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


RESET lock_timeout;
