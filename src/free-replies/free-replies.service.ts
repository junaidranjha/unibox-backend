import { ConflictException, Injectable, Logger, NotFoundException, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ReplyPrice, Role, WhatsAppProvider, type WhatsAppNumber } from '@prisma/client';
import { isTimeZone } from 'src/common/clock';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import { PAYMENT_MISSING } from 'src/whatsapp/send-error';
import type { MetaMessageStatus } from 'src/whatsapp/whatsapp.types';
import type { FreeRepliesDto } from './dto/free-replies.dto';
import { ENDING, FREE_REPLIES, LOW, monthAt, priceOf, stateOf, type FreeState } from './free-replies';
import { zoneOfMeta } from './meta-time-zones';

const HOUR = 60 * 60_000;
/** The month before stays, for an event that comes late. */
const KEEP_MS = 62 * 24 * HOUR;
type OfMeta = Pick<WhatsAppNumber, 'id' | 'organizationId' | 'provider' | 'wabaId' | 'phoneNumberId'>;

/**
 * The 1,000 replies a month that Meta gives every number. We count what Meta says it delivered for free, never our own
 * sends: only Meta knows what a message was. Another program that uses the same number is not in it, but when Meta
 * charges, or refuses for lack of a payment method, that is certain whatever we counted.
 */
