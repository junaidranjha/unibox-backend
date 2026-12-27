import { z } from 'zod';
import { APP_NAME } from 'src/common/brand';

/** Matches the gateway's own minimum; it refuses to register a webhook with a shorter secret. */
const MIN_WEBHOOK_SECRET_LENGTH = 16;

/** Split a comma-separated secret setting. The first entry is the current secret. */
export function parseSecretList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Part of every secret in .env.example, which is public. */
const EXAMPLE_SECRET = 'change_me';
const MIN_PRODUCTION_SECRET_LENGTH = 32;

/** Optional comma-separated secrets, so an old and a new one both work during a rotation. */
const webhookSecretList = z
  .string()
  .optional()
  .default('')
  .refine((v) => parseSecretList(v).every((s) => s.length >= MIN_WEBHOOK_SECRET_LENGTH), {
    message: `each comma-separated secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`,
  });

const LOCAL_SENDER = `${APP_NAME} <no-reply@localhost>`;

const envFields = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  APP_URL: z.string().url().default('http://localhost:4000'),
  // Base of the links in mails and invites.
  FRONTEND_URL: z
    .string()
    .url()
    .default('http://localhost:3000')
    .transform((v) => v.replace(/\/+$/, '')),
  // How many proxies (load balancer, nginx) stand in front of this server. Limits on sign-in count per
  // client address: too low counts everybody as one client, too high lets a client invent its address.
  // Production must say it, also when it is 0; elsewhere empty means 0.
  TRUST_PROXY: z
    .string()
    .regex(/^\d*$/, 'must be a whole number')
    .default('')
    .transform((v) => (v === '' ? null : Number(v))),

  DATABASE_URL: z.string().min(1),

  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().positive().default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),

  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_SECRET: z.string().min(16),
  JWT_REFRESH_TTL: z.string().default('7d'),

  // Encrypts the WhatsApp tokens in the database: 64 hex characters (openssl rand -hex 32). Required in
  // production. Losing it means connecting every number again. Comma-separated to rotate: stop the
  // backend, start it with "new,old", and drop the old key once the log shows no token that failed.
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .optional()
    .default('')
    .refine((v) => parseSecretList(v).every((k) => /^[0-9a-f]{64}$/i.test(k)), {
      message: 'each comma-separated key must be 64 hex characters (openssl rand -hex 32)',
    }),

  // Default provider for newly connected numbers and the primary "Connect"
  // button in the UI. Each number also stores its own provider, so you can mix
  // Meta and 360dialog — this only sets the default. Flip to 'meta' to switch
  // the whole app back to direct Facebook/Meta onboarding.
  WHATSAPP_PROVIDER: z.enum(['meta', '360dialog']).default('meta'),

  META_GRAPH_API_URL: z.string().url().default('https://graph.facebook.com/v26.0'),
  META_APP_ID: z.string().optional().default(''),
  // Verifies Meta webhooks (X-Hub-Signature-256). Outside production, leaving it empty also makes
  // Meta sends return a fake id. In production sends are always real and need only the number's token.
  META_APP_SECRET: z.string().optional().default(''),
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(1),

  // Whether numbers can be added with IDs and a token from Meta. That only works for businesses that Meta
  // gave access to our app. Numbers added this way keep working when it is switched off, and can still be
  // connected again.
  META_DETAILS_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('true')
    .transform((v) => v === 'true'),

  // Embedded Signup is Meta's OAuth-style flow for connecting a customer's
  // WhatsApp Business number without manual token handling. Requires App
  // Review approval before it can be enabled.
  EMBEDDED_SIGNUP_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // Connect a number that stays in the WhatsApp Business app on a phone (Meta calls it Coexistence).
  // Also goes through Embedded Signup, but has its own switch. Off until Meta has approved the app.
  // Numbers already connected keep working when it is switched off again.
  COEXISTENCE_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // Messages that Meta approves first, for customers who wrote more than 24 hours ago. Off until proven with
  // Meta's test number, and until people can also send them. Switching it off again deletes nothing.
  APPROVED_MESSAGES_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // Answer one message of a customer, and react to messages, from official numbers. Off until proven with Meta's
  // test number. What customers and phones do is shown either way.
  REPLY_TOOLS_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // Customers who hide their phone number, and asking them for it. Off until proven with Meta's test number: then
  // messages of somebody we have no chat with are set aside, and appear when it is switched on.
  HIDDEN_NUMBERS_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // ---------- 360dialog (BSP alternative to direct Meta onboarding) ----------
  THREESIXTY_API_BASE: z.string().url().default('https://waba-v2.360dialog.io'),
  THREESIXTY_HUB_BASE: z.string().url().default('https://hub.360dialog.com'),
  THREESIXTY_PARTNER_ID: z.string().optional().default(''),
  THREESIXTY_PARTNER_USERNAME: z.string().optional().default(''),
  THREESIXTY_PARTNER_PASSWORD: z.string().optional().default(''),
  // Shared secret(s) 360dialog must send back in the X-Unibox-Webhook-Secret header, because it does
  // not sign webhooks. Comma-separated during a rotation; the first one is registered on new channels.
  THREESIXTY_WEBHOOK_SECRET: webhookSecretList,
  THREESIXTY_ONBOARDING_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // ---------- Unofficial self-hosted gateway (OpenWA; Baileys/wwebjs) ----------
  // Master switch for QR-linked numbers, off by default. They automate WhatsApp through an unofficial
  // client, which breaks WhatsApp's terms, and WhatsApp can ban the customer's number without warning.
  // The gateway URL and stub flag below do nothing while this is false. Disconnecting and deleting
  // existing QR numbers always works.
  UNOFFICIAL_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  // Base URL of the OpenWA gateway tier including its /api prefix, e.g. http://wa-gateway:2785/api.
  // Empty => sends return a fake id so local dev works offline; in production they fail instead.
  UNOFFICIAL_GATEWAY_URL: z.string().optional().default(''),
  // Operator-role API key ingeniousTrio uses to manage gateway sessions (create/start/qr/pairing/logout)
  // and to send. Stored per-number in accessToken at connect time. Day one this is one shared key;
  // per-session scoped keys are the Chapter 3 hardening follow-up.
  UNOFFICIAL_GATEWAY_API_KEY: z.string().optional().default(''),
  // HMAC-SHA256 secret(s) the gateway signs inbound webhooks with (header: X-OpenWA-Signature).
  // Comma-separated during a rotation; the first one is registered on new sessions. Empty => gateway
  // webhooks are rejected in production and accepted unsigned elsewhere.
  UNOFFICIAL_GATEWAY_WEBHOOK_SECRET: webhookSecretList,
  // URL the OpenWA gateway should POST events to, as reachable FROM the gateway container.
  // In Docker that's http://backend:4000/webhooks/unofficial; in a local-process setup that's
  // http://host.docker.internal:4000/... Set this and the backend will auto-register a webhook
  // against every new unofficial session.
  UNOFFICIAL_GATEWAY_INBOUND_URL: z.string().optional().default(''),
  // How many messages to pull per chat when backfilling history from the gateway. Raise for deeper
  // history (whatsapp-web.js supports up to 2000); higher = slower sync.
  UNOFFICIAL_HISTORY_MESSAGES_PER_CHAT: z.coerce.number().int().positive().default(200),
  // Where downloaded chat media (images/video/audio/docs) is stored and served from under /media.
  MEDIA_STORAGE_DIR: z.string().default('/app/media'),
  // Set to keep those files in this private S3 bucket instead, under media/. AWS_REGION is then needed
  // too. The access rights come from the server's role or the usual AWS_* variables.
  MEDIA_S3_BUCKET: z.string().optional().default(''),
  // Dev-only: run the unofficial connect flow WITHOUT a real gateway — serves a placeholder QR and
  // flips to "ready" after a few polls so the QR UI can be exercised locally. Ignored in production.
  UNOFFICIAL_GATEWAY_STUB: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // Outgoing mail. Without a host, "Forgot password?" is off in production; elsewhere mails are
  // written to the log.
  SMTP_HOST: z.string().optional().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASSWORD: z.string().optional().default(''),
  MAIL_FROM: z.string().default(LOCAL_SENDER),

  // Emails to owners and admins about numbers that stopped working. Off until launch. Needs SMTP_HOST in
  // production, and each person first confirms their address.
  ALERT_EMAILS_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  // Welcome and away messages of official numbers without a phone app. Off: nothing is sent by itself, and the
  // settings for it are hidden. Working hours stay.
  AUTO_MESSAGES_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),

  // Whether anybody can create a workspace. Off until launch; people who were invited can always join. Before
  // it goes on, the page needs the Terms and the Privacy policy, and we must store who agreed to them.
  PUBLIC_SIGNUP_ENABLED: z
    .union([z.literal('true'), z.literal('false')])
    .default('false')
    .transform((v) => v === 'true'),
  // Where people ask for early access while sign-up is closed. Empty: there is no button for it.
  // Change it when the website moves to the main address.
  EARLY_ACCESS_URL: z
    .string()
    .trim()
    .default('https://new.ingenioustrio.com/#early')
    .refine((v) => v === '' || /^https?:\/\//i.test(v), { message: 'must be a web address, or empty' }),

  CORS_ORIGINS: z.string().default('http://localhost:3000'),
});

