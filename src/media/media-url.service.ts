import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { Env } from 'src/config/env.schema';

/** Prefix of Message.mediaUrl values that name a file in MEDIA_STORAGE_DIR. */
export const STORED_MEDIA_PREFIX = '/media/';

const LIFETIME_S = 6 * 60 * 60;
/** Expiry is rounded down to this step so refetching a chat does not change every media URL. */
const EXPIRY_STEP_S = 15 * 60;

/** Creates and checks the signed links that let img and video tags load private chat media. */
@Injectable()
export class MediaUrlService {
  private readonly key: Buffer;

  constructor(config: ConfigService<Env, true>) {
    // Derive a separate key so a media signature can never be used as, or against, a JWT.
    const secret = config.get('JWT_ACCESS_SECRET', { infer: true });
    this.key = Buffer.from(hkdfSync('sha256', secret, '', 'unibox:media-url:v1', 32));
  }

  /** Signed path for a stored file, relative to the backend origin. Other values pass through. */
  toClientUrl(messageId: string, mediaUrl: string | null): string | null {
    if (!mediaUrl?.startsWith(STORED_MEDIA_PREFIX)) return mediaUrl;
    const latest = Math.floor(Date.now() / 1000) + LIFETIME_S;
    const exp = String(latest - (latest % EXPIRY_STEP_S));
    return `/api/v1/media/${encodeURIComponent(messageId)}?exp=${exp}&sig=${this.sign(messageId, exp)}`;
  }

  /** Seconds the link stays valid, or null when it is expired, malformed or tampered with. */
  verify(messageId: string, exp: unknown, sig: unknown): number | null {
    if (typeof exp !== 'string' || typeof sig !== 'string' || !/^\d{1,12}$/.test(exp)) return null;
    const expected = Buffer.from(this.sign(messageId, exp));
    const actual = Buffer.from(sig);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const remaining = Number(exp) - Math.floor(Date.now() / 1000);
    return remaining > 0 ? remaining : null;
  }

  private sign(messageId: string, exp: string): string {
    return createHmac('sha256', this.key).update(`${messageId}.${exp}`).digest('base64url');
  }
}