@Injectable()
export class FreeRepliesService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(FreeRepliesService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.forgetOld(), HOUR);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async forgetOld(now = Date.now()): Promise<void> {
    try {
      await this.prisma.deliveredReply.deleteMany({ where: { createdAt: { lt: new Date(now - KEEP_MS) } } });
    } catch (err) {
      this.logger.error(`Old replies not deleted: ${(err as Error).message}`);
    }
  }

  // ---------- what Meta tells us ----------

  /**
   * One event about a message sent from here. The price stands in the event that it was sent, or in one of those that
   * it was delivered or read, so each adds what it knows. A message is counted once both are known.
   */
  async noteStatus(number: OfMeta, status: MetaMessageStatus, receivedAt: Date): Promise<void> {
    if (number.provider !== WhatsAppProvider.META) return;
    const isDelivered = status.status === 'delivered' || status.status === 'read';
    const price = priceOf(status.pricing);
    if (!isDelivered && status.status !== 'sent') return;
    const at = new Date(Number(status.timestamp) * 1000 || receivedAt);
    const deliveredAt = isDelivered ? at : null;
    // What is said about the delivered message counts more than what was expected when it was sent.
    const [row] = await this.prisma.$queryRaw<{ price: ReplyPrice | null; deliveredAt: Date | null; sentAt: Date }[]>`
      INSERT INTO "DeliveredReply" AS d ("whatsappNumberId", "waMessageId", "price", "deliveredAt", "sentAt")
      VALUES (${number.id}, ${status.id}, ${price}::"ReplyPrice", ${deliveredAt}::timestamp, ${at}::timestamp)
      ON CONFLICT ("whatsappNumberId", "waMessageId") DO UPDATE SET
        "price" = CASE WHEN EXCLUDED."deliveredAt" IS NULL THEN COALESCE(d."price", EXCLUDED."price") ELSE COALESCE(EXCLUDED."price", d."price") END,
        "deliveredAt" = LEAST(d."deliveredAt", EXCLUDED."deliveredAt"),
        "sentAt" = LEAST(d."sentAt", EXCLUDED."sentAt")
      WHERE (EXCLUDED."price" IS NOT NULL AND EXCLUDED."price" IS DISTINCT FROM d."price")
        OR EXCLUDED."deliveredAt" < COALESCE(d."deliveredAt", 'infinity'::timestamp)
        OR EXCLUDED."sentAt" < d."sentAt"
      RETURNING "price", "deliveredAt", "sentAt"`;
    if (!row?.price || !row.deliveredAt) return; // nothing new, or not both yet
    if (row.price === ReplyPrice.CHARGED) {
      if (await this.provePayment(number, row.sentAt)) await this.announce(number);
    } else if ((await this.endRefusal(number, row.sentAt)) || (await this.isWorthTelling(number))) this.realtime.emitNumberUpdated(number.organizationId, number.id);
  }

  /** Whether that is news. A reply sent before the refusal can be delivered long after it, and proves nothing. */
  private async endRefusal(number: OfMeta, sentAt: Date): Promise<boolean> {
    const where = { whatsappNumberId: number.id, refusedAt: { lt: sentAt } };
    return (await this.prisma.replyCount.updateMany({ where, data: { refusedAt: null } })).count > 0;
  }

  /** The count changes with every reply. Open pages ask again only when it starts to matter. */
  private async isWorthTelling(number: OfMeta): Promise<boolean> {
    const { from } = monthAt((await this.account(number))?.timeZone ?? null, new Date());
    const free = await this.prisma.deliveredReply.count({
      where: { whatsappNumberId: number.id, price: ReplyPrice.FREE, deliveredAt: { gte: from } },
    });
    return free === FREE_REPLIES - LOW || (free >= FREE_REPLIES - ENDING && free <= FREE_REPLIES);
  }

  /**
   * Meta did not take or not deliver a reply. `waMessageId` when an event says so: another program may use the same
   * number, and what is refused there says nothing about the replies from here.
   */
  async noteRefusal(number: OfMeta, code: number | undefined, at: Date, waMessageId?: string): Promise<void> {
    if (number.provider !== WhatsAppProvider.META || code !== PAYMENT_MISSING) return;
    if (waMessageId && !(await this.isReplyFromHere(number, waMessageId))) return;
    const account = await this.account(number);
    // From before it was put right.
    if ((account?.paymentAt && account.paymentAt > at) || (await this.isDeliveredSince(number.id, at))) return;
    await this.prisma.metaAccount.updateMany({ where: { ...accountOf(number), paymentAt: { lte: at } }, data: { paymentAt: null } });
    const where = { whatsappNumberId: number.id };
    const known = (await this.prisma.replyCount.findUnique({ where }))?.refusedAt;
    // Still the same trouble keeps its time, so that whoever closed the notice does not get it again with every reply.
    const isSame =
      known && known >= monthAt(account?.timeZone ?? null, at).from && !account?.paymentAt && !(await this.isDeliveredSince(number.id, known));
    if (isSame) return;
    await this.prisma.replyCount.upsert({ where, create: { ...where, refusedAt: at }, update: { refusedAt: at } });
    await this.announce(number);
  }

  private async isReplyFromHere({ id }: OfMeta, waMessageId: string): Promise<boolean> {
    const conversation = { whatsappNumberId: id };
    if ((await this.prisma.message.count({ where: { waMessageId, conversation, approvedMessageId: null } })) > 0) return true;
    return (await this.prisma.sentReaction.count({ where: { waId: waMessageId, message: { conversation } } })) > 0;
  }

  private async isDeliveredSince(whatsappNumberId: string, at: Date): Promise<boolean> {
    return (await this.prisma.deliveredReply.count({ where: { whatsappNumberId, price: { not: null }, deliveredAt: { not: null }, sentAt: { gt: at } } })) > 0;
  }

  /** `id` is Meta's own number of a time zone. */
  async noteTimeZone(number: OfMeta, id: number | null): Promise<void> {
    if (id === null) return;
    const timeZone = zoneOfMeta(id);
    if (!timeZone || !isTimeZone(timeZone)) {
      this.logger.warn(`Time zone ${id} of the account of number ${number.id} is not known`);
      return;
    }
    if ((await this.account(number))?.timeZone === timeZone) return;
    await this.saveAccount(number, { timeZone });
    await this.announce(number);
  }

  // ---------- what people see and say ----------

  /** For the official numbers this person sees. Others have no such limit, so they are not in it. */
  async list(viewer: AuthenticatedUser, now = new Date()): Promise<FreeRepliesDto[]> {
    const numbers = await this.prisma.whatsAppNumber.findMany({
      where: { AND: [visibleNumbersWhere(viewer), { provider: WhatsAppProvider.META }] },
      select: { id: true, organizationId: true, provider: true, wabaId: true, phoneNumberId: true, createdAt: true, linkChangedAt: true, replyCount: { include: { askedBy: { select: { name: true } } } } },
    });
    if (numbers.length === 0) return [];
    const saved = await this.prisma.metaAccount.findMany({ where: { organizationId: viewer.organizationId } });
    const about = numbers.map((n) => {
      const account = saved.find((a) => a.wabaId === accountOf(n).wabaId);
      return { n, account, ...monthAt(account?.timeZone ?? null, now) };
    });
    const [counts, hidden] = await Promise.all([
      this.prisma.deliveredReply.groupBy({
        by: ['whatsappNumberId', 'price'],
        where: { price: { not: null }, OR: about.map(({ n, from, to }) => ({ whatsappNumberId: n.id, deliveredAt: { gte: from, lt: to } })) },
        _count: true,
        _max: { deliveredAt: true, sentAt: true },
      }),
      this.prisma.hiddenNotice.findMany({ where: { membershipId: viewer.membershipId, key: { startsWith: KEY } }, select: { key: true, hiddenAt: true } }),
    ]);
    return about.flatMap(({ n, account, month, from, to }) => {
      const of = (price: ReplyPrice) => counts.find((c) => c.whatsappNumberId === n.id && c.price === price);
      const last = (price: ReplyPrice): number => of(price)?._max.deliveredAt?.getTime() ?? 0;
      const lastCounted = Math.max(last(ReplyPrice.FREE), last(ReplyPrice.CHARGED));
      const lastSent = Math.max(...counts.filter((c) => c.whatsappNumberId === n.id).map((c) => c._max.sentAt?.getTime() ?? 0), 0);
      if (last(ReplyPrice.EXEMPT) > lastCounted) return []; // no limit either
      const refusedAt = n.replyCount?.refusedAt ?? null;
      const free = Math.min(of(ReplyPrice.FREE)?._count ?? 0, FREE_REPLIES);
      const isCharged = last(ReplyPrice.CHARGED) > 0;
      // Both can be known when they came at the same moment. The newer one counts.
      const hasPayment = !!account?.paymentAt && !(refusedAt && refusedAt >= account.paymentAt);
      const isRefused = !!refusedAt && refusedAt >= from && refusedAt < to && !hasPayment && lastSent <= refusedAt.getTime();
      const state = stateOf({ free, isCharged, isRefused, hasPayment, isZoneKnown: !!account?.timeZone });
      // While it was not connected here, another program may have used some.
      const start = new Date(Math.max(...[n.replyCount?.countedFrom ?? n.createdAt, n.linkChangedAt].map(Number)));
      const key = keyOf(n.id, state, month, refusedAt);
      const asked = n.replyCount?.askedAt && n.replyCount.askedAt.getTime() > now.getTime() - HOUR ? n.replyCount : null;
      return [
        {
          numberId: n.id,
          state,
          used: isCharged ? FREE_REPLIES : free,
          month,
          endsAt: to,
          countedFrom: start > from ? start : null,
          hasPayment,
          // Somebody who asks after that brings it back.
          isHidden: hidden.some((h) => h.key === key && !(asked?.askedAt && asked.askedAt > h.hiddenAt)),
          askedAt: asked?.askedAt ?? null,
          askedById: asked?.askedById ?? null,
          askedByName: asked?.askedBy?.name ?? null,
        },
      ];
    });
  }

  /** Somebody says that Meta can charge. It holds for all numbers of that account, until Meta refuses a reply. */
  async sayPaid(organizationId: string, numberId: string): Promise<void> {
    const number = await this.prisma.whatsAppNumber.findFirst({ where: { id: numberId, organizationId, provider: WhatsAppProvider.META } });
    if (!number) throw new NotFoundException('WhatsApp number not found');
    if (await this.provePayment(number, new Date())) await this.announce(number);
  }

  /** Only owners and admins can do something about it. Asking again within the hour changes nothing. */
  async ask(viewer: AuthenticatedUser, numberId: string): Promise<void> {
    const { organizationId, userId } = viewer;
    const now = (await this.list(viewer)).find((f) => f.numberId === numberId);
    if (!now) throw new NotFoundException('WhatsApp number not found');
    if (now.state !== 'OUT' && now.state !== 'REFUSED') throw new ConflictException('Replies from this number are delivered again.');
    await this.prisma.replyCount.createMany({ data: [{ whatsappNumberId: numberId }], skipDuplicates: true });
    const { count } = await this.prisma.replyCount.updateMany({
      where: { whatsappNumberId: numberId, OR: [{ askedAt: null }, { askedAt: { lte: new Date(Date.now() - HOUR) } }] },
      data: { askedAt: new Date(), askedById: userId },
    });
    if (count === 0) return;
    const [{ name }, managers] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } }),
      this.prisma.membership.findMany({ where: { organizationId, role: { in: [Role.OWNER, Role.ADMIN] }, userId: { not: userId } }, select: { userId: true } }),
    ]);
    this.realtime.emitNumberUpdated(organizationId, numberId);
    this.realtime.emitNumberAsked(organizationId, managers.map((m) => m.userId), { numberId, askedByName: name });
  }

  /** Close the notice above the inbox, for this person only. `state` is what they saw: it may have changed since. */
  async hide(viewer: AuthenticatedUser, numberId: string, state: FreeState): Promise<void> {
    const now = (await this.list(viewer)).find((f) => f.numberId === numberId);
    if (!now) throw new NotFoundException('WhatsApp number not found');
    if (now.state !== state) return;
    const count = await this.prisma.replyCount.findUnique({ where: { whatsappNumberId: numberId } });
    const key = keyOf(numberId, state, now.month, count?.refusedAt ?? null);
    if (!key) return;
    const { membershipId } = viewer;
    await this.prisma.hiddenNotice.upsert({
      where: { membershipId_key: { membershipId, key } },
      create: { membershipId, whatsappNumberId: numberId, key },
      update: { hiddenAt: new Date() },
    });
  }

  // ---------- the account at Meta ----------

  private account(number: OfMeta) {
    return this.prisma.metaAccount.findUnique({ where: { organizationId_wabaId: accountOf(number) } });
  }

  private async saveAccount(number: OfMeta, data: { timeZone?: string; paymentAt?: Date }): Promise<void> {
    const id = accountOf(number);
    await this.prisma.metaAccount.upsert({ where: { organizationId_wabaId: id }, create: { ...id, ...data }, update: data });
  }

  /** Whether that is news. A reply sent before the last refusal proves nothing about now. */
  private async provePayment(number: OfMeta, at: Date): Promise<boolean> {
    const known = (await this.account(number))?.paymentAt;
    const { organizationId, wabaId } = number;
    const refusedSince = (since: Date) =>
      this.prisma.replyCount.count({ where: { refusedAt: { gte: since }, whatsappNumber: wabaId ? { organizationId, wabaId } : { id: number.id } } });
    if ((known && (await refusedSince(known)) === 0) || (await refusedSince(at)) > 0) return false;
    await this.saveAccount(number, { paymentAt: at });
    return true;
  }

  /** The payment method and the time zone belong to the account, so to all its numbers. */
  private async announce(number: OfMeta): Promise<void> {
    const { organizationId, wabaId } = number;
    const same = wabaId ? await this.prisma.whatsAppNumber.findMany({ where: { organizationId, wabaId }, select: { id: true } }) : [number];
    for (const { id } of same) this.realtime.emitNumberUpdated(organizationId, id);
  }
}

const KEY = 'free:';
/** Only these stand above the inbox. "Ending" and "used up" come back next month, "refused" when it happens anew. */
const keyOf = (numberId: string, state: FreeState, month: string, refusedAt: Date | null): string | null =>
  state === 'ENDING'
    ? `${KEY}${numberId}:${month}`
    : state === 'OUT'
      ? `${KEY}${numberId}:${month}:out`
      : state === 'REFUSED' && refusedAt
        ? `${KEY}${numberId}:${refusedAt.toISOString()}`
        : null;

const accountOf = ({ organizationId, wabaId, phoneNumberId }: OfMeta) => ({ organizationId, wabaId: wabaId ?? phoneNumberId });
