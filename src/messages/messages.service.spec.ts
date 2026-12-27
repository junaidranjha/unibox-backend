import { CredentialsService } from 'src/common/credentials/credentials.service';
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { OUTCOME_UNKNOWN, refusedSend, WhatsAppSendError } from 'src/whatsapp/send-error';
import { MessagesService } from './messages.service';

const user = { userId: 'u1', organizationId: 'org1' } as AuthenticatedUser;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function setup(state: { isActive?: boolean; isConnected?: boolean } = {}) {
  const number = {
    id: 'n1',
    provider: 'META',
    displayName: 'Shop',
    accessToken: 'token',
    isActive: true,
    isConnected: true,
    ...state,
  };
  const stored = { id: 'm1', type: 'TEXT', text: 'hi', mediaUrl: null as string | null, fileName: null };
  const prisma = {
    whatsAppNumber: { findUniqueOrThrow: jest.fn().mockResolvedValue(number) },
    message: { findFirst: jest.fn().mockResolvedValue({ id: 'm1' }) },
    numberOutage: { findFirst: jest.fn().mockResolvedValue(null) },
    conversation: { count: jest.fn().mockResolvedValue(1) },
  };
  const conversations = {
    loadCurrent: jest
      .fn()
      .mockResolvedValue({ id: 'c1', organizationId: 'org1', whatsappNumberId: 'n1', contact: { waId: '1' } }),
    recordOutboundPlaceholder: jest.fn((p: object) =>
      Promise.resolve({ message: { ...stored, ...p, id: 'm1' }, created: true }),
    ),
    claimForRetry: jest.fn().mockResolvedValue(stored),
    markMessageSent: jest.fn(async (id: string, waMessageId: string) => ({ id, status: 'SENT', waMessageId })),
    markMessageFailed: jest.fn(async (id: string, failure: object) => ({ id, status: 'FAILED', ...failure })),
    addressOf: jest.fn().mockResolvedValue({ to: '1' }),
    toDto: jest.fn(() => ({ canReply: true })),
    messageToDto: jest.fn((m) => m),
    stillOpen: jest.fn().mockResolvedValue([]),
    publish: jest.fn().mockResolvedValue(undefined),
  };
  const whatsapp = {
    sendText: jest.fn().mockResolvedValue({ waMessageId: 'wa1' }),
    sendMedia: jest.fn().mockResolvedValue({ waMessageId: 'wa1' }),
  };
  const realtime = { emitMessageCreated: jest.fn(), emitMessageUpdated: jest.fn() };
  const numbers = { tokenRefused: jest.fn().mockResolvedValue(true) };
  const storage = {
    save: jest.fn().mockResolvedValue('media/c1/a.png'),
    read: jest.fn().mockResolvedValue({ data: PNG, mimeType: 'image/png' }),
    remove: jest.fn(),
  };
  const svc = new MessagesService(
    prisma as never,
    conversations as never,
    whatsapp as never,
    realtime as never,
    storage as never,
    new CredentialsService({ get: () => '' } as never),
    numbers as never,
    { noteRefusal: jest.fn() } as never,
    {} as never,
    {} as never,
  );
  return { svc, prisma, conversations, whatsapp, realtime, storage, numbers };
}

