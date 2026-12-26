import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { LinkedCause, OutageResult, Role, TestAnswer, WhatsAppProvider, type NumberOutage, type NumberTest } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { visibleConversationsWhere, visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import {
  TEST_NOTICES,
  type ListedNumberDto,
  type NumberGapDto,
  type NumberOutageDto,
  type NumberTestDto,
  type TestNotice,
} from './dto/number-outage.dto';
import { NumberEmailsService, type OutageEmail } from './number-emails.service';
import type { WhatsAppNumberDto } from './dto/whatsapp-number.dto';
import {
  causeOf,
  FAILED_TEST,
  GAP_SHOWN_MS,
  isDoubted,
  isOut,
  lockNumber,
  MAY_MISS,
  missingFrom,
  notExpired,
  TEST_WAIT_MS,
  unfinishedCheck,
  UNRESOLVED,
} from './number-outages';

const HOUR = 60 * 60_000;
const ASK_AGAIN_MS = HOUR;
/** "Hide this today": over the rest of a working day, and back on the next one. */
const QUIET_HIDDEN_MS = 16 * HOUR;
const TEST_SHOWN_MS = 24 * HOUR;
/** Somebody should look on the phone after these. */
const MISSING: OutageResult[] = [OutageResult.NOT_SHARED, OutageResult.NOTHING];
const MANAGERS = { in: [Role.OWNER, Role.ADMIN] };

const PEOPLE = {
  checker: { select: { name: true } },
  askedBy: { select: { name: true } },
} as const;
/** Who asked for help. That counts for the number, also when it came back meanwhile and stopped again. */
type Asked = Pick<NumberOutage, 'askedAt' | 'askedById'> & { askedBy: { name: string } | null };
type Row = NumberOutage & { checker: { name: string } | null; askedBy: { name: string } | null };
type Test = NumberTest & { user: { name: string } | null };

/** One notice for one event. Whatever is new about it has another key, so it shows again. */
const keyOf = (o: Pick<NumberOutage, 'id' | 'cause' | 'linkedCause' | 'endedAt' | 'result'>): string =>
  `${o.id}:${o.endedAt ? o.result : causeOf(o)}`;
const quietKey = (numberId: string, since: Date): string => `quiet:${numberId}:${since.toISOString()}`;
const testKey = (id: string, notice: TestNotice): string => `test:${id}:${notice}`;

/** What people see of numbers that stopped working, and what they do about it. */
@Injectable()
export class NumberOutagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
    private readonly emails: NumberEmailsService,
  ) {}

  /**
   * Add what this person should know about each number. One that is turned off is nobody's problem. Only a
   * lost test message is told all the same: customers can still write to it, and an email spoke of it.
   */
  async addTo(viewer: AuthenticatedUser, numbers: WhatsAppNumberDto[]): Promise<ListedNumberDto[]> {
    const ids = numbers.filter((n) => n.isActive).map((n) => n.id);
    const rows = await this.prisma.numberOutage.findMany({
      where: {
        organizationId: viewer.organizationId,
        whatsappNumberId: { in: numbers.map((n) => n.id) },
        OR: [
          { endedAt: null, AND: [notExpired(), { OR: [{ whatsappNumberId: { in: ids } }, { linkedCause: LinkedCause.TEST }] }] },
          { whatsappNumberId: { in: ids }, endedAt: { gt: new Date(Date.now() - GAP_SHOWN_MS) }, ...MAY_MISS },
        ],
      },
      orderBy: { endedAt: 'desc' },
      include: PEOPLE,
    });
    const quiet = await this.prisma.whatsAppNumber.findMany({
      where: { id: { in: ids }, isConnected: true, quietSince: { not: null } },
      select: { id: true, quietSince: true },
    });
    const testsSince = new Date(Date.now() - TEST_SHOWN_MS);
    const tests = await this.prisma.numberTest.findMany({
      where: {
        whatsappNumberId: { in: ids },
        // An earlier one that failed says what the message that arrived now means.
        OR: [{ sentAt: { gt: testsSince } }, { arrivedAt: { gt: testsSince }, answer: TestAnswer.TWO_TICKS }],
      },
      orderBy: { sentAt: 'desc' },
      include: { user: { select: { name: true } } },
    });
    const withNotices = [...new Set([...rows, ...tests].map((r) => r.whatsappNumberId).concat(quiet.map((q) => q.id)))];
    const hidden = withNotices.length
      ? await this.prisma.hiddenNotice.findMany({
          where: { membershipId: viewer.membershipId, whatsappNumberId: { in: withNotices } },
        })
      : [];
    const hiddenAt = new Map(hidden.map((h) => [h.key, h.hiddenAt]));
    const asked: (Asked & { whatsappNumberId: string })[] = rows.length
      ? await this.prisma.numberOutage.findMany({
          where: { whatsappNumberId: { in: rows.map((r) => r.whatsappNumberId) }, askedAt: { gt: anHourAgo() } },
          orderBy: { askedAt: 'desc' },
          include: { askedBy: PEOPLE.askedBy },
        })
      : [];
    const managers = rows.length ? await this.managerIds(viewer.organizationId) : new Set<string>();
    const emails = await this.emails.about(rows.filter((r) => !r.endedAt && ids.includes(r.whatsappNumberId)));
    const failed = await this.lastFailedTests(rows.filter((r) => !r.endedAt && isDoubted(causeOf(r))));

    return Promise.all(
      numbers.map(async (n) => {
        const own = rows.filter((r) => r.whatsappNumberId === n.id);
        const open = own.find((r) => !r.endedAt);
        // The last one, and with it everything before that nobody has checked yet. Without a phone nobody can.
        const hasPhone = !!n.phoneApp || n.provider === WhatsAppProvider.UNOFFICIAL;
        const gaps = own
          .filter((r) => r.endedAt)
          .filter((r, i) => !r.checkedAt && (i === 0 || (hasPhone && UNRESOLVED.includes(r.result!))));
        // Disconnected here since then: nobody expects messages.
        const showsGap = gaps.length > 0 && (n.isConnected || open);
        const latest = asked.find((a) => a.whatsappNumberId === n.id);
        const out = open && isOut({ isConnected: n.isConnected, onPhoneApp: !!n.phoneApp }, open) ? open : null;
        const quietSince = quiet.find((q) => q.id === n.id)?.quietSince;
        return {
          ...n,
          outage: out ? this.outageDto(viewer, out, latest ?? out, failed.get(n.id), emails.get(out.id), hiddenAt) : null,
          gap: showsGap ? await this.gapDto(viewer, gaps, hiddenAt, managers) : null,
          quiet:
            quietSince && !out
              ? {
                  since: quietSince,
                  isHidden: (hiddenAt.get(quietKey(n.id, quietSince))?.getTime() ?? 0) > Date.now() - QUIET_HIDDEN_MS,
                }
              : null,
          test: this.testDto(viewer, tests.filter((t) => t.whatsappNumberId === n.id), hiddenAt),
        };
      }),
    );
  }

  private async lastFailedTests(doubted: Row[]): Promise<Map<string, Test>> {
    const last = await Promise.all(
      doubted.map((o) =>
        this.prisma.numberTest.findFirst({
          where: { whatsappNumberId: o.whatsappNumberId, ...FAILED_TEST },
          orderBy: { sentAt: 'desc' },
          include: { user: { select: { name: true } } },
        }),
      ),
    );
    return new Map(last.filter((t) => t !== null).map((t) => [t.whatsappNumberId, t]));
  }

  /** `tests` are those of one number, the newest first. */
  private testDto(viewer: AuthenticatedUser, tests: Test[], hiddenAt: Map<string, Date>): NumberTestDto | null {
    const hiddenOf = (t: Test) => TEST_NOTICES.filter((notice) => hiddenAt.has(testKey(t.id, notice)));
    const recent = tests.filter((t) => t.sentAt.getTime() > Date.now() - TEST_SHOWN_MS);
    const own = recent.find((t) => t.userId === viewer.userId);
    // Waiting, a question to answer, or the result: more important to you than what others did since then.
    const isYours = own && (own.arrivedAt ? !hiddenOf(own).includes('ARRIVED') : !own.answer);
    const t = isYours ? own : recent[0];
    if (!t) return null;
    return {
      id: t.id,
      sentAt: t.sentAt,
      waitUntil: new Date(t.sentAt.getTime() + TEST_WAIT_MS),
      byId: t.userId,
      byName: t.user?.name ?? null,
      answer: t.answer,
      arrivedAt: t.arrivedAt,
      // A message that arrives ends every test before it at the same moment.
      isAgain:
        !!t.arrivedAt &&
        tests.some((x) => x.answer === TestAnswer.TWO_TICKS && x.arrivedAt?.getTime() === t.arrivedAt!.getTime()),
      hidden: hiddenOf(t),
    };
  }

  private outageDto(
    viewer: AuthenticatedUser,
    o: Row,
    { askedAt, askedById, askedBy }: Asked,
    test: Test | undefined,
    email: OutageEmail | undefined,
    hiddenAt: Map<string, Date>,
  ): NumberOutageDto {
    const hidden = hiddenAt.get(keyOf(o));
    // Somebody asks for help: that is new to whoever can help.
    const isAskedSince = viewer.role !== Role.AGENT && !!askedAt && !!hidden && askedAt > hidden;
    return {
      id: o.id,
      cause: causeOf(o),
      since: o.startedAt,
      email: email ?? null,
      until: o.until,
      test: test ? { sentAt: test.sentAt, byId: test.userId, byName: test.user?.name ?? null } : null,
      askedAt,
      askedById,
      askedByName: askedBy?.name ?? null,
      canAsk: !askedAt || askedAt <= anHourAgo(),
      isHidden: !!hidden && !isAskedSince,
    };
  }

  /** `gaps` are shown as one, from the start of the first to the end of the last. */
  private async gapDto(
    viewer: AuthenticatedUser,
    gaps: Row[],
    hiddenAt: Map<string, Date>,
    managers: Set<string>,
  ): Promise<NumberGapDto> {
    const [o] = gaps;
    const from = new Date(Math.min(...gaps.map((g) => missingFrom(g).getTime())));
    const to = o.endedAt!;
    const wrote = {
      AND: [
        visibleConversationsWhere(viewer),
        {
          whatsappNumberId: o.whatsappNumberId,
          lastMessageAt: { gt: from },
          messages: { some: { direction: 'INBOUND' as const, createdAt: { gt: from, lte: to } } },
        },
      ],
    };
    const [all, waiting] = await Promise.all([
      this.prisma.conversation.count({ where: wrote }),
      this.prisma.conversation.count({ where: { AND: [wrote, { waitingSince: { not: null } }] } }),
    ]);
    // Somebody who left, or is an agent now, does not look on the phone.
    const checks = !!o.checkerId && managers.has(o.checkerId);
    return {
      id: o.id,
      cause: causeOf(o),
      from,
      to,
      result: o.result!,
      wrote: all,
      waiting,
      checkerId: checks ? o.checkerId : null,
      checkerName: checks ? o.checker?.name ?? null : null,
      // Whoever has to look on the phone sees it, also if they closed it before they were asked.
      isHidden: hiddenAt.has(keyOf(o)) && !(MISSING.includes(o.result!) && checks && o.checkerId === viewer.userId),
    };
  }

  /** Close a notice, for this person only. `state` is what they saw: it may have changed since. */
  async hide(viewer: AuthenticatedUser, numberId: string, outageId: string, state: string): Promise<void> {
    await this.visible(viewer, numberId);
    await this.find(viewer.organizationId, numberId, outageId);
    await this.close(viewer, numberId, `${outageId}:${state}`);
  }

  async hideQuiet(viewer: AuthenticatedUser, numberId: string, since: Date): Promise<void> {
    await this.visible(viewer, numberId);
    const isStill = (await this.prisma.whatsAppNumber.count({ where: { id: numberId, quietSince: since } })) > 0;
    if (isStill) await this.close(viewer, numberId, quietKey(numberId, since));
  }

  async hideTest(viewer: AuthenticatedUser, numberId: string, testId: string, notice: TestNotice): Promise<void> {
    await this.visible(viewer, numberId);
    const { organizationId } = viewer;
    const where = { id: testId, organizationId, whatsappNumberId: numberId };
    if ((await this.prisma.numberTest.count({ where })) === 0) throw new NotFoundException('Test not found');
    await this.close(viewer, numberId, testKey(testId, notice));
  }

  private async close({ membershipId }: AuthenticatedUser, numberId: string, key: string): Promise<void> {
    await this.prisma.hiddenNotice.upsert({
      where: { membershipId_key: { membershipId, key } },
      create: { membershipId, whatsappNumberId: numberId, key },
      update: { hiddenAt: new Date() },
    });
  }

  /** Ask the owners and admins to look at a number, once an hour. Asking again before that changes nothing. */
  async ask(viewer: AuthenticatedUser, numberId: string): Promise<void> {
    await this.visible(viewer, numberId);
    const { organizationId, userId } = viewer;
    const isNews = await this.prisma.$transaction(async (tx) => {
      const number = await lockNumber(tx, numberId);
      const open = await tx.numberOutage.findFirst({ where: { whatsappNumberId: numberId, endedAt: null } });
      if (!open || !number?.isActive || !isOut(number, open)) throw new NotFoundException('This number works again');
      const asked = { whatsappNumberId: numberId, askedAt: { gt: anHourAgo() } };
      if ((await tx.numberOutage.count({ where: asked })) > 0) return false;
      await tx.numberOutage.update({ where: { id: open.id }, data: { askedAt: new Date(), askedById: userId } });
      return true;
    });
    if (!isNews) return;
    const { name } = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } });
    this.realtime.emitNumberUpdated(organizationId, numberId);
    const managers = [...(await this.managerIds(organizationId))].filter((id) => id !== userId);
    this.realtime.emitNumberAsked(organizationId, managers, { numberId, askedByName: name });
  }

  /** Say who looks on the phone for customers who still wait, also since earlier gaps nobody has checked. */
  async setChecker(organizationId: string, numberId: string, outageId: string, userId: string): Promise<void> {
    if (!(await this.managerIds(organizationId)).has(userId)) {
      throw new BadRequestException('Choose an owner or an admin');
    }
    await this.changeGap(organizationId, numberId, outageId, { checkerId: userId });
  }

  /** Somebody looked on the phone, so nothing is left to do up to the end of this gap. */
  async setChecked(organizationId: string, numberId: string, outageId: string, userId: string): Promise<void> {
    await this.changeGap(organizationId, numberId, outageId, { checkerId: userId, checkedAt: new Date() });
  }

  private async changeGap(
    organizationId: string,
    whatsappNumberId: string,
    id: string,
    data: { checkerId: string; checkedAt?: Date },
  ): Promise<void> {
    const { endedAt } = await this.find(organizationId, whatsappNumberId, id);
    if (!endedAt) return;
    // Those that ended later are news to whoever pressed the button.
    await this.prisma.numberOutage.updateMany({
      where: {
        organizationId,
        whatsappNumberId,
        checkedAt: null,
        OR: [{ id }, { AND: [unfinishedCheck(), { endedAt: { lte: endedAt } }] }],
      },
      data,
    });
    this.realtime.emitNumberUpdated(organizationId, whatsappNumberId);
  }

  private async visible(viewer: AuthenticatedUser, id: string): Promise<void> {
    const seen = await this.prisma.whatsAppNumber.count({ where: { AND: [visibleNumbersWhere(viewer), { id }] } });
    if (seen === 0) throw new NotFoundException('WhatsApp number not found');
  }

  private async find(organizationId: string, whatsappNumberId: string, id: string): Promise<NumberOutage> {
    const found = await this.prisma.numberOutage.findFirst({ where: { organizationId, whatsappNumberId, id } });
    if (!found) throw new NotFoundException('This number works again');
    return found;
  }

  private async managerIds(organizationId: string): Promise<Set<string>> {
    const managers = await this.prisma.membership.findMany({
      where: { organizationId, role: MANAGERS },
      select: { userId: true },
    });
    return new Set(managers.map((m) => m.userId));
  }
}

const anHourAgo = (): Date => new Date(Date.now() - ASK_AGAIN_MS);
