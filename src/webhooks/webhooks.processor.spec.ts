import { MessageStatus, WhatsAppProvider } from '@prisma/client';
import type { Job } from 'bullmq';
import type { WebhookJobData, WebhookSource } from 'src/queues/queue.constants';
import { WebhookProcessor } from './webhooks.processor';

function setup(provider: WhatsAppProvider, isActive = true) {
  const number = { id: 'n1', organizationId: 'org1', provider, isActive, phoneNumberId: 'p1' };
  const prisma = {
    whatsAppNumber: { findUnique: jest.fn().mockResolvedValue(number) },
    message: { count: jest.fn().mockResolvedValue(2) },
    conversation: { findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'c1', assignment: null }) },
    conversationAssignment: { createMany: jest.fn() },
  };
  const conversations = {
    upsertFromInbound: jest
      .fn()
      .mockResolvedValue({ conversation: { id: 'c1' }, contact: {}, created: true }),
    recordInboundMessage: jest.fn().mockResolvedValue({ message: { id: 'm1' }, created: true }),
    updateMessageStatus: jest.fn().mockResolvedValue(null),
    toDto: jest.fn(() => ({ id: 'c1' })),
    messageToDto: jest.fn((m) => m),
  };
  const assignments = { pickRoundRobin: jest.fn().mockResolvedValue('u1') };
  const realtime = {
    emitConversationCreated: jest.fn(),
    emitConversationUpdated: jest.fn(),
    emitMessageCreated: jest.fn(),
    emitMessageUpdated: jest.fn(),
  };
  const unofficial = { handleSessionStatus: jest.fn() };
  const processor = new WebhookProcessor(
    prisma as never,
    conversations as never,
    assignments as never,
    realtime as never,
    { get: () => '' } as never,
    unofficial as never,
  );
  const run = (data: Partial<WebhookJobData>) => processor.process({ data } as Job<WebhookJobData>);
  return { number, prisma, conversations, assignments, realtime, unofficial, run };
}

const cloudJob = (source?: WebhookSource, value: object = {}) =>
  ({
    kind: 'meta',
    source,
    payload: {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'p1' },
                messages: [{ from: '1415', id: 'wamid.1', type: 'text', text: { body: 'hi' } }],
                ...value,
              },
            },
          ],
        },
      ],
    },
  }) as Partial<WebhookJobData>;

const gatewayJob = (event: string, data: object) =>
  ({
    kind: 'unofficial',
    source: 'UNOFFICIAL',
    sessionId: 'p1',
    event,
    payload: { event, sessionId: 'p1', data },
  }) as Partial<WebhookJobData>;

const inbound = { id: 'x1', from: '1415@c.us', direction: 'incoming', type: 'text', body: 'hi' };

describe('WebhookProcessor', () => {
  describe('provider scoping', () => {
    it.each([
      ['META', 'META', true],
      ['META', 'THREESIXTYDIALOG', false],
      ['META', 'UNOFFICIAL', false],
      ['THREESIXTYDIALOG', 'THREESIXTYDIALOG', true],
      ['THREESIXTYDIALOG', 'META', false],
      ['UNVERIFIED', 'META', true],
      ['UNVERIFIED', 'UNOFFICIAL', false],
    ] as const)('source %s on a %s number: stored=%s', async (source, provider, stored) => {
      const { run, conversations } = setup(provider);
      await run(cloudJob(source, { statuses: [{ id: 'wamid.0', status: 'read' }] }));
      expect(conversations.recordInboundMessage).toHaveBeenCalledTimes(stored ? 1 : 0);
      expect(conversations.updateMessageStatus).toHaveBeenCalledTimes(stored ? 1 : 0);
    });

    it.each(['META', 'THREESIXTYDIALOG'] as const)('gateway events cannot touch %s numbers', async (p) => {
      const { run, conversations, unofficial } = setup(p);
      await run(gatewayJob('message.received', inbound));
      await run(gatewayJob('message.ack', { id: 'x0', status: 'read' }));
      await run(gatewayJob('session.status', { status: 'disconnected' }));
      expect(conversations.recordInboundMessage).not.toHaveBeenCalled();
      expect(conversations.updateMessageStatus).not.toHaveBeenCalled();
      expect(unofficial.handleSessionStatus).not.toHaveBeenCalled();
    });
  });

  it('emits and auto-assigns a new conversation', async () => {
    const { run, prisma, realtime } = setup('META');
    await run(cloudJob('META'));
    expect(prisma.conversationAssignment.createMany).toHaveBeenCalledTimes(1);
    expect(realtime.emitConversationCreated).toHaveBeenCalledTimes(1);
    expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['META', cloudJob('META')],
    ['UNOFFICIAL', gatewayJob('message.received', inbound)],
  ] as const)('ignores a redelivered %s message', async (provider, job) => {
    const { run, conversations, assignments, realtime } = setup(provider);
    conversations.recordInboundMessage.mockResolvedValue({ message: { id: 'm1' }, created: false });
    await run(job);
    expect(assignments.pickRoundRobin).not.toHaveBeenCalled();
    for (const emit of Object.values(realtime)) expect(emit).not.toHaveBeenCalled();
  });

  it('still assigns when a retry finds the conversation but its first message is new', async () => {
    const { run, prisma, conversations, assignments } = setup('META');
    conversations.upsertFromInbound.mockResolvedValue({
      conversation: { id: 'c1' },
      contact: {},
      created: false,
    });
    prisma.message.count.mockResolvedValue(1);
    await run(cloudJob('META'));
    expect(assignments.pickRoundRobin).toHaveBeenCalledTimes(1);
  });

  it('still announces the message when auto-assignment fails', async () => {
    const { run, assignments, realtime } = setup('META');
    assignments.pickRoundRobin.mockRejectedValue(new Error('db'));
    await run(cloudJob('META'));
    expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(1);
  });

  it('stores messages received by an inactive number', async () => {
    const { run, conversations } = setup('META', false);
    await run(cloudJob('META'));
    expect(conversations.recordInboundMessage).toHaveBeenCalledTimes(1);
  });

  it('scopes status updates to the number and emits only when something changed', async () => {
    const { run, conversations, realtime } = setup('META');
    const job = cloudJob('META', { messages: [], statuses: [{ id: 'wamid.0', status: 'read' }] });
    await run(job);
    expect(conversations.updateMessageStatus).toHaveBeenCalledWith('n1', 'wamid.0', MessageStatus.READ);
    expect(realtime.emitMessageUpdated).not.toHaveBeenCalled();
    conversations.updateMessageStatus.mockResolvedValue({ conversationId: 'c1' });
    await run(job);
    expect(realtime.emitMessageUpdated).toHaveBeenCalledTimes(1);
  });

  it('passes session.status events to the onboarding service', async () => {
    const { run, number, unofficial } = setup('UNOFFICIAL');
    await run(gatewayJob('session.status', { sessionId: 'p1', status: 'ready' }));
    expect(unofficial.handleSessionStatus).toHaveBeenCalledWith(number, 'ready');
  });
});
