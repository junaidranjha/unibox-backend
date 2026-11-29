# PR: Chapter 7 session lifecycle + Chapter 9 historical chat & message sync

Closes the launch-blocker gap from `docs/providers/unibox-completion-plan.md` P0-1 + P0-2:
a newly linked `UNOFFICIAL` number now (a) surfaces its live session state on a first-class column
and (b) pulls the account's existing WhatsApp chats and messages into Unibox tables on first
`ready`, so an agent opening the inbox sees the real history rather than a blank slate.

## Summary of changes

- **Schema (one migration, `20261120180000_session_status_and_history_sync`):**
  - New enum `WhatsAppSessionStatus { LINKING READY DISCONNECTED LOGGED_OUT RESTRICTED FAILED }`;
    columns `sessionStatus` (default `LINKING`), `sessionStatusDetail`, `sessionStatusUpdatedAt`.
    Backfilled from `isActive` (existing `isActive=true` rows → `READY`).
  - New enum `WhatsAppHistoryBackfillStatus { NOT_STARTED PENDING RUNNING COMPLETE FAILED CANCELLED }`;
    columns `historyBackfillStatus` (default `NOT_STARTED`), timestamps, counters, `error`,
    `historyBackfillCancelRequested`.
  - `isActive` kept (derived from `sessionStatus=READY` at DTO level); to be removed one release
    after the FE migrates.
- **Processor (`WebhookProcessor.handleSessionLifecycle`)**: new branch on `session.status` +
  `session.restriction` writes `sessionStatus`, emits `whatsappNumber.updated`, and on first
  transition into `READY` enqueues a Chapter 9 backfill job (`historyBackfillStatus=NOT_STARTED`
  is the idempotency gate).
- **New queue `whatsapp-history-sync`** with `attempts: 1` + cooperative cancellation.
- **New `HistorySyncService`** pulls chats from the gateway (`GET /sessions/:sid/chats`,
  paginated), skips group/broadcast/newsletter, drains each chat's history
  (`GET /sessions/:sid/messages/:chatId/history?limit=…`), and hands batches to a new
  `ConversationsService.importHistoricalMessages`.
- **New `HistorySyncProcessor`** consumes the queue; `onModuleInit` reconciles rows left
  `RUNNING` across a worker restart → `FAILED(worker restart)`.
- **New `ConversationsService.importHistoricalMessages`** persists historical messages WITHOUT
  the live-inbound side effects (no round-robin, no unread++, no per-message realtime emit);
  idempotent on `waMessageId @unique` via `createMany({ skipDuplicates: true })`.
- **New realtime events:** `whatsappNumber.updated` (session state), `whatsappNumber.historyProgress`
  (one per chat completed, carries `{chatsDone, chatsTotal, messagesImported, status}`).
- **New controller routes** (OWNER/ADMIN for state-changing):
  - `GET /whatsapp-numbers/:id/history-status`
  - `POST /whatsapp-numbers/:id/history-sync`
  - `POST /whatsapp-numbers/:id/history-sync/cancel`
- **OpenWA subscription extended** in `UnofficialOnboardingService.registerWebhook` to include
  `session.restriction`.
- **Env additions** (all optional, sensible defaults): `UNOFFICIAL_HISTORY_SYNC_ENABLED` (default
  true), `BAILEYS_HISTORY_PAGE_SIZE` (500), `HISTORY_INSERT_BATCH_SIZE` (500), `HISTORY_RPS` (2),
  `HISTORY_SYNC_CONCURRENCY` (3).

## Manual verification (per team preference — no test files)

All curl commands below assume `API=http://localhost:4000` and an OWNER token in `$TOKEN`.

### 1. Schema applies, existing rows preserved

