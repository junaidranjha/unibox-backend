import { ConflictException } from '@nestjs/common';
import { MessageDirection, type Conversation, type Prisma } from '@prisma/client';
import { isMetaNotice } from './message-content';

/** A chat with this contact can be about to be opened, on any number. Then it is there after this, or comes after us. */
const lock = (tx: Prisma.TransactionClient, id: string) => tx.$queryRaw`SELECT "id" FROM "Contact" WHERE "id" = ${id} FOR UPDATE`;
const isUsed = async (tx: Prisma.TransactionClient, contactId: string): Promise<boolean> =>
  (await tx.conversation.count({ where: { contactId } })) > 0;

/** A chat of this contact went to another one of the same person. What they agreed to and their name go along. */
export async function takeAlong(tx: Prisma.TransactionClient, contactId: string, into: string): Promise<void> {
  await lock(tx, contactId);
  const [contact, before] = await Promise.all([
    tx.contact.findUnique({ where: { id: contactId }, include: { permissions: true } }),
    tx.contactPermission.findMany({ where: { contactId: into } }),
  ]);
  if (!contact) return;
  const isThere = (p: { at: Date; userId: string | null; whatsappNumberId: string | null }): boolean =>
    before.some((b) => +b.at === +p.at && b.userId === p.userId && b.whatsappNumberId === p.whatsappNumberId);
  await tx.contactPermission.createMany({
    data: contact.permissions.filter((p) => !isThere(p)).map(({ organizationId, userId, whatsappNumberId, at }) => ({ organizationId, contactId: into, userId, whatsappNumberId, at })),
  });
  if (contact.name) await tx.contact.updateMany({ where: { id: into, name: null }, data: { name: contact.name } });
  if (!(await isUsed(tx, contactId))) await tx.contact.delete({ where: { id: contactId } });
}

/** The same, but only once no chat is left there: until then it may be about somebody else. */
export async function forgetIfUnused(tx: Prisma.TransactionClient, contactId: string, into: string): Promise<void> {
  await lock(tx, contactId);
  if (!(await isUsed(tx, contactId))) await takeAlong(tx, contactId, into);
}

type FirstContact = Pick<Conversation, 'id' | 'organizationId' | 'contactId' | 'whatsappNumberId' | 'customerWroteAt'>;

/** They never wrote in this chat, and nobody has said for this number that they agreed to be written to. */
export async function needsPermission(db: Pick<Prisma.TransactionClient, 'contactPermission' | 'message'>, conv: FirstContact): Promise<boolean> {
  const { id: conversationId, organizationId, contactId, whatsappNumberId, customerWroteAt } = conv;
  if (customerWroteAt || (await db.contactPermission.count({ where: { organizationId, contactId, whatsappNumberId } }))) return false;
  // What came with the chats of a phone does not count as their last word, but they did write.
  const theirs = await db.message.findMany({ where: { organizationId, conversationId, direction: MessageDirection.INBOUND }, select: { metadata: true }, take: 20 });
  return !theirs.some((m) => !isMetaNotice(m.metadata));
}

/** Every way in which an approved message goes out comes through here, in the transaction that marks it as being sent. */
export async function checkPermission(tx: Prisma.TransactionClient, conversationId: string, said?: { agreed?: boolean; userId: string | null }): Promise<void> {
  const conv = await tx.conversation.findUnique({ where: { id: conversationId } });
  if (!conv || !(await needsPermission(tx, conv))) return;
  if (!said?.agreed) {
    throw new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      code: 'NOT_AGREED',
      message: 'Nothing was sent. Say first that they agreed to get WhatsApp messages from you.',
    });
  }
  const { organizationId, contactId, whatsappNumberId } = conv;
  await tx.contactPermission.create({ data: { organizationId, contactId, whatsappNumberId, userId: said.userId } });
}
