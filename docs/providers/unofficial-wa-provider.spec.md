# Unofficial WhatsApp Provider — Design Specification

> Status: **DRAFT for review.** No code is to be written against this spec until it is approved.
> Author: platform/backend. Audience: Unibox backend engineers and the reviewer who approves the provider before implementation.

## Decision Summary

**Given** Unibox is a multi-tenant WhatsApp Business management SaaS whose message routing already
uses a provider pattern (`META` | `THREESIXTYDIALOG`), and **given** the Phase 3 answers —

- No current tenant requires HSM / template (paid business-initiated) outbound.
- Target scale is **~100 concurrently connected numbers** across all tenants.
- Deployment topology is open ("advise me").
- Account-ban blast radius is a **per-tenant** concern, not a platform-reputation concern.

— an unofficial provider is **viable** (the HSM gate is clear) and this spec designs it.

**Chosen implementation:** a self-hosted **OpenWA** gateway (`rmyndharis/OpenWA`, MIT), run as a
**separate tier** that the Unibox backend calls over HTTP exactly as it calls 360dialog, with the
**Baileys** engine as the day-one default. **whatsapp-web.js is a reserved per-number opt-in — not
enabled day one** (the `engine` column carries `WWEBJS` as a reserved value; see Chapter 8).
Rationale is recorded in the research brief; the single-maintainer bus-factor of OpenWA and the
Apache-notice obligation of the Evolution API runner-up are the two risks carried forward.

**Resolved design decisions (from review):**
- **Session auth-state store: RDS** (not S3). Auth state persists to a dedicated Postgres table; S3 is
  not used for auth state.
