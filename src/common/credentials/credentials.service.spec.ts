import { CredentialsService } from './credentials.service';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const withKeys = (keys: string) => new CredentialsService({ get: () => keys } as never);

describe('CredentialsService', () => {
  it('stores a token unreadable and different each time, and reads it back', () => {
    const service = withKeys(A);
    const stored = service.encrypt('EAAG-töken');
    expect(stored).not.toContain('EAAG');
    expect(stored).not.toBe(service.encrypt('EAAG-töken'));
    expect(stored.startsWith(service.currentPrefix!)).toBe(true);
    expect(service.decrypt(stored)).toBe('EAAG-töken');
    expect(service.decrypt(service.encrypt(''))).toBe('');
  });

  it('reads tokens saved before encryption', () => {
    expect(withKeys(A).decrypt('plain-token')).toBe('plain-token');
  });

  it('reads old tokens during a key rotation, and writes with the new key', () => {
    const old = withKeys(A).encrypt('token');
    const rotating = withKeys(`${B},${A}`);
    expect(rotating.decrypt(old)).toBe('token');
    expect(withKeys(B).decrypt(rotating.encrypt('token'))).toBe('token');
  });

  it('refuses a missing key and a changed value', () => {
    const stored = withKeys(A).encrypt('token');
    expect(() => withKeys(B).decrypt(stored)).toThrow(/TOKEN_ENCRYPTION_KEY/);
    expect(() => withKeys('').decrypt(stored)).toThrow(/TOKEN_ENCRYPTION_KEY/);
    const flipped = stored.slice(0, -2) + (stored.endsWith('AA') ? 'BB' : 'AA');
    expect(() => withKeys(A).decrypt(flipped)).toThrow();
    expect(() => withKeys(A).decrypt(stored.slice(0, 30))).toThrow();
  });

  it('leaves tokens as they are without a key', () => {
    expect(withKeys('').encrypt('token')).toBe('token');
    expect(withKeys('').currentPrefix).toBeNull();
  });
});
