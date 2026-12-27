import { Logger } from '@nestjs/common';
import { MessageStatus, WhatsAppProvider } from '@prisma/client';
import type { Job } from 'bullmq';
import type { WebhookEventData, WebhookJobData, WebhookSource } from 'src/queues/queue.constants';
import { WebhookProcessor } from './webhooks.processor';

function setup(provider: WhatsAppProvider, isActive = true) {
  const number = { id: 'n1', organizationId: 'org1', provider, isActive, phoneNumberId: 'p1' };
  const prisma = {
    sentReaction: { findFirst: jest.fn().mockResolvedValue(null) },
    whatsAppNumber: {
      findUnique: jest.fn().mockResolvedValue(number),
      findMany: jest.fn().mockResolvedValue([number]),
    },
    message: {
      count: jest.fn().mockResolvedValue(2),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    conversation: { findFirst: jest.fn().mockResolvedValue(null) },
    conversationAssignment: { createMany: jest.fn() },
  };
  const conversations = {
    upsertFromInbound: jest
      .fn()
      .mockResolvedValue({ conversation: { id: 'c1' }, contact: {}, created: true }),
    recordInboundMessage: jest.fn().mockResolvedValue({ message: { id: 'm1', conversationId: 'c1' }, created: true }),
    recordSentElsewhere: jest.fn().mockResolvedValue({ message: { id: 'm2' }, created: true }),
    attachMedia: jest.fn(),
    updateMessageStatus: jest.fn().mockResolvedValue(null),
    publish: jest.fn().mockResolvedValue({ id: 'c1' }),
    messageToDto: jest.fn((m) => m),
  };
  const assignments = { pickRoundRobin: jest.fn().mockResolvedValue('u1') };
  const realtime = {
    emitMessageCreated: jest.fn(),
    emitMessageUpdated: jest.fn(),
  };
  const unofficial = {
    handleSessionStatus: jest.fn(),
    isRightPhone: jest.fn().mockResolvedValue(true),
  };
  const storage = { save: jest.fn().mockResolvedValue('media/c1/file') };
  const mediaQueue = { add: jest.fn() };
  const inbox = { load: jest.fn(), done: jest.fn(), failed: jest.fn().mockResolvedValue(undefined) };
  const config = { get: jest.fn().mockReturnValue('') };
  const phoneApp = { handleAccountEvent: jest.fn(), isUnwanted: jest.fn().mockReturnValue(false) };
  const credentials = { decrypt: jest.fn((token: string) => token) };
  const alerts = { customerWrote: jest.fn() }; // also stands in for automatic messages
  const processor = new WebhookProcessor(
    prisma as never,
    conversations as never,
    assignments as never,
    realtime as never,
    config as never,
    unofficial as never,
    storage as never,
    credentials as never,
    mediaQueue as never,
    phoneApp as never,
    { confirmReceiving: jest.fn(), noteInbound: jest.fn(), noteArrival: jest.fn() } as never,
    { noteRefusal: jest.fn() } as never,
    alerts as never,
    alerts as never,
    { noteStatus: jest.fn() } as never,
    {} as never,
    inbox as never,
  );
  const run = (data: object, attemptsMade = 0) =>
    processor.process({ data, attemptsMade, opts: { attempts: 5 } } as Job<WebhookJobData>);
  return { number, prisma, conversations, assignments, realtime, alerts, unofficial, storage, mediaQueue, config, credentials, phoneApp, inbox, run };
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
  }) as Partial<WebhookEventData>;

const gatewayJob = (event: string, data: object) =>
  ({
    kind: 'unofficial',
    source: 'UNOFFICIAL',
    sessionId: 'p1',
    event,
    payload: { event, sessionId: 'p1', data },
  }) as Partial<WebhookEventData>;

const inbound = { id: 'x1', from: '1415@c.us', direction: 'incoming', type: 'text', body: 'hi' };