```bash
# Before:
psql $DATABASE_URL -c 'SELECT id, "isActive" FROM "WhatsAppNumber" LIMIT 5;'
npm run prisma:migrate
# After:
psql $DATABASE_URL -c 'SELECT id, "isActive", "sessionStatus", "historyBackfillStatus" FROM "WhatsAppNumber" LIMIT 5;'
# Expect: existing isActive=true rows now show sessionStatus=READY, historyBackfillStatus=NOT_STARTED.
```

### 2. Session-status handler writes sessionStatus + mirrors isActive

```bash
# Link an UNOFFICIAL number
NUMBER_ID=$(curl -sX POST "$API/whatsapp-numbers/unofficial/connect" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{"displayName":"Pilot","displayPhone":"+14155551234"}' | jq -r .id)

# The row starts LINKING
curl -s "$API/whatsapp-numbers" -H "Authorization: Bearer $TOKEN" | jq '.[] | select(.id=="'$NUMBER_ID'") | {sessionStatus, isActive, historyBackfillStatus}'
# -> { "sessionStatus": "LINKING", "isActive": false, "historyBackfillStatus": "NOT_STARTED" }

# Simulate a gateway session.status=ready webhook.
# Compute signature:
BODY='{"event":"session.status","sessionId":"<paste-phoneNumberId>","data":{"status":"ready"}}'
SIG=sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$UNOFFICIAL_GATEWAY_WEBHOOK_SECRET" -r | awk '{print $1}')
curl -sX POST "$API/webhooks/unofficial" \
  -H 'Content-Type: application/json' -H "x-openwa-signature: $SIG" \
  --data "$BODY"

# Re-read: sessionStatus=READY, isActive=true, history flipped to PENDING (then RUNNING).
curl -s "$API/whatsapp-numbers/$NUMBER_ID/history-status" -H "Authorization: Bearer $TOKEN" | jq .
```

### 3. Backfill drains chats and messages (end-to-end)

```bash
# 3a. Watch progress
watch -n2 "curl -s '$API/whatsapp-numbers/$NUMBER_ID/history-status' -H 'Authorization: Bearer $TOKEN' | jq ."

# 3b. Once status=COMPLETE, confirm conversations exist
curl -s "$API/conversations?whatsappNumberId=$NUMBER_ID&limit=50" \
  -H "Authorization: Bearer $TOKEN" | jq '.meta.total, (.data[0] | {id, contact, lastMessageAt, lastMessagePreview})'
# Expect: total > 0; lastMessageAt matches the real newest message from your WA account.

# 3c. Open a conversation, confirm messages are ordered by original createdAt
CID=$(curl -s "$API/conversations?whatsappNumberId=$NUMBER_ID&limit=1" -H "Authorization: Bearer $TOKEN" | jq -r '.data[0].id')
curl -s "$API/conversations/$CID/messages?limit=100" \
  -H "Authorization: Bearer $TOKEN" | jq '.[0], .[-1]'
# Expect: first item has the OLDEST createdAt; last has the NEWEST; direction is correctly mixed.
```

### 4. Idempotency — re-run is a no-op

```bash
# Current count
BEFORE=$(psql $DATABASE_URL -tAc "SELECT COUNT(*) FROM \"Message\" WHERE \"conversationId\" IN (SELECT id FROM \"Conversation\" WHERE \"whatsappNumberId\"='$NUMBER_ID');")

# Re-arm (after a FAILED or CANCELLED — or just test the idempotency by poking the row back to NOT_STARTED in dev)
psql $DATABASE_URL -c "UPDATE \"WhatsAppNumber\" SET \"historyBackfillStatus\"='NOT_STARTED' WHERE id='$NUMBER_ID';"
curl -sX POST "$API/whatsapp-numbers/$NUMBER_ID/history-sync" -H "Authorization: Bearer $TOKEN" | jq .

# Wait for COMPLETE, re-count
AFTER=$(psql $DATABASE_URL -tAc "SELECT COUNT(*) FROM \"Message\" WHERE \"conversationId\" IN (SELECT id FROM \"Conversation\" WHERE \"whatsappNumberId\"='$NUMBER_ID');")
echo "before=$BEFORE after=$AFTER"
# Expect: BEFORE == AFTER (no duplicates due to waMessageId @unique + skipDuplicates).

# And no duplicate rows ever landed:
psql $DATABASE_URL -c 'SELECT "waMessageId", COUNT(*) FROM "Message" WHERE "waMessageId" IS NOT NULL GROUP BY "waMessageId" HAVING COUNT(*) > 1;'
# Expect: zero rows.
```

