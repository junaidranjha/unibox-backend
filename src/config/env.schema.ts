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

  CORS_ORIGINS: z.string().default('http://localhost:3000'),
});

export type Env = z.infer<typeof envSchema>;
