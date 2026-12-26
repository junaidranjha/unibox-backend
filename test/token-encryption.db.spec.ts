import { PrismaClient } from '@prisma/client';
import { CredentialsService } from 'src/common/credentials/credentials.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';

/** On a real PostgreSQL. Skipped unless TEST_DATABASE_URL is set; see chat-rules.db.spec.ts. */
const url = process.env.TEST_DATABASE_URL;
if (url && !/\/[^/?]*test[^/?]*(\?|$)/.test(url)) {
  throw new Error('TEST_DATABASE_URL must name a test database');
}
const suite = url ? describe : describe.skip;

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

suite('saved tokens on a real database', () => {
  let db: PrismaClient;
  let organizationId: string;
  const withKeys = (keys: string) => {
    const credentials = new CredentialsService({ get: () => keys } as never);
    const live = { emitNumberUpdated: jest.fn() };
    return { credentials, numbers: new WhatsAppNumbersService(db as never, live as never, credentials, {} as never, {} as never) };
  };
  const stored = async (id: string) =>
    (await db.whatsAppNumber.findUniqueOrThrow({ where: { id } })).accessToken;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } });
    const slug = `tokens-${Date.now()}-${Math.random()}`;
    organizationId = (await db.organization.create({ data: { name: slug, slug } })).id;
  });
  afterAll(async () => {
    await db.organization.delete({ where: { id: organizationId } });
    await db.$disconnect();
  });

  it('encrypts older tokens at start, moves them to a new key, and never damages them', async () => {
    const { id } = await withKeys('').numbers.create(organizationId, {
      phoneNumberId: `p-${Math.random()}`,
      displayPhone: '+10000000000',
      displayName: 'N',
      accessToken: 'secret-token',
    });
    expect(await stored(id)).toBe('secret-token');

    const first = withKeys(A);
    await first.numbers.onApplicationBootstrap();
    const encrypted = await stored(id);
    expect(encrypted).not.toContain('secret-token');
    expect(first.credentials.decrypt(encrypted)).toBe('secret-token');

    await first.numbers.onApplicationBootstrap(); // nothing left to do
    expect(await stored(id)).toBe(encrypted);

    await withKeys(B).numbers.onApplicationBootstrap(); // the old key is missing
    expect(await stored(id)).toBe(encrypted);

    await withKeys(`${B},${A}`).numbers.onApplicationBootstrap();
    expect(withKeys(B).credentials.decrypt(await stored(id))).toBe('secret-token');
  });
});