describe('MessagesService', () => {
  it.each([
    [{ isActive: false }, /turned off/],
    [{ isConnected: false }, /not connected/],
  ])('refuses before storing or sending anything: %j', async (state, message) => {
    const { svc, conversations, whatsapp, realtime } = setup(state);
    await expect(svc.send(user, 'c1', { text: 'hi' })).rejects.toThrow(message);
    await expect(svc.retry(user, 'c1', 'm1')).rejects.toThrow(message);
    expect(conversations.recordOutboundPlaceholder).not.toHaveBeenCalled();
    expect(conversations.claimForRetry).not.toHaveBeenCalled();
    expect(whatsapp.sendText).not.toHaveBeenCalled();
    expect(realtime.emitMessageCreated).not.toHaveBeenCalled();
  });

  it('shows the message at once, then reports it sent', async () => {
    const { svc, realtime } = setup();
    expect(await svc.send(user, 'c1', { text: ' hi ' })).toMatchObject({ status: 'SENT' });
    expect(realtime.emitMessageCreated).toHaveBeenCalledTimes(1);
    expect(realtime.emitMessageUpdated).toHaveBeenCalledTimes(1);
  });

  it('returns a failed message with the reason when the provider refuses', async () => {
    const { svc, conversations, whatsapp } = setup();
    whatsapp.sendText.mockRejectedValue(new WhatsAppSendError('log', 'Not on WhatsApp.', true));
    expect(await svc.send(user, 'c1', { text: 'hi' })).toMatchObject({
      status: 'FAILED',
      reason: 'Not on WhatsApp.',
      canRetry: true,
    });
    expect(conversations.markMessageSent).not.toHaveBeenCalled();
  });

  it('logs a refusal with our message id and the code, not with the customer or the text', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { svc, whatsapp } = setup();
    const answer = { error: { code: 131026, message: 'Not delivered to 15550002001: hi' } };
    whatsapp.sendText.mockRejectedValue(refusedSend('Meta', 400, JSON.stringify(answer)));
    await svc.send(user, 'c1', { text: 'hi' });
    expect(warn.mock.calls).toEqual([['Message m1 not sent: Meta send failed: status 400, code 131026/-']]);
    warn.mockRestore();
  });

  it('marks the number only when Meta itself says that the access token is no longer good', async () => {
    const { svc, whatsapp, numbers } = setup();
    const send = async (err: unknown) => {
      whatsapp.sendText.mockRejectedValue(err);
      return (await svc.send(user, 'c1', { text: 'hi' })) as unknown as { reason: string; canRetry: boolean };
    };
    const refusal = (status: number, code?: number) => refusedSend('Meta', status, JSON.stringify({ error: { code } }));
    for (const other of [
      new Error('timeout'), refusal(401), refusal(403), refusal(429, 4), refusal(400, 80007), refusal(500, 190), refusal(403, 10), refusal(400, 131026),
    ]) {
      await send(other);
    }
    expect(numbers.tokenRefused).not.toHaveBeenCalled();
    expect(await send(refusal(401, 190))).toMatchObject({ canRetry: true, reason: expect.stringContaining('no longer accepts the access token') });
    expect(numbers.tokenRefused).toHaveBeenCalledTimes(1);
    numbers.tokenRefused.mockResolvedValue(false); // connected in another way, so a new token does not help
    expect((await send(refusal(401, 190))).reason).toContain('has expired');
  });

  it('does not offer another try when it is unknown whether the message was sent', async () => {
    const { svc, conversations, whatsapp } = setup();
    whatsapp.sendText.mockRejectedValue(new Error('socket hang up'));
    await svc.send(user, 'c1', { text: 'hi' });
    expect(conversations.markMessageFailed).toHaveBeenCalledWith('m1', {
      reason: OUTCOME_UNKNOWN,
      canRetry: false,
    });
  });

  it('does not send a repeated request twice', async () => {
    const { svc, conversations, whatsapp, realtime } = setup();
    conversations.recordOutboundPlaceholder.mockResolvedValue({ message: { id: 'm1' }, created: false } as never);
    expect(await svc.send(user, 'c1', { text: 'hi', clientId: 'abcdefgh' })).toEqual({ id: 'm1' });
    expect(whatsapp.sendText).not.toHaveBeenCalled();
    expect(realtime.emitMessageCreated).not.toHaveBeenCalled();
  });

  describe('retry', () => {
    it('sends the same message again', async () => {
      const { svc, conversations, whatsapp } = setup();
      await svc.retry(user, 'c1', 'm1');
      expect(whatsapp.sendText).toHaveBeenCalledTimes(1);
      expect(conversations.recordOutboundPlaceholder).not.toHaveBeenCalled();
    });

    it('sends nothing when the message cannot be claimed', async () => {
      const { svc, prisma, conversations, whatsapp } = setup();
      conversations.claimForRetry.mockResolvedValue(null);
      await expect(svc.retry(user, 'c1', 'm1')).rejects.toBeInstanceOf(ConflictException);
      prisma.message.findFirst.mockResolvedValue(null);
      await expect(svc.retry(user, 'c1', 'other')).rejects.toBeInstanceOf(NotFoundException);
      expect(whatsapp.sendText).not.toHaveBeenCalled();
    });
  });

  describe('sendMedia', () => {
    const file = { originalname: 'a.png', mimetype: 'image/png', size: PNG.length, buffer: PNG };

    it('stores and sends the file with its caption', async () => {
      const { svc, storage, whatsapp } = setup();
      await svc.sendMedia(user, 'c1', file, { caption: 'Look' });
      expect(storage.save).toHaveBeenCalledWith('c1', PNG, 'image/png');
      expect(whatsapp.sendMedia).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'image', caption: 'Look', mimeType: 'image/png' }),
      );
    });

    it('refuses a file that is not what it claims to be', async () => {
      const { svc, storage } = setup();
      const fake = { ...file, buffer: Buffer.from('<html></html>') };
      await expect(svc.sendMedia(user, 'c1', fake, {})).rejects.toThrow();
      expect(storage.save).not.toHaveBeenCalled();
    });

    it('removes the second copy of a repeated upload', async () => {
      const { svc, conversations, storage, whatsapp } = setup();
      conversations.recordOutboundPlaceholder.mockResolvedValue({ message: { id: 'm1' }, created: false } as never);
      await svc.sendMedia(user, 'c1', file, { clientId: 'abcdefgh' });
      expect(storage.remove).toHaveBeenCalledWith('media/c1/a.png');
      expect(whatsapp.sendMedia).not.toHaveBeenCalled();
    });
  });
});
