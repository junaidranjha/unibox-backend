# ingeniousTrio Backend

NestJS 10 + Prisma + Postgres + Redis + BullMQ + Socket.IO. Multi-tenant API for the ingeniousTrio
WhatsApp Business inbox.

## Stack

| Area        | Choice                                               |
| ----------- | ---------------------------------------------------- |
| Framework   | NestJS (TypeScript strict mode)                      |
| ORM / DB    | Prisma + PostgreSQL 16                               |
| Queue / Pub | BullMQ on Redis 7                                    |
| Realtime    | Socket.IO (`@nestjs/websockets`)                     |
| Auth        | JWT access + refresh (`@nestjs/jwt`, Passport)       |
| Validation  | `class-validator` + `class-transformer` + Zod (env)  |
| Docs        | Swagger at `/api/docs`, not in production            |
| Logs        | `nestjs-pino`                                        |
| Tests       | Jest                                                 |

## Quick start

```bash
cp .env.example .env
npm install
docker compose up -d          # postgres, redis and a test mailbox (http://localhost:8025)
npm run prisma:migrate        # creates schema
npm run seed                  # demo org + users + conversations
npm run dev                   # http://localhost:4000, docs at /api/docs
```

Seed logins:

| Role  | Email              | Password      |
| ----- | ------------------ | ------------- |
| OWNER | owner@acme.test    | password123   |
| AGENT | agent@acme.test    | password123   |

## Environment variables

See [`.env.example`](./.env.example). All values are validated at boot with Zod — the process
exits with a clear message if anything is missing or malformed.

The Meta Cloud API variables (`META_APP_SECRET`, access tokens on `WhatsAppNumber`) are optional
during local dev. Outside production, an empty `META_APP_SECRET` puts Meta sends in **stub mode**:
they return a fake `wamid.stub.*` id and nothing reaches WhatsApp.

With `NODE_ENV=production` nothing is ever stubbed. Meta sends use the number's own access token, and
a send that cannot be made is stored as `FAILED`. The app still boots with only some providers set up.

Production does not start without `TOKEN_ENCRYPTION_KEY` (encrypts saved WhatsApp tokens),
`TRUST_PROXY` (how many proxies are in front, for the sign-in limits) and two different, real JWT secrets.

Without `SMTP_HOST`, "Forgot password?" is off in production, and elsewhere mails are written to the log.

## Scripts

| Command                | What it does                               |
| ---------------------- | ------------------------------------------ |
| `npm run dev`          | Starts Nest in watch mode                  |
| `npm run build`        | Compiles to `dist/`                        |
| `npm run start:prod`   | Runs the compiled server                   |
| `npm run prisma:migrate` | Creates/applies dev migrations           |
| `npm run prisma:deploy`  | Applies migrations in prod                |
| `npm run prisma:studio`  | Opens Prisma Studio                        |
| `npm run seed`         | Seeds the demo org, users, conversations   |
| `npm run test`         | Runs unit tests                            |

## Multi-tenancy

Every tenant-scoped table carries `organizationId` + an index. The default global `JwtAuthGuard`
loads the user's active membership and attaches `{ userId, organizationId, role }` to the request.
All services filter by `organizationId` and reject cross-org access with a 404 or 403.

Role model: `OWNER` → `ADMIN` → `AGENT`. Owners/admins see everything in the org; agents only see
conversations assigned to them or unassigned conversations on numbers they're on.

## Realtime

Socket.IO handshake accepts the access token via `auth: { token }` (or `Authorization` header).
Clients join `org:<id>` and `user:<id>` rooms. Events: `message.created`, `message.updated`,
`conversation.created`, `conversation.updated`.

## Webhooks

| Path                       | Sender    | Authenticated by                                                      |
| -------------------------- | --------- | --------------------------------------------------------------------- |
| `/webhooks/whatsapp`       | Meta      | `X-Hub-Signature-256`, HMAC with `META_APP_SECRET`                    |
| `/webhooks/whatsapp`       | 360dialog | `X-Unibox-Webhook-Secret` header equal to `THREESIXTY_WEBHOOK_SECRET` |
| `/webhooks/unofficial`     | OpenWA    | `X-OpenWA-Signature`, HMAC with `UNOFFICIAL_GATEWAY_WEBHOOK_SECRET`   |

The same routes also answer under `/v1/webhooks/...`, for callbacks registered before the paths above
worked. An authenticated sender can only affect numbers of its own provider.

Once a route has a secret, unauthenticated requests get a 401. In production they always do, so a
provider without its secret cannot deliver messages. The 360dialog and gateway secrets accept a
comma-separated list for rotation: put the new one first.

360dialog channels connected before `THREESIXTY_WEBHOOK_SECRET` was set must have their webhook set
again with that header.

### Testing locally

With both `META_APP_SECRET` and `THREESIXTY_WEBHOOK_SECRET` empty outside production, unsigned
payloads are accepted with a warning, so you can POST them directly:

```bash
curl -X POST http://localhost:4000/webhooks/whatsapp \
  -H "Content-Type: application/json" \
  --data @test/fixtures/inbound-text.json
```

