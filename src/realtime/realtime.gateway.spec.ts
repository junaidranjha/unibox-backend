import { Role } from '@prisma/client';
import type { LiveAlertDto } from 'src/alerts/dto/live-alert.dto';
import type { ConversationDto, MessageDto } from 'src/conversations/dto/conversation.dto';
import { SessionEventsService } from 'src/common/session-events/session-events.service';
import { RealtimeGateway } from './realtime.gateway';

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('RealtimeGateway', () => {
  let gateway: RealtimeGateway;
  let sessionEvents: SessionEventsService;
  let prisma: any;
  let jwt: { verifyAsync: jest.Mock };
  let sent: { rooms: string[]; event: string; payload: any }[];
  let disconnected: string[];

  const members = [
    { userId: 'owner', role: Role.OWNER },
    { userId: 'admin', role: Role.ADMIN },
    { userId: 'staff', role: Role.AGENT },
    { userId: 'other', role: Role.AGENT },
  ];
  const conversation = (assigneeId: string | null, staff = ['staff']): any => ({
    assignment: assigneeId ? { userId: assigneeId } : null,
    whatsappNumber: { assignments: staff.map((userId) => ({ userId })) },
  });
  const rooms = (...ids: string[]): string[] => ids.map((id) => `member:org1:${id}`);
  const dto = (id = 'c1'): ConversationDto => ({ id }) as ConversationDto;
  const messageEvent = (id: string): { conversationId: string; message: MessageDto } => ({
    conversationId: 'c1',
    message: { id } as MessageDto,
  });

  beforeEach(() => {
    sent = [];
    disconnected = [];
    prisma = {
      conversation: { findFirst: jest.fn().mockResolvedValue(conversation(null)) },
      membership: {
        findMany: jest.fn().mockResolvedValue(members),
        findUnique: jest.fn().mockResolvedValue({
          userId: 'staff',
          organizationId: 'org1',
          user: { passwordChangedAt: null },
        }),
      },
    };
    jwt = { verifyAsync: jest.fn() };
    sessionEvents = new SessionEventsService();
    gateway = new RealtimeGateway(
      jwt as any,
      { get: () => 'secret' } as any,
      prisma,
      sessionEvents,
    );
    (gateway as any).server = {
      to: (r: string[]) => ({
        emit: (event: string, payload: unknown) => sent.push({ rooms: r, event, payload }),
      }),
      in: (room: string) => ({ disconnectSockets: () => disconnected.push(room) }),
    };
    gateway.onModuleInit();
  });

  afterEach(() => {
    gateway.onModuleDestroy();
    jest.useRealTimers();
  });

  describe('recipients', () => {
    it('sends an unassigned chat to owners, admins and agents on the number', async () => {
      gateway.emitMessageCreated('org1', 'n1', messageEvent('m1'));
      await flush();
      expect(sent).toEqual([
        {
          rooms: rooms('owner', 'admin', 'staff'),
          event: 'message.created',
          payload: messageEvent('m1'),
        },
      ]);
    });

    it('sends an assigned chat to owners, admins and the assignee only', async () => {
      prisma.conversation.findFirst.mockResolvedValue(conversation('other'));
      gateway.emitMessageUpdated('org1', 'n1', messageEvent('m1'));
      await flush();
      expect(sent.map((s) => s.rooms)).toEqual([rooms('owner', 'admin', 'other')]);
    });

    it('leaves out removed members even if they are still assigned', async () => {
      prisma.conversation.findFirst.mockResolvedValue(conversation('removed', ['removed']));
      gateway.emitConversationCreated('org1', dto());
      await flush();
      expect(sent.map((s) => s.rooms)).toEqual([rooms('owner', 'admin')]);
    });

    it('tells other members to hide an updated chat, with the id only', async () => {
      prisma.conversation.findFirst.mockResolvedValue(conversation('other'));
      gateway.emitConversationUpdated('org1', 'n1', dto());
      await flush();
      expect(sent).toEqual([
        { rooms: rooms('owner', 'admin', 'other'), event: 'conversation.updated', payload: dto() },
        { rooms: rooms('staff'), event: 'conversation.hidden', payload: { conversationId: 'c1' } },
      ]);
    });

    it('tells only the new holder that they were given a chat, and only if they can see it', async () => {
      const given = { conversation: dto(), assignedByName: 'Sara' };
      prisma.conversation.findFirst.mockResolvedValue(conversation('other'));
      gateway.emitConversationAssigned('org1', 'other', given);
      gateway.emitConversationAssigned('org1', 'staff', given);
      await flush();
      expect(sent).toEqual([
        { rooms: rooms('other'), event: 'conversation.assigned', payload: given },
      ]);
    });

    it('sends an alert to one person', () => {
      const alert = { kind: 'MESSAGE', conversationId: 'c1' } as LiveAlertDto;
      gateway.emitAlert('org1', 'staff', alert);
      expect(sent).toEqual([{ rooms: rooms('staff'), event: 'alert', payload: alert }]);
    });

    it('never emits to an empty room list, which Socket.IO would broadcast', async () => {
      prisma.membership.findMany.mockResolvedValue([{ userId: 'other', role: Role.AGENT }]);
      gateway.emitMessageCreated('org1', 'n1', messageEvent('m1'));
      await flush();
      expect(sent).toEqual([]);
    });

    it('sends nothing when the conversation is not in the organization', async () => {
      prisma.conversation.findFirst.mockResolvedValue(null);
      gateway.emitConversationUpdated('org1', 'n1', dto());
      await flush();
      expect(sent).toEqual([]);
    });

    it('drops an event when the lookup fails, then keeps delivering', async () => {
      prisma.membership.findMany.mockRejectedValueOnce(new Error('db down'));
      gateway.emitMessageCreated('org1', 'n1', messageEvent('m1'));
      gateway.emitMessageCreated('org1', 'n1', messageEvent('m2'));
      await flush();
      expect(sent.map((s) => s.payload.message.id)).toEqual(['m2']);
      expect((gateway as any).deliveries.size).toBe(0);
    });

    it('keeps event order per conversation when an earlier lookup is slower', async () => {
      let release!: (value: unknown) => void;
      prisma.membership.findMany.mockReturnValueOnce(new Promise((r) => (release = r)));
      gateway.emitMessageCreated('org1', 'n1', messageEvent('m1'));
      gateway.emitMessageUpdated('org1', 'n1', messageEvent('m1'));
      gateway.emitConversationCreated('org1', dto('c2'));
      await flush();
      expect(sent.map((s) => s.event)).toEqual(['conversation.created']);
      release(members);
      await flush();
      expect(sent.map((s) => s.event)).toEqual([
        'conversation.created',
        'message.created',
        'message.updated',
      ]);
    });
  });

  describe('typing', () => {
    const socket = (sub: string): any => ({ data: { user: { sub, org: 'org1' } } });
    const event = { conversationId: 'c1' };

    it('reaches only colleagues who can see the chat', async () => {
      await gateway.handleTyping(socket('staff'), event);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ rooms: rooms('owner', 'admin'), event: 'conversation.typing' });
      expect(sent[0].payload).toMatchObject({ conversationId: 'c1', userId: 'staff' });
    });

    it('is dropped from someone who cannot see the chat, or who sends nonsense', async () => {
      await gateway.handleTyping(socket('other'), event);
      await gateway.handleTyping({ data: {} } as any, event);
      await gateway.handleTyping(socket('staff'), { conversationId: { in: ['c1'] } });
      await gateway.handleTyping(socket('staff'), null);
      expect(sent).toEqual([]);
    });

    it('is limited per socket', async () => {
      const s = socket('staff');
      await gateway.handleTyping(s, event);
      await gateway.handleTyping(s, event);
      expect(sent).toHaveLength(1);
    });
  });

  describe('sessions', () => {
    const client = (): any => ({
      id: 's1',
      connected: true,
      data: {},
      handshake: { auth: { token: 't' }, headers: {} },
      join: jest.fn(),
      disconnect: jest.fn(),
    });
    const tokenFor = (seconds: number): unknown => ({
      sub: 'staff',
      org: 'org1',
      mid: 'mem1',
      exp: Math.floor(Date.now() / 1000) + seconds,
    });

    it('disconnects when the access token expires', async () => {
      jest.useFakeTimers();
      jwt.verifyAsync.mockResolvedValue(tokenFor(900));
      const c = client();
      await gateway.handleConnection(c);
      expect(c.join).toHaveBeenCalledWith(['user:staff', 'member:org1:staff']);
      jest.advanceTimersByTime(898_000);
      expect(c.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(2_000);
      expect(c.disconnect).toHaveBeenCalledWith(true);
    });

    it('does not disconnect early when the token outlives the longest timer', async () => {
      jest.useFakeTimers();
      jwt.verifyAsync.mockResolvedValue(tokenFor(60 * 86_400));
      const c = client();
      await gateway.handleConnection(c);
      jest.advanceTimersByTime(59 * 86_400_000);
      expect(c.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(86_400_000);
      expect(c.disconnect).toHaveBeenCalled();
    });

    it.each([
      ['is gone', null],
      ['belongs to another organization', { userId: 'staff', organizationId: 'org2' }],
    ])('rejects a socket whose membership %s', async (_name, membership) => {
      jwt.verifyAsync.mockResolvedValue(tokenFor(900));
      prisma.membership.findUnique.mockResolvedValue(membership);
      const c = client();
      await gateway.handleConnection(c);
      expect(c.disconnect).toHaveBeenCalledWith(true);
    });

    it('rejects a token from before the password was changed', async () => {
      const iat = 1_700_000_000;
      prisma.membership.findUnique.mockResolvedValue({
        userId: 'staff',
        organizationId: 'org1',
        user: { passwordChangedAt: new Date(iat * 1000 + 500) },
      });
      const disconnects = async (issuedAt: number): Promise<boolean> => {
        jwt.verifyAsync.mockResolvedValue({ ...(tokenFor(900) as object), iat: issuedAt });
        const c = client();
        await gateway.handleConnection(c);
        return c.disconnect.mock.calls.length > 0;
      };
      expect([await disconnects(iat), await disconnects(iat + 1)]).toEqual([true, false]);
    });

    it('ends one organization or every session on revocation', () => {
      sessionEvents.revoke({ userId: 'staff', organizationId: 'org1' });
      sessionEvents.revoke({ userId: 'staff' });
      expect(disconnected).toEqual(['member:org1:staff', 'user:staff']);
      expect(sent).toEqual([]);
    });

    it('says why, before the connection closes, when the workspace was deleted', () => {
      let sentBefore = -1;
      disconnected.push = () => (sentBefore = sent.length);
      sessionEvents.revoke({ userId: 'staff', organizationId: 'org1', workspaceDeleted: true });
      expect(sent).toEqual([{ rooms: 'member:org1:staff', event: 'workspace.deleted', payload: {} }]);
      expect(sentBefore).toBe(1);
    });
  });
});
