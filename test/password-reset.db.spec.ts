import { PrismaClient } from '@prisma/client';
import * as argon2 from 'argon2';
import { PasswordResetService } from 'src/auth/password-reset.service';
import { databaseSuite, testDatabaseUrl } from './test-database';

const IP = '203.0.113.7';

databaseSuite('forgot password on a real database', () => {
  let db: PrismaClient;
  let email: string;
  const mail = { enabled: true, send: jest.fn() };
  const queue = { add: jest.fn() };
  const limits = { hit: jest.fn(), clear: jest.fn(), remember: jest.fn() };
  const sessions = { revoke: jest.fn() };
  let resets: PasswordResetService;

  const user = () => db.user.findUniqueOrThrow({ where: { email } });
  const newLink = async (): Promise<string> => {
    await resets.sendLink(email);
    return new URL(mail.send.mock.lastCall[0].button.url).searchParams.get('token')!;
  };

  beforeAll(() => {
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    resets = new PasswordResetService(
      db as never,
      limits as never,
      sessions as never,
      mail as never,
      { get: () => 'https://app.test' } as never,
      queue as never,
    );
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    mail.enabled = true;
    email = `reset-${Date.now()}-${Math.random()}@example.test`;
    await db.user.create({ data: { email, name: 'R', passwordHash: await argon2.hash('old'), refreshTokenHash: 'r' } });
  });
  afterEach(() => db.user.delete({ where: { email } }));
  afterAll(() => db.$disconnect());

  it('does exactly the same for an email with and without an account', async () => {
    await resets.request(email.toUpperCase(), IP);
    await resets.request('nobody@example.test', IP);
    expect(queue.add.mock.calls).toEqual([
      ['mail', { kind: 'password-reset', email }],
      ['mail', { kind: 'password-reset', email: 'nobody@example.test' }],
    ]);
    await resets.sendLink('nobody@example.test');
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('sends nothing when the limit is reached or mail is off', async () => {
    limits.hit.mockRejectedValueOnce(new Error('429'));
    await expect(resets.request(email, IP)).rejects.toThrow('429');
    mail.enabled = false;
    await expect(resets.request(email, IP)).rejects.toThrow('not available');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('changes the password once, ends every session and says so by mail', async () => {
    const token = await newLink();
    expect((await user()).resetTokenHash).not.toContain(token);
    expect(await resets.preview(token)).toEqual({ email });

    // Two requests at once: only one may win.
    const tries = await Promise.allSettled([
      resets.reset({ token, password: 'first-new' }, IP),
      resets.reset({ token, password: 'second-new' }, IP),
    ]);
    expect(tries.map((t) => t.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = tries[0].status === 'fulfilled' ? 'first-new' : 'second-new';
    const after = await user();
    expect(await argon2.verify(after.passwordHash, winner)).toBe(true);
    expect(after).toMatchObject({ resetTokenHash: null, refreshTokenHash: null, passwordChangedAt: expect.any(Date) });

    await expect(resets.reset({ token, password: 'third-new' }, IP)).rejects.toThrow('already used');
    await expect(resets.preview(token)).rejects.toThrow('already used');
    expect(sessions.revoke).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith('mail', { kind: 'password-changed', email });
  });

  it('refuses a replaced, an expired and a made-up link', async () => {
    const first = await newLink();
    const second = await newLink();
    await expect(resets.preview(first)).rejects.toThrow('replaced');
    await db.user.update({ where: { email }, data: { resetExpiresAt: new Date(Date.now() - 1) } });
    await expect(resets.reset({ token: second, password: 'new-password' }, IP)).rejects.toThrow('older than an hour');
    for (const token of ['', 'x', 'null']) await expect(resets.preview(token)).rejects.toThrow();
    expect(await argon2.verify((await user()).passwordHash, 'old')).toBe(true);
  });
});