### 5. Cancellation stops within one chat boundary

```bash
# Start a large backfill, then cancel mid-flight
curl -sX POST "$API/whatsapp-numbers/$NUMBER_ID/history-sync" -H "Authorization: Bearer $TOKEN" | jq .
sleep 2
curl -sX POST "$API/whatsapp-numbers/$NUMBER_ID/history-sync/cancel" -H "Authorization: Bearer $TOKEN" | jq .
# Watch status flip to CANCELLED within a second or two:
for i in {1..10}; do curl -s "$API/whatsapp-numbers/$NUMBER_ID/history-status" -H "Authorization: Bearer $TOKEN" | jq -c '{status, chatsDone, chatsTotal, messagesImported}'; sleep 1; done
```

### 6. Isolation — backfill writes only to the owning org

```bash
# Pick an org other than the one that owns $NUMBER_ID
psql $DATABASE_URL -c "SELECT \"organizationId\", COUNT(*) FROM \"Message\" WHERE \"conversationId\" IN (SELECT id FROM \"Conversation\" WHERE \"whatsappNumberId\"='$NUMBER_ID') GROUP BY \"organizationId\";"
# Expect: one row, organizationId == the number's organizationId.
```

### 7. Live-inbound non-interference while backfill is running

```bash
# Re-arm, immediately simulate a real inbound (or wait for one to land organically).
# After backfill completes, confirm there is NOT a second conversation for the same contact:
psql $DATABASE_URL -c "SELECT \"contactId\", COUNT(*) FROM \"Conversation\" WHERE \"whatsappNumberId\"='$NUMBER_ID' GROUP BY \"contactId\" HAVING COUNT(*) > 1;"
# Expect: zero rows (the (whatsappNumberId, contactId) unique index enforces it).
```

### 8. Stub-mode short-circuit (so local dev doesn't block the FE)

```bash
# With UNOFFICIAL_GATEWAY_URL="" and UNOFFICIAL_GATEWAY_STUB=true in .env
NUMBER_ID=$(curl -sX POST "$API/whatsapp-numbers/unofficial/connect" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data '{"displayName":"StubPilot","displayPhone":"+14155551234"}' | jq -r .id)
# Poll connection until "ready"; then history-status should be COMPLETE(0) almost immediately.
curl -s "$API/whatsapp-numbers/$NUMBER_ID/history-status" -H "Authorization: Bearer $TOKEN" | jq .
# -> { "status": "COMPLETE", "chatsTotal": 0, "chatsDone": 0, "messagesImported": 0, ... }
```

## Rollout

Additive. Rollback = `prisma migrate resolve --rolled-back 20261120180000_session_status_and_history_sync`
followed by dropping the two new columns + enums; no data loss because the backfill writes are
additive to existing tables. `isActive` still works end to end for consumers that haven't migrated,
so FE rollout is decoupled from this PR.

## Follow-ups (not in this PR)

- **P1-1**: per-session gateway API keys (Chapter 3 req 3).
- **P1-3**: send pacing + typed `RateLimitedError` (Chapter 5 req 2).
- **P2-3**: on-demand media download for backfilled messages (Chapter 10 in a future spec addition).
- Spec amendments landed in a separate PR (completion-plan P1-2): Chapter 2 req 3 restated as
  "OpenWA Postgres backend"; Chapter 4 pivot documented; Chapter 9 appended verbatim.