describe('WebhookProcessor', () => {
  describe('saved events', () => {
    const job = { eventId: 'e1', again: false };

    it('forgets an event only after handling it', async () => {
      const { inbox, conversations, run } = setup('META');
      inbox.load.mockResolvedValue({ data: cloudJob('META'), failures: 0 });
      inbox.done.mockImplementation(async () =>
        expect(conversations.recordInboundMessage).toHaveBeenCalled(),
      );
      await run(job);
      expect(inbox.done).toHaveBeenCalledWith({ eventId: 'e1' });
    });

    it('does nothing for an event that was already handled', async () => {
      const { inbox, conversations, run } = setup('META');
      inbox.load.mockResolvedValue(null);
      await run(job);
      expect(conversations.upsertFromInbound).not.toHaveBeenCalled();
    });

    it('keeps a failing event, and reports it at the last attempt', async () => {
      const { inbox, conversations, run } = setup('META');
      inbox.load.mockResolvedValue({ data: cloudJob('META'), failures: 2 });
      conversations.upsertFromInbound.mockRejectedValue(new Error('database is down'));
      await expect(run(job, 3)).rejects.toThrow('database is down');
      expect(inbox.failed).not.toHaveBeenCalled();
      await expect(run(job, 4)).rejects.toThrow('database is down');
      expect(inbox.failed).toHaveBeenCalledWith({ eventId: 'e1' }, 2);
      expect(inbox.done).not.toHaveBeenCalled();
    });

    it('finishes a message that an earlier try stored', async () => {
      const { inbox, conversations, run } = setup('META');
      inbox.load.mockResolvedValue({ data: cloudJob('META'), failures: 0 });
      conversations.recordInboundMessage.mockResolvedValue({ message: { id: 'm1', conversationId: 'c1' }, created: false });
      await run(job);
      expect(conversations.publish).not.toHaveBeenCalled(); // the provider sent it twice
      await run({ ...job, again: true });
      expect(conversations.publish).toHaveBeenCalled();
    });
  });

  it('keeps a message from a hidden contact when the saved token cannot be read', async () => {
    const { conversations, config, credentials, run } = setup('UNOFFICIAL');
    config.get.mockReturnValue('http://gateway/api');
    credentials.decrypt.mockImplementation(() => {
      throw new Error('wrong key');
    });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await run(gatewayJob('message.received', { ...inbound, from: '555@lid' }));
    expect(credentials.decrypt).toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['A hidden phone number was not found: Error']]);
    warn.mockRestore();
    expect(conversations.upsertFromInbound).toHaveBeenCalledWith(expect.objectContaining({ waId: '555' }));
  });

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
    const { run, prisma, conversations, realtime } = setup('META');
    await run(cloudJob('META'));
    expect(prisma.conversationAssignment.createMany).toHaveBeenCalledTimes(1);
    expect(conversations.publish).toHaveBeenCalledWith('c1', 'created');
    expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['META', cloudJob('META')],
    ['UNOFFICIAL', gatewayJob('message.received', inbound)],
  ] as const)('ignores a redelivered %s message', async (provider, job) => {
    const { run, conversations, assignments, realtime, alerts } = setup(provider);
    conversations.recordInboundMessage.mockResolvedValue({ message: { id: 'm1', conversationId: 'c1' }, created: false });
    await run(job);
    expect(assignments.pickRoundRobin).not.toHaveBeenCalled();
    for (const emit of [conversations.publish, alerts.customerWrote, ...Object.values(realtime)]) expect(emit).not.toHaveBeenCalled();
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

  it('finishes on a retry what the first attempt could not', async () => {
    const { run, conversations, realtime } = setup('META');
    conversations.recordInboundMessage.mockResolvedValue({ message: { id: 'm1', conversationId: 'c1' }, created: false });
    await run(cloudJob('META'), 1);
    expect(conversations.publish).toHaveBeenCalledTimes(1);
    expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(1);
  });

  it('gives a late message the time it was sent, and a fresh one the time it arrived', async () => {
    const { run, conversations } = setup('META');
    const sentAt = (seconds: number) => ({
      messages: [{ from: '1415', id: 'w', type: 'text', timestamp: String(seconds) }],
    });
    await run(cloudJob('META', sentAt(1_700_000_000)));
    const justNow = Math.floor(Date.now() / 1000) - 5;
    await run(cloudJob('META', sentAt(justNow)));
    const [[late], [fresh]] = conversations.recordInboundMessage.mock.calls;
    expect(late.timestamp).toEqual(new Date(1_700_000_000_000));
    expect(Date.now() - fresh.timestamp.getTime()).toBeLessThan(2_000);
  });

  it('stores nothing while another phone is linked to the number', async () => {
    const { run, conversations, unofficial } = setup('UNOFFICIAL');
    unofficial.isRightPhone.mockResolvedValue(false);
    await run(gatewayJob('message.received', inbound));
    await run(gatewayJob('message.sent', { ...inbound, direction: 'outgoing', chatId: '1@c.us' }));
    expect(conversations.upsertFromInbound).not.toHaveBeenCalled();
  });

  it('gives a reason when the gateway reports a failed delivery', async () => {
    const { run, conversations } = setup('UNOFFICIAL');
    await run(gatewayJob('message.ack', { id: 'x1', status: 'failed' }));
    expect(conversations.updateMessageStatus.mock.calls[0][3]).toMatchObject({ canRetry: false });
  });

  it('alerts people after the chat was given to somebody', async () => {
    const { run, prisma, alerts } = setup('META');
    alerts.customerWrote.mockImplementation(async () => expect(prisma.conversationAssignment.createMany).toHaveBeenCalled());
    await run(cloudJob('META'));
    expect(alerts.customerWrote).toHaveBeenCalledWith('org1', { id: 'm1', conversationId: 'c1' });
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
    expect(conversations.updateMessageStatus).toHaveBeenCalledWith(
      'n1',
      'wamid.0',
      MessageStatus.READ,
      undefined,
    );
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

  it('explains a failed delivery in plain words', async () => {
    const { run, conversations } = setup('META');
    await run(
      cloudJob('META', {
        messages: [],
        statuses: [{ id: 'wamid.0', status: 'failed', errors: [{ code: 131047, title: 'Re-engagement' }] }],
      }),
    );
    expect(conversations.updateMessageStatus.mock.calls[0][3]).toMatchObject({
      reason: expect.stringMatching(/24 hours/),
      canRetry: false,
    });
  });

  describe('files', () => {
    const photo = { ...inbound, type: 'image', chatId: '1415@c.us' };

    it('stores a file that came with the event and keeps it out of the metadata', async () => {
      const { run, conversations, storage, mediaQueue } = setup('UNOFFICIAL');
      const media = { mimetype: 'image/png', data: Buffer.from('png').toString('base64') };
      await run(gatewayJob('message.received', { ...photo, media }));
      expect(storage.save).toHaveBeenCalledWith('c1', Buffer.from('png'), 'image/png', 'x1');
      const [stored] = conversations.recordInboundMessage.mock.calls[0];
      expect(stored.mediaUrl).toBe('media/c1/file');
      expect(stored.metadata.data.media).toEqual({ mimetype: 'image/png' });
      expect(mediaQueue.add).toHaveBeenCalledTimes(0);
    });

    it('fetches a missing file later, once per message', async () => {
      const { run, mediaQueue } = setup('UNOFFICIAL');
      await run(gatewayJob('message.received', photo));
      expect(mediaQueue.add).toHaveBeenCalledWith(
        'download',
        { messageId: 'm1', mediaId: 'x1', chatId: '1415@c.us' },
        { jobId: 'media-m1' },
      );
    });

    it('keeps the message when its file cannot be stored', async () => {
      const { run, conversations, storage } = setup('UNOFFICIAL');
      storage.save.mockRejectedValue(new Error('disk full'));
      await run(gatewayJob('message.received', { ...photo, media: { data: 'YQ==' } }));
      expect(conversations.recordInboundMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe('messages sent from the phone', () => {
    const sent = { id: 'x2', from: '99@c.us', to: '1415@c.us', chatId: '1415@c.us', direction: 'outgoing', type: 'text', body: 'yes', timestamp: 1_700_000_000 };

    it('are stored in the customer chat with their own time', async () => {
      const { run, conversations, realtime } = setup('UNOFFICIAL');
      await run(gatewayJob('message.sent', sent));
      expect(conversations.upsertFromInbound.mock.calls[0][0].waId).toBe('1415');
      expect(conversations.recordSentElsewhere).toHaveBeenCalledWith(
        expect.objectContaining({ waMessageId: 'x2', text: 'yes', timestamp: new Date(1_700_000_000_000) }),
      );
      expect(conversations.recordInboundMessage).not.toHaveBeenCalled();
      expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(1);
    });

    it('are not announced twice when they are our own sends coming back', async () => {
      const { run, conversations, realtime } = setup('UNOFFICIAL');
      conversations.recordSentElsewhere.mockResolvedValue(null);
      await run(gatewayJob('message.sent', sent));
      expect(conversations.publish).not.toHaveBeenCalled();
      expect(realtime.emitMessageCreated).not.toHaveBeenCalled();
    });

    it('do not start a chat with a hidden recipient, but are kept in an existing one', async () => {
      const { run, prisma, conversations } = setup('UNOFFICIAL');
      const hidden = { ...sent, chatId: '555@lid', to: '555@lid' };
      await run(gatewayJob('message.sent', hidden));
      expect(conversations.upsertFromInbound).not.toHaveBeenCalled();
      prisma.conversation.findFirst.mockResolvedValue({ id: 'c1' });
      await run(gatewayJob('message.sent', hidden));
      expect(conversations.recordSentElsewhere).toHaveBeenCalledTimes(1);
    });

    it('get their file on a retry when the first attempt failed after storing them', async () => {
      const { run, prisma, conversations } = setup('UNOFFICIAL');
      conversations.recordSentElsewhere.mockResolvedValue(null);
      prisma.message.findFirst.mockResolvedValue({ id: 'm2', sentByUserId: null });
      await run(gatewayJob('message.sent', { ...sent, type: 'image', media: { data: 'YQ==' } }), 1);
      expect(conversations.attachMedia).toHaveBeenCalledWith('m2', 'media/c1/file');
    });

    it('leave out reactions, which are not messages', async () => {
      const { run, conversations } = setup('UNOFFICIAL');
      await run(gatewayJob('message.received', { ...inbound, type: 'reaction', body: '👍' }));
      expect(conversations.recordInboundMessage).not.toHaveBeenCalled();
    });

    it('are ignored in groups', async () => {
      const { run, conversations } = setup('UNOFFICIAL');
      await run(gatewayJob('message.sent', { ...sent, chatId: '1@g.us' }));
      expect(conversations.upsertFromInbound).not.toHaveBeenCalled();
    });
  });
});
