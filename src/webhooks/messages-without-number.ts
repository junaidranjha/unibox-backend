import { WhatsAppProvider, type Prisma, type WhatsAppNumber } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { WebhookEventData } from 'src/queues/queue.constants';
import type { MetaMessage, MetaWebhookValue } from 'src/whatsapp/whatsapp.types';

/**
 * Meta leaves out the phone number of some customers with a username and names them only by a
 * business-scoped user id:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
 *
 * While HIDDEN_NUMBERS_ENABLED is off, such a message of somebody without a chat here is kept apart, for as long
 * as an event that could not be handled. `playIn` handles it once the switch is on.
 */
export async function setAside(
  prisma: PrismaService,
  { id: whatsappNumberId, organizationId }: WhatsAppNumber,
  value: MetaWebhookValue,
  field: 'messages' | 'message_echoes',
  msg: MetaMessage,
  receivedAt: Date,
): Promise<boolean> {
  const userId = field === 'messages' ? msg.from_user_id : msg.to_user_id;
  // The event as if it held only this message, ready to be handled later.
  const data: MetaWebhookValue = {
    metadata: value.metadata,
    contacts: value.contacts?.filter((c) => userId && c?.user_id === userId),
    [field]: [msg],
  };
  const aboutId = msg.edit?.original_message_id ?? msg.id;
  const { count } = await prisma.messageWithoutNumber.createMany({
    data: [
      {
        organizationId,
        whatsappNumberId,
        waMessageId: msg.id,
        aboutId,
        data: data as unknown as Prisma.InputJsonValue,
        receivedAt,
      },
    ],
    skipDuplicates: true, // the provider sent the event twice
  });
  // After saving, so that a deletion that comes at the same moment is not missed (see forgetSetAside).
  const deleted = await prisma.deletedMessageId.findFirst({ where: { whatsappNumberId, waMessageId: aboutId } });
  if (deleted) await forgetSetAside(prisma, whatsappNumberId, aboutId);
  return count > 0 && !deleted;
}

/** The customer deleted a message: drop it and its edits. Call after the deletion is remembered. */
export async function forgetSetAside(
  prisma: PrismaService,
  whatsappNumberId: string,
  aboutId: string,
): Promise<void> {
  await prisma.messageWithoutNumber.deleteMany({ where: { whatsappNumberId, aboutId } });
}

const AT_ONCE = 200;

/** Handle messages that were set aside, oldest first, as if they had just come. Again after any failure. */
export async function playIn(prisma: PrismaService): Promise<void> {
  const rows = await prisma.messageWithoutNumber.findMany({
    orderBy: { receivedAt: 'asc' },
    take: AT_ONCE,
    include: { whatsappNumber: { select: { provider: true, wabaId: true } } },
  });
  for (const { id, data, receivedAt, whatsappNumber } of rows) {
    const value = data as unknown as MetaWebhookValue;
    const field = value.message_echoes ? 'smb_message_echoes' : 'messages';
    const event: WebhookEventData = {
      kind: 'meta',
      source: whatsappNumber.provider === WhatsAppProvider.THREESIXTYDIALOG ? 'THREESIXTYDIALOG' : 'META',
      receivedAt: receivedAt.toISOString(),
      payload: {
        object: 'whatsapp_business_account',
        entry: [{ id: whatsappNumber.wabaId ?? '', changes: [{ field, value }] }],
      },
    };
    // Both or neither, so that a message is never lost and never waits twice.
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.messageWithoutNumber.deleteMany({ where: { id } });
      if (count === 0) return;
      await tx.webhookEvent.create({
        data: { data: event as unknown as Prisma.InputJsonValue, receivedAt, nextTryAt: new Date() },
      });
    });
  }
}
