import { MessageDirection, PrismaClient, Role } from '@prisma/client';
import * as argon2 from 'argon2';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService, hashToken } from 'src/auth/auth.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { ConversationsService } from 'src/conversations/conversations.service';
import { FileCleanupService } from 'src/media/file-cleanup.service';
import { MediaStorageService } from 'src/media/media-storage.service';
import { OrganizationsService } from 'src/organizations/organizations.service';
import { UsersService } from 'src/users/users.service';
import { WhatsAppNumbersService } from 'src/whatsapp-numbers/whatsapp-numbers.service';
import { databaseSuite, testDatabaseUrl } from './test-database';

const IP = '203.0.113.7';
let serial = 0;
const unique = (name: string): string => `${name}-${Date.now()}-${++serial}`;

databaseSuite('deleting data on a real database', () => {
  let db: PrismaClient;
  let dir: string;
  let files: FileCleanupService;
  let numbers: WhatsAppNumbersService;
  let orgs: OrganizationsService;
  let users: UsersService;
  const auth = { confirmPassword: jest.fn() };
  const phones = { logoutBeforeDelete: jest.fn() };
  const sessions = { revoke: jest.fn() };
  const queue = { add: jest.fn() };
  const live = { emitNumberUpdated: jest.fn(), numberViewers: jest.fn().mockResolvedValue([]) };

  const newOrg = async () => (await db.organization.create({ data: { name: unique('org'), slug: unique('org') } })).id;
  const join_ = async (userId: string, email: string, organizationId: string, role: Role): Promise<AuthenticatedUser> => {
    const { id } = await db.membership.create({ data: { userId, organizationId, role } });
    return { userId, email, organizationId, role, membershipId: id };
  };
  const person = async (organizationId: string, name: string, role: Role = Role.AGENT) => {
    const email = `${unique(name)}@example.test`;
    const user = await db.user.create({ data: { email, name, passwordHash: 'x', avatarUrl: 'https://x.test/a.png' } });
    return join_(user.id, email, organizationId, role);
  };
  const newNumber = async (organizationId: string) =>
    (
      await db.whatsAppNumber.create({
        data: { organizationId, displayName: 'N', displayPhone: '+1', phoneNumberId: unique('p'), accessToken: 't' },
      })
    ).id;
  /** A chat with one message and one stored file. */
  const newChat = async (organizationId: string, whatsappNumberId: string, waId: string, sentByUserId?: string) => {
    const contact = await db.contact.upsert({
      where: { organizationId_waId: { organizationId, waId } },
      create: { organizationId, waId },
      update: {},
    });
    const { id } = await db.conversation.create({ data: { organizationId, whatsappNumberId, contactId: contact.id } });
    const message = await db.message.create({
      data: { organizationId, conversationId: id, direction: MessageDirection.OUTBOUND, text: 'hi', sentByUserId },
    });
    await db.conversation.update({ where: { id }, data: { lastMessageId: message.id } });
    await writeFile(join(dir, `${id}_photo.jpg`), 'x');
    return id;
  };
  const filesOf = async (chat: string) => (await readdir(dir)).filter((f) => f.startsWith(chat)).length;
  const waIds = async (organizationId: string) =>
    (await db.contact.findMany({ where: { organizationId }, orderBy: { waId: 'asc' } })).map((c) => c.waId);

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
    dir = await mkdtemp(join(tmpdir(), 'unibox-media-'));
    const storage = new MediaStorageService({
      get: (name: string) => (name === 'MEDIA_STORAGE_DIR' ? dir : ''),
    } as never);
    files = new FileCleanupService(db as never, storage, queue as never);
    numbers = new WhatsAppNumbersService(db as never, live as never, {} as never, files, {} as never);
    orgs = new OrganizationsService(db as never, auth as never, phones as never, files, sessions as never, { stopAllBeforeDelete: jest.fn() } as never);
    users = new UsersService(db as never, auth as never, {} as never, sessions as never);
  });
  beforeEach(() => jest.clearAllMocks());
  afterAll(async () => {
    await rm(dir, { recursive: true });
    await db.$disconnect();
  });

  it('deletes a number with its chats, files and leftover contacts, and nothing else', async () => {
    const [org, otherOrg] = [await newOrg(), await newOrg()];
    const [gone, kept, foreign] = [await newNumber(org), await newNumber(org), await newNumber(otherOrg)];
    const chat = await newChat(org, gone, '1-only-gone');
    await newChat(org, gone, '2-both');
    const keptChat = await newChat(org, kept, '2-both');
    const foreignChat = await newChat(otherOrg, foreign, '1-only-gone');

    await expect(numbers.remove(org, foreign)).rejects.toThrow('not found');
    await numbers.remove(org, gone);
    await files.run();

    expect(await waIds(org)).toEqual(['2-both']);
    expect(await waIds(otherOrg)).toEqual(['1-only-gone']);
    expect(await db.message.count({ where: { organizationId: org } })).toBe(1);
    expect([await filesOf(chat), await filesOf(keptChat), await filesOf(foreignChat)]).toEqual([0, 1, 1]);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('also deletes a file that was still being saved, then forgets the chat after a day', async () => {
    const org = await newOrg();
    const chat = await newChat(org, await newNumber(org), '1');
    await orgs.delete(await person(org, 'o', Role.OWNER), 'pw', IP);
    await files.run();
    await writeFile(join(dir, `${chat}_late.jpg`), 'x');
    await files.run();
    expect(await filesOf(chat)).toBe(0);

    await db.fileCleanup.update({ where: { conversationId: chat }, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } });
    await files.run();
    expect(await db.fileCleanup.findUnique({ where: { conversationId: chat } })).toBeNull();
  });

  it('keeps trying when a file cannot be deleted', async () => {
    const org = await newOrg();
    const chat = await newChat(org, await newNumber(org), '1');
    const broken = new FileCleanupService(db as never, { removeOfConversations: jest.fn().mockRejectedValue(new Error('disk')) } as never, queue as never);
    await db.fileCleanup.create({ data: { conversationId: chat, createdAt: new Date(0) } });
    await expect(broken.run()).rejects.toThrow('disk');
    expect(await db.fileCleanup.count({ where: { conversationId: chat } })).toBe(1);
    await files.run();
    expect(await filesOf(chat)).toBe(0);
  });

  it('deletes nothing when the password is wrong', async () => {
    const org = await newOrg();
    const owner = await person(org, 'owner', Role.OWNER);
    const agent = await person(org, 'agent');
    await newNumber(org);
    auth.confirmPassword.mockRejectedValue(new Error('wrong'));
    await expect(orgs.delete(owner, 'x', IP)).rejects.toThrow('wrong');
    await expect(users.deleteMe(agent, 'x', IP)).rejects.toThrow('wrong');
    auth.confirmPassword.mockReset();
    expect(phones.logoutBeforeDelete).not.toHaveBeenCalled();
    expect(await db.membership.count({ where: { organizationId: org } })).toBe(2);
  });

  it('deletes a workspace, and only the accounts that have no other one', async () => {
    const [org, otherOrg] = [await newOrg(), await newOrg()];
    const owner = await person(org, 'owner', Role.OWNER);
    const agent = await person(org, 'agent');
    const both = await person(org, 'both');
    await join_(both.userId, both.email, otherOrg, Role.OWNER);
    const former = await person(otherOrg, 'former'); // left a message in the other workspace
    await join_(former.userId, former.email, org, Role.ADMIN);
    const [number, otherNumber] = [await newNumber(org), await newNumber(otherOrg)];
    const chat = await newChat(org, number, '1', agent.userId);
    const otherChat = await newChat(otherOrg, otherNumber, '1', former.userId);
    await db.conversationNote.create({ data: { organizationId: org, conversationId: chat, authorId: owner.userId, text: 'n' } });
    await db.label.create({ data: { organizationId: org, name: 'l' } });
    await db.invite.create({
      data: { organizationId: org, email: 'x@example.test', invitedById: owner.userId, tokenHash: unique('t'), expiresAt: new Date() },
    });
    await db.membership.deleteMany({ where: { userId: former.userId, organizationId: otherOrg } });

    // A double click sends two. Both are fine with it.
    await Promise.all([orgs.delete(owner, 'pw', IP), orgs.delete(owner, 'pw', IP)]);
    await files.run();

    expect(phones.logoutBeforeDelete).toHaveBeenCalledWith(org, number);
    const count = { where: { organizationId: org } };
    const left = [
      await db.message.count(count), await db.conversation.count(count), await db.contact.count(count),
      await db.conversationNote.count(count), await db.invite.count(count), await db.label.count(count),
      await db.membership.count(count), await db.whatsAppNumber.count(count),
    ];
    expect(left).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(await db.user.count({ where: { id: { in: [owner.userId, agent.userId] } } })).toBe(0);
    expect(await db.user.findUnique({ where: { id: both.userId } })).toMatchObject({ email: both.email });
    // The other workspace keeps the message and who sent it, but not how to reach them.
    const message = await db.message.findFirstOrThrow({ where: { conversationId: otherChat }, include: { sentBy: true } });
    expect(message.sentBy).toMatchObject({ name: 'former', avatarUrl: null, email: `deleted-${former.userId}@deleted.invalid` });
    expect([await filesOf(chat), await filesOf(otherChat)]).toEqual([0, 1]);
    expect(sessions.revoke).toHaveBeenCalledWith({ userId: agent.userId, organizationId: org });
  });

  it('deletes your own account but leaves what you wrote to the team', async () => {
    const org = await newOrg();
    const owner = await person(org, 'owner', Role.OWNER);
    const agent = await person(org, 'agent');
    const quiet = await person(org, 'quiet', Role.ADMIN); // wrote nothing
    const number = await newNumber(org);
    const chat = await newChat(org, number, '1', agent.userId);
    await db.conversationNote.create({ data: { organizationId: org, conversationId: chat, authorId: agent.userId, text: 'n' } });
    await db.conversationAssignment.create({ data: { organizationId: org, conversationId: chat, userId: agent.userId } });
    await db.numberAssignment.create({ data: { organizationId: org, whatsappNumberId: number, userId: agent.userId } });
    const invite = (email: string, invitedById: string) =>
      db.invite.create({ data: { organizationId: org, email, invitedById, tokenHash: unique('t'), expiresAt: new Date() } });
    await invite(agent.email, owner.userId);
    await invite('friend@example.test', quiet.userId);

    await users.deleteMe(agent, 'pw', IP);
    await users.deleteMe(quiet, 'pw', IP);

    expect(await db.membership.findMany({ where: { organizationId: org } })).toMatchObject([{ userId: owner.userId }]);
    expect(await db.conversationNote.count({ where: { conversationId: chat } })).toBe(1);
    expect(await db.conversationAssignment.count({ where: { conversationId: chat } })).toBe(0);
    expect(await db.numberAssignment.count({ where: { whatsappNumberId: number } })).toBe(0);
    expect(await db.invite.count({ where: { organizationId: org } })).toBe(0);
    expect(await db.user.count({ where: { email: { in: [agent.email, quiet.email] } } })).toBe(0);
    expect(await db.user.count({ where: { id: quiet.userId } })).toBe(0);
    expect(sessions.revoke.mock.calls).toEqual([[{ userId: agent.userId }], [{ userId: quiet.userId }]]);
  });

  it('refuses to delete the account of someone who owns any workspace', async () => {
    const org = await newOrg();
    const agent = await person(org, 'agent');
    await join_(agent.userId, agent.email, await newOrg(), Role.OWNER);
    await expect(users.deleteMe(agent, 'pw', IP)).rejects.toThrow('You own the workspace');
    expect(await db.membership.count({ where: { userId: agent.userId } })).toBe(2);
  });

  it('does not let someone join a workspace while their account is being deleted', async () => {
    const limits = { hit: jest.fn(), refund: jest.fn(), remember: jest.fn(), isRemembered: jest.fn() };
    const real = new AuthService(
      db as never, { signAsync: async () => 'token' } as never, { get: () => 'x' } as never, sessions as never, limits as never,
    );
    const [org, otherOrg] = [await newOrg(), await newOrg()];
    const host = await person(otherOrg, 'host', Role.OWNER);
    const chat = await newChat(org, await newNumber(org), '1');
    const passwordHash = await argon2.hash('pw');
    for (let round = 0; round < 12; round++) {
      const me = await person(org, 'me');
      await db.user.update({ where: { id: me.userId }, data: { passwordHash } });
      // A note keeps the row, so joining would not fail by itself.
      await db.conversationNote.create({ data: { organizationId: org, conversationId: chat, authorId: me.userId, text: 'n' } });
      const token = unique('t');
      await db.invite.create({
        data: { organizationId: otherOrg, email: me.email, invitedById: host.userId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60_000) },
      });
      const joining = real.acceptInvite({ token, name: 'Me', password: 'pw' }, IP).catch(() => undefined);
      await new Promise((r) => setTimeout(r, round * 6)); // checking the password takes a while, so hit it at different moments
      await users.deleteMe(me, 'pw', IP);
      await joining;
      expect(await db.membership.count({ where: { userId: me.userId } })).toBe(0);
      expect(await db.user.count({ where: { email: me.email } })).toBe(0);
    }
  });

  it('survives messages that arrive while the workspace is being deleted', async () => {
    const org = await newOrg();
    const owner = await person(org, 'owner', Role.OWNER);
    const number = await newNumber(org);
    const chats = new ConversationsService(db as never, live as never, {} as never);
    for (let i = 0; i < 20; i++) await newChat(org, number, `c${i}`);
    let stop = false;
    let saved = 0;
    const customer = async (waId: string): Promise<void> => {
      while (!stop) {
        try {
          const { conversation } = await chats.upsertFromInbound({ organizationId: org, whatsappNumberId: number, waId });
          await chats.recordInboundMessage({
            organizationId: org, conversationId: conversation.id, waMessageId: unique('w'), type: 'TEXT', text: 'x', timestamp: new Date(),
          } as never);
          saved++;
        } catch {
          // The workspace is gone. The queue would drop these.
        }
      }
    };
    const customers = Array.from({ length: 8 }, (_, i) => customer(`c${i * 3}`));
    await new Promise((r) => setTimeout(r, 300));
    try {
      await orgs.delete(owner, 'pw', IP);
    } finally {
      stop = true;
      await Promise.all(customers);
    }
    expect(saved).toBeGreaterThan(0);
    expect(await db.conversation.count({ where: { organizationId: org } })).toBe(0);
    expect(await db.contact.count({ where: { organizationId: org } })).toBe(0);
  });
});