To receive real callbacks from Meta during development, use ngrok:

```bash
ngrok http 4000
# Then in Meta's app dashboard set the callback URL to:
#   https://<your-ngrok>.ngrok.app/webhooks/whatsapp
# with verify token set to META_WEBHOOK_VERIFY_TOKEN
```

## Embedded Signup (feature-flagged)

ingeniousTrio ships with Meta's Embedded Signup wired in but **off by default**. Flip the two flags
below only after you've completed Meta App Review for `whatsapp_business_management` +
`whatsapp_business_messaging` and configured an Embedded Signup "configuration" in your app.

```env
# unibox-backend/.env
META_APP_ID=1234567890
META_APP_SECRET=...
EMBEDDED_SIGNUP_ENABLED=true

# unibox-frontend/.env.local
NEXT_PUBLIC_META_APP_ID=1234567890
NEXT_PUBLIC_META_CONFIGURATION_ID=... # from Meta → Facebook Login → Configurations
NEXT_PUBLIC_META_GRAPH_API_VERSION=v26.0
```

See the root [README.md](../README.md#setting-up-meta-embedded-signup) for the full step-by-step
to create and configure the Meta app.

## WhatsApp providers (Meta vs 360dialog)

Each `WhatsAppNumber` records a `provider` (`META`, `THREESIXTYDIALOG` or `UNOFFICIAL`), so you can mix
them in one org. `WHATSAPP_PROVIDER` sets the default for new numbers and which "Connect" button is
primary in the UI — flip it to `meta` to switch the whole app back to direct Facebook/Meta.

Sends are routed per-number by [whatsapp.service.ts](src/whatsapp/whatsapp.service.ts) to the
matching provider in `src/whatsapp/providers/`:

- **MetaCloudProvider** — direct Graph API (`Bearer` token).
- **ThreeSixtyDialogProvider** — 360dialog hosted Cloud API (`D360-API-KEY` header). Payloads are
  identical since 360dialog proxies Meta's Cloud API, so inbound webhooks reuse the same processor.
- **UnofficialProvider** — self-hosted OpenWA gateway for QR-linked numbers. **Off by default**
  (`UNOFFICIAL_ENABLED=false`) because WhatsApp can ban numbers connected this way. While off, QR
  numbers cannot be connected, send or receive; existing ones can still be disconnected and deleted.

Sending from a number with `isActive=false` is refused. Messages it receives are still stored.

### 360dialog Integrated Onboarding (OAuth-style)

Enable with:

```env
THREESIXTY_ONBOARDING_ENABLED=true
THREESIXTY_PARTNER_ID=...
THREESIXTY_PARTNER_USERNAME=...
THREESIXTY_PARTNER_PASSWORD=...
THREESIXTY_WEBHOOK_SECRET=...     # openssl rand -hex 32; required in production
```

Flow ([threesixty-dialog-onboarding.service.ts](src/whatsapp-numbers/threesixty-dialog-onboarding.service.ts)):

1. `GET /whatsapp-numbers/360dialog/onboarding-url` returns the hosted hub URL; the UI redirects
   the customer there to sign in and connect their WhatsApp number.
2. 360dialog redirects back to `/numbers/360dialog/callback?channels=["<id>"]`.
3. `POST /whatsapp-numbers/360dialog/connect` uses your **partner** credentials to generate a
   channel API key, read the number's details, point the channel webhook at ingeniousTrio, and persist
   the number as a `THREESIXTYDIALOG` row.

> Some 360dialog Partner API endpoints/field names are version-sensitive. The service marks those
> spots with `TODO` — confirm them against your current Partner Hub docs before going live.

## Project layout

```
src/
├── auth/              signup, login, refresh, invites, JWT strategy
├── common/            guards, decorators, filters, DTOs
├── config/            Zod-validated env module
├── conversations/     list/get, inbound persistence, access helpers
├── messages/          outbound send (uses WhatsAppService)
├── assignments/       conversation assign/unassign + round-robin
├── organizations/     org read/update
├── users/             members, roles, invite management
├── whatsapp/          Meta Cloud API client + webhook signatures
├── whatsapp-numbers/  CRUD + per-user number assignments
├── realtime/          Socket.IO gateway (org/user rooms)
├── webhooks/          Meta inbound controller + BullMQ processor
├── queues/            BullMQ setup
├── prisma/            PrismaService + global module
├── app.module.ts
└── main.ts
```

## Design notes

- `JwtAuthGuard` is applied globally; opt out per-route with `@Public()`.
- `RolesGuard` is applied globally; declare required roles with `@Roles(Role.ADMIN, ...)`.
- Outbound sends create a `PENDING` message immediately, emit it over the socket for
  optimistic UI, call `WhatsAppService`, then flip to `SENT`/`FAILED` and emit again.
- The webhook controllers authenticate the sender (HMACs use the **raw** request body), enqueue the
  payload to BullMQ, and acknowledge in under a request cycle so Meta never retries.
- Round-robin uses "fewest existing assignments among users assigned to this number"; it
  falls back to admins/owners if nobody is on the number.