- **Engine selection: a new nullable `engine` column on `WhatsAppNumber`** —
  `engine VARCHAR(32) NULL`, values `BAILEYS` | `WWEBJS` (reserved, not used day one), `NULL` meaning
  "provider default" (resolved by the gateway's env default, which is Baileys day one).

**New provider enum value:** `UNOFFICIAL` (the value names the *self-hosted gateway path*; the
concrete engine — baileys vs wwebjs — is a per-number attribute below the provider, because OpenWA
can run either).

### Non-negotiable constraints this spec inherits

1. The provider **shall** implement the existing contract without changing call sites
   ([messages.service.ts:45-51](../../src/messages/messages.service.ts#L45-L51)) or the inbound
   webhook schema consumed by [webhooks.processor.ts](../../src/webhooks/webhooks.processor.ts).
2. No official HSM/template path exists on the unofficial engine; the provider **shall** reject
   template sends rather than silently degrade.
3. Unofficial engines connect to `web.whatsapp.com` as a reverse-engineered client. Ban risk is
   **non-zero and irreducible**; the design treats a banned number as an expected steady-state event,
   not an exception.

### Advised topology (answer to Phase 3 Q3)

For ~100 numbers: run **one gateway node** (2 vCPU / 8 GB) with a **warm standby**, co-located in the
same VPC as the Unibox EC2/RDS but on its **own instance**, not on the API host. Baileys at
~30–80 MB/session puts 100 sessions at ~3–8 GB — fits one node with headroom; wwebjs (reserved,
~300–500 MB each via Chromium) is capped per node when later enabled. Auth state is externalized to
**RDS** so the node is disposable. Shard to a pool only past a few hundred numbers (see Chapter 6). Do
**not** co-locate sessions with the stateless API: an API deploy must not drop every WhatsApp socket.

---

# 1. Provider Interface Mapping

**Context.** Given the live contract is intentionally small —
[`IWhatsAppProvider`](../../src/whatsapp/providers/whatsapp-provider.interface.ts) declares only
`name` and `sendText()`, [`WhatsAppService`](../../src/whatsapp/whatsapp.service.ts) holds a
`Record<provider, IWhatsAppProvider>` and routes on `req.provider`, and the only send call site is
[messages.service.ts:45-51](../../src/messages/messages.service.ts#L45-L51) — the new provider plugs
in at exactly three points: the DI registration, the `providers` record, and the webhook-verify
branch. Everything else (sessions, media, inbound) lives behind the HTTP boundary to the gateway.

**Purpose.** Define, method by method, how `UnofficialProvider` satisfies the current contract and
the thin additions required, so a reader can see that no existing caller changes.

```
 Unibox backend (unchanged call sites)          Gateway tier (OpenWA)
 ┌───────────────────────────┐                  ┌──────────────────────────┐
 │ MessagesService.sendText ──┼── HTTP POST ───▶ │ POST /sessions/{sid}/send │
 │   (messages.service.ts:45) │   Bearer key     │   → baileys|wwebjs engine │
 ├───────────────────────────┤                  ├──────────────────────────┤
 │ WhatsAppService            │ ◀── webhook ──── │ event dispatcher          │
 │   .providers[UNOFFICIAL]   │  (Meta-shaped,   │   (translated in Ch.4)    │
 │   .verifyWebhookSignature  │   HMAC signed)   │                          │
 └───────────────────────────┘                  └──────────────────────────┘
```

**Method mapping.**

| Contract member | Meta/360dialog today | `UnofficialProvider` |
|---|---|---|
| `readonly name` | `'META'` / `'THREESIXTYDIALOG'` | `'UNOFFICIAL'` |
| `sendText(req)` | POST Graph/360 `/messages` | POST `{GW}/sessions/{externalId}/send` with `{to, text}`; map gateway `messageId` → `{ waMessageId }` |

Requirements:

1. `UnofficialProvider` **shall** implement `IWhatsAppProvider` with `name = 'UNOFFICIAL'`.
2. `sendText(req: SendTextRequest)` **shall** resolve the gateway session from `req.phoneNumberId`
   (the synthesized id, Chapter 3) or `req.accessToken` (the per-session gateway key) and **shall**
   return `{ waMessageId }` where `waMessageId` is the gateway's returned message id, so
   `markMessageSent` ([messages.service.ts:52](../../src/messages/messages.service.ts#L52)) and the
   `waMessageId @unique` column ([schema.prisma:229](../../prisma/schema.prisma#L229)) keep working.
3. The provider **shall** reuse `SendTextRequest` as-is: `accessToken` carries the gateway's
   per-session API key (the same field 360dialog uses for its `D360-API-KEY`), and `phoneNumberId`
   carries the synthesized routing id.
4. Registration **shall** add `UnofficialProvider` to the `WhatsAppModule` providers array
   ([whatsapp.module.ts:8](../../src/whatsapp/whatsapp.module.ts#L8)) and to the `providers` record
   ([whatsapp.service.ts:25](../../src/whatsapp/whatsapp.service.ts#L25)); no call site changes.
5. Media/location/interactive sends are **out of scope for the contract today** (the contract is
   text-only). When Unibox later extends `IWhatsAppProvider`, the provider **shall** map new members
   onto the gateway send routes; until then media outbound is not offered through this provider.
6. Any template/HSM send request **shall** be rejected with a typed `TemplateUnsupportedError`
   (surfaced as a 4xx to the caller), never silently downgraded to a text send.

**Validation.**
- Contract conformance test: a `UnofficialProvider` instance type-checks against `IWhatsAppProvider`
  and `WhatsAppService.sendText({provider:'UNOFFICIAL', …})` routes to it.
- Golden test: `sendText` against a stubbed gateway returns the gateway id as `waMessageId`.
- Grep gate: no file under `src/messages` or `src/conversations` changes in the implementing PR.

**Edge Cases.**
1. Gateway returns 2xx but no message id → provider throws (no row may be marked SENT without an id).
2. `accessToken` empty/expired → provider throws a typed auth error, not a generic 500.
3. A `provider:'UNOFFICIAL'` row whose `externalId` (session id) is null → send fails fast with a
   "number not connected" error, not a gateway 404 leak.
4. Caller passes a `to` that is a group JID → reject (contract is 1:1 E.164 today).

---

# 2. Session Lifecycle

**Context.** Given Meta/360dialog numbers have no "session" (they are stateless HTTP credentials),
but an unofficial number **is** a long-lived authenticated socket that must be linked once (QR or
pairing code), kept alive, reconnected, and torn down — and given OpenWA already models this
(`EngineStatus` DISCONNECTED→INITIALIZING→QR_READY→AUTHENTICATING→READY→ACTION_REQUIRED/FAILED, and
`requestPairingCode` valid only in QR_READY) — Unibox must own the *orchestration* of that lifecycle
while the gateway owns the *socket*.

**Purpose.** Define connect/link/reconnect/logout and where session auth state persists, so a gateway
node is disposable and a number can be re-homed without re-pairing where WhatsApp allows it.

```
 link flow (once per number)
 Unibox UI ─ POST /numbers/{id}/connect ─▶ backend ─ POST {GW}/sessions ─▶ gateway
      ▲                                                              │ QR_READY
      │  SSE/poll: {status, qr | pairingCode}  ◀── webhook/state ────┘
      │  user scans QR  ──or── enters pairing code
      └── status READY, phone bound ◀── onReady(phone) ── gateway persists auth state → RDS

 steady state:  gateway keepalive ── onReconnecting(attempt,delay) (informational)
 teardown:      POST /numbers/{id}/logout ─▶ gateway logout() → wipes auth state
```

Requirements:

1. Linking a number **shall** create a gateway session and persist its session id to
   `WhatsAppNumber.externalId` and a synthesized routing id to `phoneNumberId` (Chapter 3).
2. The backend **shall** expose the current link status, QR string, and pairing code to the UI, and
   **shall** treat `QR_READY` as the only state in which a pairing code may be requested.
3. Session auth state **shall** be externalized off the gateway's local disk to **RDS** — a dedicated
   Postgres table (e.g. `wa_session_state`, keyed by gateway session id) via OpenWA's provider-files
   abstraction backed by Postgres — so a gateway restart or reschedule resumes without a new QR scan.
   S3 **shall not** be used for auth state. (OpenWA's S3 storage service remains available for *media*
   blobs if Unibox later chooses it; auth state is RDS only.)
4. `onReady(phone)` **shall** reconcile the WhatsApp-reported phone against `displayPhone`; a mismatch
   **shall** mark the number `isActive=false` and alert, never silently bind the wrong number.
5. Internal reconnects (`onReconnecting`) **shall** be treated as informational and **shall not** tear
   down the Unibox-side row; only `onDisconnected`/`onError`/force-logout change persisted state
   (Chapter 7).
6. Logout **shall** be explicit and idempotent, clearing both the gateway session and the externalized
   auth state.

**Validation.**
- Kill-and-restart test: terminate the gateway container mid-session; the session returns to READY
  from externalized state without a QR scan.
- Link test: a fresh number reaches READY via QR and (separately) via pairing code in a staging
  gateway.
- Reconcile test: force `onReady` to report a different MSISDN than `displayPhone`; the row deactivates
  and alerts.

**Edge Cases.**
1. QR expires before scan → status returns to `QR_READY` with a fresh QR; UI re-renders.
2. Pairing code requested outside `QR_READY` → 409 (OpenWA throws `EngineNotReadyError`).
3. Pairing code requested for a number already linked elsewhere → OpenWA may revoke the existing
   device (documented hazard, capability-matrix `requestPairingCode`); backend **shall** warn before
   requesting.
4. Externalized auth-state write fails after READY → session is live but not durable; mark degraded
   and retry the persist, do not report fully healthy.
5. Two backend nodes try to link the same number concurrently → session creation **shall** be guarded
   by a per-number lock.

---

# 3. Multi-Tenant Isolation

**Context.** Given one `WhatsAppNumber` row belongs to exactly one `organizationId`
([schema.prisma:130](../../prisma/schema.prisma#L130)) and inbound routing already keys on
`phoneNumberId @unique` ([webhooks.processor.ts:38-40](../../src/webhooks/webhooks.processor.ts#L38-L40)),
isolation must hold at the gateway boundary too: one row = one session, and tenant A must never read
tenant B's socket, messages, or QR.

**Purpose.** Define how sessions are keyed and how cross-tenant access is prevented end to end.

```
 org A ─ WhatsAppNumber(id=N1, phoneNumberId=uw_N1, externalId=sess_a) ─▶ gateway session sess_a
 org B ─ WhatsAppNumber(id=N2, phoneNumberId=uw_N2, externalId=sess_b) ─▶ gateway session sess_b
                         │                                   │
                  per-session API key (stored in accessToken, scoped to one session)
```

Requirements:

1. Each gateway session **shall** correspond to exactly one `WhatsAppNumber` row; the session id is
   stored in `externalId` and is immutable for the life of the link.
2. The synthesized `phoneNumberId` **shall** be a stable, unguessable per-number id (e.g.
   `uw_${whatsAppNumber.id}`) so the existing `findUnique({ phoneNumberId })` inbound lookup resolves
   the correct tenant unchanged.
3. Each session **shall** be issued its **own scoped gateway API key** (OpenWA supports scoped keys),
   stored in `accessToken`; a key **shall not** grant access to any other session's routes.
4. Every gateway send/read call **shall** include both the session id and that session's key; the
   backend **shall never** use an admin/global key for per-number operations.
5. Inbound webhook handling **shall** re-derive `organizationId` from the matched `WhatsAppNumber`
   (as today), never trust an org id supplied in the webhook body.
6. Media URLs/blobs returned by the gateway **shall** be fetched with the owning session's key and
   namespaced by `organizationId` in any Unibox-side storage.

**Validation.**
- Negative test: session B's key against session A's send/read route is rejected by the gateway.
- Routing test: an inbound event stamped with `uw_N1` resolves to org A and never org B.
- Fuzz test: a webhook body carrying a foreign `organizationId` is ignored in favor of the
  number-derived one.

**Edge Cases.**
1. `phoneNumberId` collision between a real Meta number and a synthesized id → the `uw_` prefix and
   `@unique` constraint prevent it; migration **shall** assert no collision.
2. A session key leaks → rotate per-session without touching other numbers (Chapter 8 rollback).
3. Number re-assigned to a different org (`NumberAssignment`) → isolation follows
   `WhatsAppNumber.organizationId`; the session key is unchanged but access is re-scoped.
4. Gateway compromise (host-root-equivalent if the Docker socket proxy is enabled, per OpenWA
   SECURITY.md) → documented as a tier-level blast radius; the socket proxy **shall** be disabled
   unless built-in datastore orchestration is used.

---

# 4. Inbound Webhook Translation

**Context.** Given [webhooks.processor.ts](../../src/webhooks/webhooks.processor.ts) consumes a strict
Meta shape — `object:'whatsapp_business_account'`, `entry[].changes[].value` with
`metadata.phone_number_id`, `contacts[]`, `messages[]`, `statuses[]`
([webhooks.processor.ts:26-62](../../src/webhooks/webhooks.processor.ts#L26-L62)) — and given 360dialog
already works precisely because it proxies that shape, the unofficial gateway's native events
(OpenWA's `onMessage`/`onMessageAck`, which emit a neutral `IncomingMessage` / `DeliveryStatus`) must
be **translated into the identical Meta shape** before they reach the queue, so **no downstream code
changes**.

**Purpose.** Define the mapping from OpenWA neutral events to the Meta webhook payload, field by
field, including the status vocabulary and media handling, so the processor and
[`whatsapp.types.ts`](../../src/whatsapp/whatsapp.types.ts) types are untouched.

```
 OpenWA onMessage(IncomingMessage)                 Meta MetaWebhookPayload
 ┌─────────────────────────────┐   translate   ┌──────────────────────────────────────┐
 │ from, id, timestamp, type,  │ ───────────▶  │ entry[0].changes[0].value:            │
 │ body, media{...}, location  │               │   metadata.phone_number_id = uw_<id>  │
 │                             │               │   contacts[0] = {wa_id, profile.name} │
 │ onMessageAck(id,status)     │               │   messages[0] = {from,id,timestamp,   │
 │   status ∈ pending|sent|    │               │       type, text|image|…|location}    │
 │   delivered|read|failed     │               │   statuses[0] = {id,status,timestamp, │
 └─────────────────────────────┘               │       recipient_id}                   │
                                                └──────────────────────────────────────┘
```

Field mapping (translator, runs in the gateway or an adapter in front of the queue):

| Meta field | Source (OpenWA neutral) |
|---|---|
| `value.metadata.phone_number_id` | synthesized `uw_${whatsAppNumber.id}` for the session |
| `value.metadata.display_phone_number` | `WhatsAppNumber.displayPhone` |
| `value.contacts[].wa_id` | `IncomingMessage.from` (digits, `@c.us` stripped) |
| `value.contacts[].profile.name` | `IncomingMessage.contact.pushName` \| `name` |
| `messages[].from` / `.id` / `.timestamp` | `IncomingMessage.from` / `.id` / `.timestamp` |
| `messages[].type` | map `text/image/video/audio/document/location`; collapse unmapped → drop or `SYSTEM` |
| `messages[].text.body` | `IncomingMessage.body` |
| `messages[].image/video.caption`, `.document.filename` | from `IncomingMessage.media` |
| `messages[].location.{latitude,longitude,name,address}` | `IncomingMessage.location` |
| `statuses[].status` | map `sent/delivered/read/failed` (Baileys `pending` → hold, do not emit) |

Requirements:

1. The translator **shall** emit a payload that validates against the existing `MetaWebhookPayload`
   /`MetaInboundMessage`/`MetaMessageStatus` types; the processor **shall not** change.
2. `metadata.phone_number_id` **shall** equal the `WhatsAppNumber.phoneNumberId` stored at link time
   so `findUnique` resolves the number ([webhooks.processor.ts:38](../../src/webhooks/webhooks.processor.ts#L38)).
3. Delivery status **shall** be mapped only to the four values in
   [`statusMap`](../../src/webhooks/webhooks.processor.ts#L118-L123); OpenWA `pending` **shall not**
   be emitted (the processor ignores unmapped values, so emitting it is harmless but noisy).
4. Media **shall** be referenced by a URL/id the processor can store as `mediaUrl`
   ([webhooks.processor.ts:125-146](../../src/webhooks/webhooks.processor.ts#L125-L146)); the raw blob
   **shall** be fetched by the owning session key and retained per Unibox media policy.
5. The webhook transport **shall** be authenticated (Chapter adds HMAC, see Validation) and the body
   **shall** carry only one number's events per request where practical, to keep routing one-to-one.
6. Message types OpenWA supports that Meta's narrow type union does not model (poll, order, product,
   reaction, revoked, sticker) **shall** be mapped to `SYSTEM`/dropped until
   [`whatsapp.types.ts`](../../src/whatsapp/whatsapp.types.ts) is extended — the processor must never
   receive an out-of-union `type`.

**Validation.**
- Contract test: feed recorded OpenWA `onMessage` payloads (text, each media kind, location) through
  the translator and assert the output deserializes and drives `handleInbound` to the same rows as a
  real Meta payload.
- Status test: each OpenWA ack maps to the correct `MessageStatus`; `pending`/unknown produce no DB
  write.
- Signature test: an unsigned or wrong-HMAC webhook is rejected by
  [`verifyWebhookSignature`](../../src/whatsapp/whatsapp.service.ts#L43-L52) once the gateway branch is
  added.

**Edge Cases.**
1. Inbound for a `phone_number_id` with no row → already handled (logged, skipped)
   ([webhooks.processor.ts:41-44](../../src/webhooks/webhooks.processor.ts#L41-L44)); translator must
   still stamp a valid id.
2. `@lid` sender (phone unknown) → `wa_id` would be a privacy id, not a phone; translator **shall**
   use the resolved `senderPhone` when available, else mark the contact unresolved rather than emit a
   lid as a phone.
3. Duplicate delivery of the same message id → idempotency already keys on `waMessageId @unique`; the
   translator must preserve the stable id.
4. History backfill (`onHistoryMessages`) **shall not** be forwarded as live inbound (it would
   mis-fire round-robin assignment); either drop or route to a separate import path.
5. Group message arrives while contract is 1:1 → map to `SYSTEM` or drop; never create a 1:1
   conversation from a group JID.

---

# 5. Outbound Send Path

**Context.** Given the only outbound the contract exposes today is `sendText`
([messages.service.ts:45-51](../../src/messages/messages.service.ts#L45-L51)) and given WhatsApp
enforces pacing/anti-abuse far more aggressively on unofficial clients (OpenWA: "a few messages per
minute per session is sustainable; thousands in an hour is not"), the send path must be correct for
text now and designed so media/reply/receipts slot in when the contract grows — without ever
pretending to send an HSM template.

**Purpose.** Define text send, the forward-looking media/reply/receipt/typing mapping, delivery-status
callbacks, and the pacing/size rules the provider enforces.

```
 sendText(req) ─▶ resolve session(externalId,key) ─▶ POST {GW}/sessions/{sid}/send {to,text}
      │                                                   │
      │                                           202 {messageId}
      ▼                                                   ▼
 return {waMessageId}                     later: onMessageAck → statuses[] webhook (Ch.4)
```

Requirements:

1. `sendText` **shall** POST text to the session's send route and return the gateway message id as
   `waMessageId` (Chapter 1).
2. The provider **shall** apply a **per-session send pacing** guard aligned with the gateway's
   (`SEND_PACING_*`): a conservative per-minute and per-day cap, with a warm-up ramp for newly linked
   numbers; bulk/broadcast is **not** offered through this provider.
3. Media send (when the contract adds it) **shall** enforce a **size cap** before upload and **shall**
   surface a typed `MediaTooLargeError` rather than relying on a gateway/WhatsApp rejection; size
   limits follow WhatsApp's per-type limits.
4. Reply/quote (when added) **shall** map to the gateway's `quotedMessageId`; the provider **shall**
   tolerate the Baileys constraint that only a locally-persisted message can be quoted (fall back to a
   plain send if the quoted id is unknown).
5. Read receipts and typing indicators (when added) **shall** be best-effort and **shall never** block
   or fail a send; typing simulation is on by default in OpenWA and acceptable.
6. Delivery-status callbacks **shall** flow only through the Chapter 4 translation into `statuses[]`;
   the provider **shall not** invent a synchronous delivery result from the send response.
7. Template/HSM sends **shall** be rejected (`TemplateUnsupportedError`) at the provider boundary.

**Validation.**
- Send test: text send returns an id; a forced gateway 429 produces a typed rate-limit error and the
  message row stays `PENDING`/retriable, not `FAILED`-terminal.
- Pacing test: exceeding the per-session cap defers/queues rather than firing; verified against the
  gateway's own counters.
- Status test: a sent message transitions PENDING→SENT→DELIVERED→READ via translated acks.

**Edge Cases.**
1. Recipient is not on WhatsApp → gateway reports failure; provider maps to `FAILED` with reason.
2. Send to a number whose session is `DISCONNECTED` → fail fast with "not connected", do not enqueue
   indefinitely.
3. Duplicate send (retry after a timeout where the first actually sent) → risk of double-send;
   provider **shall** carry an idempotency key where the gateway supports it, else document the window.
4. Oversized media → rejected pre-upload (requirement 3), never silently truncated.
5. Pacing breaker trips mid-campaign → remaining sends defer and the operator is alerted; no silent
   drop.

---

# 6. Deployment & Scaling

**Context.** Given ~100 numbers, per-tenant blast radius, Baileys default (~30–80 MB/session) with
wwebjs opt-in (~300–500 MB/session via Chromium), and sessions being long-lived stateful sockets,
the gateway must run as its own tier so an API deploy never drops sessions, and must shard by number
count rather than by request load.

**Purpose.** Define process topology, RAM budgeting, and the sharding strategy past a single node.

```
            Unibox API (EC2, stateless, autoscale)
                     │ HTTP (send) + inbound webhooks
                     ▼
   ┌─────────────────────────────────────────────┐
   │ Gateway node #1 (2 vCPU / 8 GB)              │   ~100 baileys sessions ≈ 3–8 GB
   │  OpenWA + session registry → RDS auth state  │   + ≤ N wwebjs (reserved, capped)
   │  warm standby ready to resume from auth store│
   └─────────────────────────────────────────────┘
   Scale-out (future, > few hundred numbers):
   number → shard = hash(whatsAppNumber.id) % nodes ; auth state in shared RDS → re-home on failure
```

Requirements:

1. The gateway **shall** run on its own instance(s), not on the Unibox API host; an API deploy
   **shall not** restart gateway sessions.
2. Capacity planning **shall** budget Baileys at ~80 MB/session upper bound and wwebjs at ~500
   MB/session, and **shall** cap the number of wwebjs sessions per node accordingly **when wwebjs is
   enabled** (reserved; day one is Baileys only).
3. Session→node assignment **shall** be deterministic (hashed on `whatsAppNumber.id`) so inbound
   webhooks and sends address the right node, and **shall** be re-homable because auth state lives in
   shared **RDS** (Chapter 2).
4. A single node with a warm standby **shall** be the initial topology for ~100 numbers; a node pool
   is introduced only past a few hundred numbers.
5. The gateway's Docker socket proxy **shall** be disabled unless built-in datastore orchestration is
   used (blast-radius note, Chapter 3).
6. Monitoring **shall** track per-node session count, RAM, reconnect rate, and ban/force-logout rate
   as first-class metrics.

**Validation.**
- Load test: 100 simulated Baileys sessions on one node stay within RAM budget and READY.
- Failover test: kill node #1; standby resumes all sessions from auth store within target RTO without
  QR scans.
- Deploy-isolation test: redeploy the API tier; gateway session count is unchanged.

**Edge Cases.**
1. wwebjs opt-ins exceed node RAM → new wwebjs links are refused with a capacity error, not OOM.
2. Clock skew between nodes corrupts pacing counters → counters **shall** be centralized or
   node-pinned with the session.
3. Node reschedule races a reconnect → the per-number lock (Chapter 2) prevents two live sockets.
4. Chromium zombie processes on a wwebjs node → `forceDestroy` per session; never process-wide pkill.

---

# 7. Failure Modes & Recovery

**Context.** Given unofficial sessions fail in ways Meta/360dialog never do — WhatsApp force-logout, a
ToS/account restriction, a library crash, Chromium wedging — and given DB/webhook outages affect both
paths, the design must classify each failure and define a recovery that does not amplify it (e.g. a
pairing-code retry that revokes a healthy device).

**Purpose.** Enumerate failure modes, their detection signal, and the required recovery.

```
 force-logout (remote) ─ onCredentialTeardownStarted/logout ─▶ mark number LOGGED_OUT, alert tenant, require re-link
 account restriction   ─ onAccountRestriction(kind,code)     ─▶ mark RESTRICTED, surface kind; reachout_timelock vs tos_block differ
 library/engine crash  ─ onError(FAILED)                     ─▶ restart session from auth store; bounded stuck-auth recovery
 DB disconnect         ─ Prisma error                        ─▶ queue webhook jobs (BullMQ retains), never drop inbound
 webhook endpoint down ─ gateway delivery retries            ─▶ at-least-once; idempotency on waMessageId
```

Requirements:

1. A WhatsApp force-logout **shall** move the number to a `LOGGED_OUT` state, alert the owning tenant,
   and require an explicit re-link; the backend **shall not** auto-request a new pairing code (revoke
   hazard).
2. `onAccountRestriction` **shall** be surfaced with its `kind` and verbatim `code`; a
   `reachout_timelock` (new-chat block, account still live) **shall** be distinguished from a
   `tos_block`/`proxy_block` (connection refused) and only the latter deactivates sends.
3. A ban/restriction **shall** be scoped to the affected `WhatsAppNumber` only (per-tenant blast
   radius); no other tenant's sessions are touched.
4. An engine crash/`FAILED` **shall** trigger a bounded restart from externalized auth state; the
   stuck-auth recovery budget (OpenWA `claimStuckAuthRecovery`) **shall** be honored — after it is
   spent, fail terminally and alert rather than loop wiping credentials.
5. On DB disconnect, inbound **shall** remain queued (BullMQ) and **shall not** be acknowledged as
   processed until written; the webhook queue is the durability boundary.
6. Webhook delivery **shall** be at-least-once with idempotency on `waMessageId @unique`; a down
   Unibox endpoint **shall** cause gateway-side retry, not data loss.
7. Every state transition in this chapter **shall** be observable (metric + audit log) so bans are
   trended, not just logged.

**Validation.**
- Chaos test: simulate remote logout; number becomes `LOGGED_OUT`, tenant alerted, no auto-pairing.
- Restriction test: inject each `AccountRestriction.kind`; `reachout_timelock` keeps existing chats
  working, `tos_block` deactivates sends.
- Durability test: drop the DB mid-inbound; jobs retry and no message is lost or double-written.

**Edge Cases.**
1. Force-logout during an in-flight send → send fails cleanly; row retriable after re-link, not stuck
   SENT.
2. Restriction lifts (`onAccountRestriction(null)`) → number auto-reactivates only if it reaches READY
   again (connection-scoped kinds self-disprove).
3. Repeated crash-loop → stuck-auth budget spent → terminal FAILED + page, no infinite credential
   wipe.
4. Gateway up but WhatsApp Web protocol version broke all sessions → mass `FAILED`; detected by the
   fleet-wide ready-rate metric; this is the single-maintainer risk made operational.
5. Webhook replay storm after endpoint recovery → idempotency + queue backpressure absorb it.

---

# 8. Migration & Rollback

**Context.** Given the provider is selected per `WhatsAppNumber.provider`
([schema.prisma:131](../../prisma/schema.prisma#L131)) and the whole app can be re-pointed via
`WHATSAPP_PROVIDER` for new numbers (README), a new value can be introduced and cut over one number at
a time, dual-run observed, and rolled back per number without a global switch — provided the enum,
routing, and webhook-verify additions land together.

**Purpose.** Define the enum/schema change, per-number cutover, dual-run observability, and the
rollback path.

```
 1. add enum value UNOFFICIAL (+ nullable engine hint)     prisma migrate (additive, no backfill)
 2. register UnofficialProvider in module + providers map  (Ch.1)
 3. add gateway HMAC branch to verifyWebhookSignature      (Ch.4)
 4. link a pilot number as UNOFFICIAL (one tenant)         QR/pair → READY
 5. dual-run: observe send success, ack latency, ban rate  vs a META control number
 6. widen rollout per number; rollback = flip provider back + re-link on official creds
```

Requirements:

1. The migration **shall** add `UNOFFICIAL` to the `WhatsAppProvider` enum
   ([schema.prisma:19-22](../../prisma/schema.prisma#L19-L22)) as an **additive, non-breaking** change
   with no backfill; existing rows stay `META`/`THREESIXTYDIALOG`.
2. A **nullable `engine` column** **shall** be added to `WhatsAppNumber`: `engine VARCHAR(32) NULL`
   (Prisma `engine String? @db.VarChar(32)`). Allowed values: `BAILEYS`, `WWEBJS` (**reserved — not
   used day one**), and `NULL` meaning "provider default" (resolved by the gateway's env default, which
   is Baileys day one). The column is additive and backfill-free; existing rows are `NULL`. Day-one
   writes set `BAILEYS` or leave `NULL`; `WWEBJS` is accepted by the schema but not provisioned until
   the wwebjs tier is enabled (Chapter 6).
3. `verifyWebhookSignature` **shall** gain a gateway branch that validates an HMAC over the raw body
   with a gateway shared secret, replacing the current accept-all fallback for non-Meta sources
   ([whatsapp.service.ts:43-52](../../src/whatsapp/whatsapp.service.ts#L43-L52)); this is a
   prerequisite, not optional.
4. Cutover **shall** be per-number: linking a number as `UNOFFICIAL` **shall not** affect any other
   number, and `WHATSAPP_PROVIDER` default **shall not** be flipped to unofficial globally.
5. Dual-run observability **shall** compare, per number, send success rate, ack latency, inbound
   parity, and ban/force-logout rate against official control numbers for a defined soak period before
   widening.
6. Rollback **shall** be: set the number's `provider` back to `META`/`THREESIXTYDIALOG`, restore its
   official credentials, and re-link; the unofficial session is logged out and its auth state purged.
   No schema rollback is required (the enum value stays, unused).
7. The Evolution-API notice obligation does **not** apply (OpenWA is MIT); if the runner-up is ever
   adopted instead, a "Powered by Evolution API" notice becomes a release requirement.

**Validation.**
- Migration test: `prisma migrate` applies additively; existing rows and sends are unaffected.
- Cutover test: one number on `UNOFFICIAL` while all others stay official; no cross-impact.
- Rollback drill: flip a pilot number back to `META`, re-link, confirm sends/inbound resume on
  official creds and the unofficial session is purged.

**Edge Cases.**
1. Enum value added but provider not registered → `WhatsAppService.providers[UNOFFICIAL]` is undefined
   and `sendText` throws; the implementing PR **shall** land enum + registration together.
2. A row left `UNOFFICIAL` with no `externalId` after a failed link → sends fail fast (Chapter 1
   edge 3); a cleanup job reconciles orphaned rows.
3. Rolling back a number mid-conversation → in-flight unofficial sends settle or fail retriable before
   the provider flip; conversation history is preserved (same tables).
4. Gateway secret rotation → webhook HMAC validation must accept old+new secret during the rotation
   window to avoid dropping inbound.