/** Mistakes that only matter where real customers are. */
export const envSchema = envFields.superRefine((env, ctx) => {
  if (env.NODE_ENV !== 'production') return;
  const problem = (key: keyof typeof env, message: string): void =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message });

  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const) {
    if (env[key].includes(EXAMPLE_SECRET)) problem(key, 'is the public example value');
    else if (env[key].length < MIN_PRODUCTION_SECRET_LENGTH) {
      problem(key, `must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`);
    }
  }
  if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
    problem('JWT_REFRESH_SECRET', 'must differ from JWT_ACCESS_SECRET');
  }
  if (env.TRUST_PROXY === null) {
    problem('TRUST_PROXY', 'set the number of proxies in front of the backend, 0 if there is none');
  }
  if (!parseSecretList(env.TOKEN_ENCRYPTION_KEY).length) {
    problem('TOKEN_ENCRYPTION_KEY', 'is required in production (openssl rand -hex 32)');
  }
  if (!/^https:\/\/(?!localhost\b|127\.)/i.test(env.FRONTEND_URL)) {
    problem('FRONTEND_URL', 'must be the public https address of the web app in production');
  }
  if (env.SMTP_HOST && env.MAIL_FROM === LOCAL_SENDER) {
    problem('MAIL_FROM', 'is required in production when SMTP_HOST is set');
  }
});

export type Env = z.infer<typeof envSchema>;
