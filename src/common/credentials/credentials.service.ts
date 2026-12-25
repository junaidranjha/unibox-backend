import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { parseSecretList, type Env } from 'src/config/env.schema';

const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

interface Key {
  id: string;
  secret: Buffer;
}

/**
 * Encrypts the WhatsApp tokens kept in the database (AES-256-GCM), so a copy of the database does not
 * give access to anyone's WhatsApp. Stored as `enc:v1:<key id>:<iv, tag and text in base64url>`.
 * Without a key, which only development allows, values are stored as they are.
 */
@Injectable()
export class CredentialsService {
  private readonly keys: Key[]; // the first one encrypts; the others only read, during a rotation

  constructor(config: ConfigService<Env, true>) {
    this.keys = parseSecretList(config.get('TOKEN_ENCRYPTION_KEY', { infer: true })).map((hex) => {
      const secret = Buffer.from(hex, 'hex');
      return { id: createHash('sha256').update(secret).digest('hex').slice(0, 8), secret };
    });
  }

  encrypt(value: string): string {
    const [key] = this.keys;
    if (!key) return value;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key.secret, iv);
    const text = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const packed = Buffer.concat([iv, cipher.getAuthTag(), text]).toString('base64url');
    return `${PREFIX}${key.id}:${packed}`;
  }

  /** Values saved before encryption was added are returned unchanged. */
  decrypt(stored: string): string {
    if (!stored.startsWith(PREFIX)) return stored;
    const [keyId, packed = ''] = stored.slice(PREFIX.length).split(':');
    const key = this.keys.find((k) => k.id === keyId);
    if (!key) throw new Error(`TOKEN_ENCRYPTION_KEY does not include the key ${keyId} this token was saved with`);
    const data = Buffer.from(packed, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key.secret, data.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const text = decipher.update(data.subarray(IV_BYTES + TAG_BYTES));
    return Buffer.concat([text, decipher.final()]).toString('utf8');
  }

  /** What every up-to-date value starts with, or null while there is no key. */
  get currentPrefix(): string | null {
    const [key] = this.keys;
    return key ? `${PREFIX}${key.id}:` : null;
  }
}
