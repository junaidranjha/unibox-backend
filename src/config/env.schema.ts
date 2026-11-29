import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  APP_URL: z.string().url().default('http://localhost:4000'),
  FRONTEND_URL: z.string().url().default('http://localhost:3000'),

  DATABASE_URL: z.string().min(1),

  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().positive().default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),

  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_SECRET: z.string().min(16),
  JWT_REFRESH_TTL: z.string().default('7d'),

  // Default provider for newly connected numbers and the primary "Connect"
  // button in the UI. Each number also stores its own provider, so you can mix
  // Meta and 360dialog — this only sets the default. Flip to 'meta' to switch
  // the whole app back to direct Facebook/Meta onboarding.
  WHATSAPP_PROVIDER: z.enum(['meta', '360dialog']).default('meta'),

  META_GRAPH_API_URL: z.string().url().default('https://graph.facebook.com/v20.0'),
  META_APP_ID: z.string().optional().default(''),
  META_APP_SECRET: z.string().optional().default(''),
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(1),

  // Embedded Signup is Meta's OAuth-style flow for connecting a customer's
  // WhatsApp Business number without manual token handling. Requires App
  // Review approval before it can be enabled.
  EMBEDDED_SIGNUP_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // ---------- 360dialog (BSP alternative to direct Meta onboarding) ----------
  THREESIXTY_API_BASE: z.string().url().default('https://waba-v2.360dialog.io'),
  THREESIXTY_HUB_BASE: z.string().url().default('https://hub.360dialog.com'),
  THREESIXTY_PARTNER_ID: z.string().optional().default(''),
  THREESIXTY_PARTNER_USERNAME: z.string().optional().default(''),
  THREESIXTY_PARTNER_PASSWORD: z.string().optional().default(''),
  THREESIXTY_ONBOARDING_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // ---------- Unofficial self-hosted gateway (OpenWA; Baileys/wwebjs) ----------
  // Base URL of the OpenWA gateway tier, e.g. http://wa-gateway.internal:3000. Empty => stub mode:
  // UnofficialProvider returns a fake message id so local dev works offline (mirrors the Meta stub).
  UNOFFICIAL_GATEWAY_URL: z.string().optional().default(''),
  // Operator-role API key Unibox uses to manage gateway sessions (create/start/qr/pairing/logout)
  // and to send. Stored per-number in accessToken at connect time. Day one this is one shared key;
  // per-session scoped keys are the Chapter 3 hardening follow-up.
  UNOFFICIAL_GATEWAY_API_KEY: z.string().optional().default(''),
  // HMAC-SHA256 secret(s) the gateway signs inbound webhooks with (header: x-unibox-gateway-signature).
  // Comma-separated to accept multiple during a rotation window; empty => gateway webhooks are rejected.
  UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: z.string().optional().default(''),
  // URL the OpenWA gateway should POST events to, as reachable FROM the gateway container.
  // In Docker that's http://backend:4000/webhooks/unofficial; in a local-process setup that's
  // http://host.docker.internal:4000/... Set this and the backend will auto-register a webhook
  // against every new unofficial session.
  UNOFFICIAL_GATEWAY_INBOUND_URL: z.string().optional().default(''),
  // Dev-only: run the unofficial connect flow WITHOUT a real gateway — serves a placeholder QR and
  // flips to "ready" after a few polls so the QR UI can be exercised locally. Never enable in prod.
  UNOFFICIAL_GATEWAY_STUB: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // ---------- Chapter 9 historical chat & message sync ----------
  // Master switch. When false, the WebhookProcessor still updates sessionStatus on READY but does not
  // enqueue a backfill; use for emergency stop without redeploying. Default on.
  UNOFFICIAL_HISTORY_SYNC_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('true')
    .transform((v) => v === 'true'),
  // Per-chat page size the worker asks the gateway for; the gateway responds oldest-first with
  // up to this many messages per chat (Baileys typically has ~90d / up to 6mo of synced history).
  BAILEYS_HISTORY_PAGE_SIZE: z.coerce.number().int().positive().max(5000).default(500),
  // Batch size for the import-side createMany. Keep under ~1000 so a single transaction stays small.
  HISTORY_INSERT_BATCH_SIZE: z.coerce.number().int().positive().max(2000).default(500),
  // Chats processed per second — a soft RDS write-rate cap. 2 chats/s * 500 messages/chat = 1k rows/s
  // headroom, well within an r6g.large's WAL budget. Lower for very small RDS instances.
  HISTORY_RPS: z.coerce.number().positive().max(100).default(2),
  // Concurrency of the history-sync worker. Each job is one number; 3 means up to 3 orgs/numbers
  // backfill in parallel. Not a per-number limit — one number is always one job.
  HISTORY_SYNC_CONCURRENCY: z.coerce.number().int().positive().max(20).default(3),

  CORS_ORIGINS: z.string().default('http://localhost:3000'),
});

export type Env = z.infer<typeof envSchema>;
