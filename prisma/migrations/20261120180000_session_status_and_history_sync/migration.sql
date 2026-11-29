-- P0-1 + P0-2 (Chapter 7 session lifecycle + Chapter 9 historical chat & message sync).
-- Additive, non-breaking. Existing rows are backfilled from `isActive` so no code path breaks
-- while the DTO mapper transitions to deriving `isActive` from `sessionStatus`.

-- ---------- Enums ----------

CREATE TYPE "WhatsAppSessionStatus" AS ENUM (
  'LINKING',
  'READY',
  'DISCONNECTED',
  'LOGGED_OUT',
  'RESTRICTED',
  'FAILED'
);

CREATE TYPE "WhatsAppHistoryBackfillStatus" AS ENUM (
  'NOT_STARTED',
  'PENDING',
  'RUNNING',
  'COMPLETE',
  'FAILED',
  'CANCELLED'
);

-- ---------- WhatsAppNumber: session lifecycle ----------

ALTER TABLE "WhatsAppNumber"
  ADD COLUMN "sessionStatus"          "WhatsAppSessionStatus" NOT NULL DEFAULT 'LINKING',
  ADD COLUMN "sessionStatusDetail"    TEXT,
  ADD COLUMN "sessionStatusUpdatedAt" TIMESTAMP(3)            NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Backfill: anything already active moves to READY. Stateless Meta/360dialog rows are considered
-- READY as long as they are active (they do not have a socket to be otherwise). Inactive rows stay
-- at the default LINKING so the DTO's `isActive = sessionStatus = READY` keeps their visible state.
UPDATE "WhatsAppNumber" SET "sessionStatus" = 'READY' WHERE "isActive" = TRUE;

-- ---------- WhatsAppNumber: historical backfill ----------

ALTER TABLE "WhatsAppNumber"
  ADD COLUMN "historyBackfillStatus"           "WhatsAppHistoryBackfillStatus" NOT NULL DEFAULT 'NOT_STARTED',
  ADD COLUMN "historyBackfillStartedAt"        TIMESTAMP(3),
  ADD COLUMN "historyBackfillCompletedAt"      TIMESTAMP(3),
  ADD COLUMN "historyBackfillChatsTotal"       INTEGER,
  ADD COLUMN "historyBackfillChatsDone"        INTEGER                         NOT NULL DEFAULT 0,
  ADD COLUMN "historyBackfillMessagesImported" INTEGER                         NOT NULL DEFAULT 0,
  ADD COLUMN "historyBackfillError"            TEXT,
  ADD COLUMN "historyBackfillCancelRequested"  BOOLEAN                         NOT NULL DEFAULT FALSE;

-- Existing UNOFFICIAL rows that were linked before this migration never had a sync — leave them
-- NOT_STARTED so the operator can trigger one via POST /whatsapp-numbers/:id/history-sync. Meta /
-- 360dialog numbers also stay NOT_STARTED (correct: history sync is only meaningful for UNOFFICIAL,
-- and the worker short-circuits non-UNOFFICIAL rows without touching data).
