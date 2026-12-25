import { BadRequestException } from '@nestjs/common';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { MessagesService } from './messages.service';

const user = { userId: 'u1', organizationId: 'org1' } as AuthenticatedUser;

function setup(isActive: boolean) {
  const prisma = {
    whatsAppNumber: { findUniqueOrThrow: jest.fn().mockResolvedValue({ provider: 'META', isActive }) },
  };
  const conversations = {
    loadAccessible: jest.fn().mockResolvedValue({ whatsappNumberId: 'n1', contact: { waId: '1' } }),
    recordOutboundPlaceholder: jest.fn().mockResolvedValue({ id: 'm1' }),
    markMessageSent: jest.fn(),
    markMessageFailed: jest.fn(async (id: string, errorMessage: string) => ({ id, errorMessage })),
    messageToDto: jest.fn((m) => m),
  };
  const whatsapp = { sendText: jest.fn() };
  const realtime = { emitMessageCreated: jest.fn(), emitMessageUpdated: jest.fn() };
  const svc = new MessagesService(
    prisma as never,
    conversations as never,
    whatsapp as never,
    realtime as never,
  );
  return { svc, conversations, whatsapp, realtime };
}

describe('MessagesService.send', () => {
  it('refuses an inactive number before storing or sending anything', async () => {
    const { svc, conversations, whatsapp, realtime } = setup(false);
    await expect(svc.send(user, 'c1', { text: 'hi' })).rejects.toThrow(/disabled or disconnected/);
    expect(conversations.recordOutboundPlaceholder).not.toHaveBeenCalled();
    expect(whatsapp.sendText).not.toHaveBeenCalled();
    expect(realtime.emitMessageCreated).not.toHaveBeenCalled();
  });

  it('marks the message failed when the provider refuses', async () => {
    const { svc, conversations, whatsapp } = setup(true);
    whatsapp.sendText.mockRejectedValue(new Error('not configured'));
    await expect(svc.send(user, 'c1', { text: 'hi' })).rejects.toBeInstanceOf(BadRequestException);
    expect(conversations.markMessageFailed).toHaveBeenCalledWith('m1', 'not configured');
    expect(conversations.markMessageSent).not.toHaveBeenCalled();
  });
});
