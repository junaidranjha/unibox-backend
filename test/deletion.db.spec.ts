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
    orgs = new OrganizationsService(db as never, auth as never, phones as never, files, sessions as never, { stopAllBeforeDelete: jest.fn(), stopAfterDelete: jest.fn() } as never);
    users = new UsersService(db as never, auth as never, {} as never, sessions as never, {} as never);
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

  it('deletes a single file of a chat that stays', async () => {
    const org = await newOrg();
    const chat = await newChat(org, await newNumber(org), '1');
    await writeFile(join(dir, `${chat}_deleted.jpg`), 'x');
    await db.fileCleanup.create({ data: { conversationId: `${chat}_deleted.jpg` } });
    await files.run();
    expect((await readdir(dir)).filter((f) => f.startsWith(chat))).toEqual([`${chat}_photo.jpg`]);
    await db.fileCleanup.deleteMany();
  });

  it('forgets the old user ids of a customer some time after the chat is deleted, and not before', async () => {
    const [org, otherOrg] = [await newOrg(), await newOrg()];
    const [number, theirs] = [await newNumber(org), await newNumber(otherOrg)];
    const chat = await newChat(org, number, '1');
    await db.conversation.update({ where: { id: chat }, data: { customerUserId: 'US.3' } });
    const [old, recent] = [new Date(Date.now() - 31 * 24 * 3_600_000), new Date(Date.now() - 29 * 24 * 3_600_000)];
    const change = (organizationId: string, previousUserId: string, userId: string, createdAt: Date) =>
      db.customerIdChange.create({ data: { organizationId, whatsappNumberId: organizationId === org ? number : theirs, previousUserId, userId, at: createdAt, createdAt } });
    await change(org, 'US.1', 'US.2', old);
    await change(org, 'US.2', 'US.3', old);
    await change(org, 'US.8', 'US.9', recent);
    await change(org, 'US.5', 'US.6', old); // a circle, and nobody has a chat
    await change(org, 'US.6', 'US.5', old);
    await change(otherOrg, 'US.2', 'US.3', old); // the chat is not theirs
    const left = async (organizationId = org) => (await db.customerIdChange.findMany({ where: { organizationId }, orderBy: { userId: 'asc' } })).map((c) => c.userId);
    await files.run();
    expect([await left(), await left(otherOrg)]).toEqual([['US.2', 'US.3', 'US.9'], []]);
    await db.conversation.delete({ where: { id: chat } });
    await files.run();
    expect(await left()).toEqual(['US.9']);
    await numbers.remove(org, number);
    expect(await left()).toEqual([]);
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
    expect(sessions.revoke).toHaveBeenCalledWith({ userId: agent.userId, organizationId: org, workspaceDeleted: true });
    // Nobody needs that name any more once the other workspace is gone too.
    await orgs.delete({ ...both, organizationId: otherOrg }, 'pw', IP);
    expect(await db.user.count({ where: { id: { in: [former.userId, both.userId] } } })).toBe(0);
  });

  it("forgets a deleted person's name with the last chat they wrote in, and never someone who was only removed", async () => {
    const [org, otherOrg] = [await newOrg(), await newOrg()];
    const [gone, busy, removed] = [await person(org, 'gone'), await person(org, 'busy'), await person(org, 'removed')];
    const [number, second] = [await newNumber(org), await newNumber(org)];
    await newChat(org, number, '1', gone.userId);
    await newChat(org, number, '2', busy.userId);
    await newChat(org, second, '3', busy.userId);
    await newChat(otherOrg, await newNumber(otherOrg), '1');
    for (const me of [gone, busy]) await users.deleteMe(me, 'pw', IP);
    await db.membership.delete({ where: { id: removed.membershipId } });
    const left = async () =>
      (await db.user.findMany({ where: { id: { in: [gone.userId, busy.userId, removed.userId] } }, orderBy: { name: 'asc' } })).map((u) => u.name);
    expect(await left()).toEqual(['busy', 'gone', 'removed']);
    await numbers.remove(org, number);
    expect(await left()).toEqual(['busy', 'removed']);
    await numbers.remove(org, second);
    expect(await left()).toEqual(['removed']); // may still start a workspace of their own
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
  }, 60_000); // many rounds, which take long while the computer is busy

  it('takes a second workspace only for people who already have one there', async () => {
    const limits = { hit: jest.fn(), refund: jest.fn(), remember: jest.fn(), isRemembered: jest.fn() };
    const real = new AuthService(
      db as never, { signAsync: async () => 'token' } as never, { get: () => 'x' } as never, sessions as never, limits as never,
    );
    const [org, otherOrg] = [await newOrg(), await newOrg()];
    await db.organization.update({ where: { id: org }, data: { name: 'Rival Ltd' } });
    const host = await person(otherOrg, 'host', Role.OWNER);
    const me = await person(org, 'me');
    await db.user.update({ where: { id: me.userId }, data: { passwordHash: await argon2.hash('pw') } });
    const invite = async () => {
      const token = unique('t');
      await db.invite.create({
        data: { organizationId: otherOrg, email: me.email, invitedById: host.userId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60_000) },
      });
      return { token, name: 'Me', password: 'pw' };
    };
    const accept = await invite();
    // Whoever only has the link does not learn where this person works.
    await expect(real.acceptInvite({ ...accept, password: 'no' }, IP)).rejects.toThrow('already has an');
    await expect(real.acceptInvite(accept, IP)).rejects.toThrow('You already belong to Rival Ltd. For now, one email works with one workspace.');
    expect(await db.membership.count({ where: { userId: me.userId } })).toBe(1);

    // Not used up: it works after leaving the first workspace.
    await db.membership.delete({ where: { id: me.membershipId } });
    expect((await real.acceptInvite(accept, IP)).user.organizationId).toBe(otherOrg);

    // Somebody who got into two before this rule keeps both.
    await join_(me.userId, me.email, org, Role.AGENT);
    expect((await real.acceptInvite(await invite(), IP)).user.organizationId).toBe(otherOrg);
    expect((await real.login({ email: me.email, password: 'pw' }, IP)).user.organizationId).toBe(otherOrg);
    expect(await db.membership.count({ where: { userId: me.userId } })).toBe(2);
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
