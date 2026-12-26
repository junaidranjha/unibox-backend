import type { Prisma, WhatsAppNumber } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { MetaMessage, MetaWebhookValue } from 'src/whatsapp/whatsapp.types';

/**
 * Meta leaves out the phone number of some customers with a username and names them only by a
 * business-scoped user id:
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
 *
 * Our chats are found by phone number, so such a message cannot be shown yet. It is kept apart, so that
 * nobody else's message waits for it, for as long as an event that could not be handled.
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
  // The event as if it held only this message, ready to be handled once chats can do without a number.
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
