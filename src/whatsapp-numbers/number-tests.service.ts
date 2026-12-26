import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { TestAnswer, type NumberTest, type Prisma, type WhatsAppNumber } from '@prisma/client';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { visibleNumbersWhere } from 'src/conversations/conversation-visibility';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from 'src/realtime/realtime.gateway';
import {
  causeOf,
  isDoubted,
  lockNumber,
  openOutage,
  recordFailedTest,
  SAYS_SO_LATER_MS,
  TEST_WAIT_MS,
  undoFailedTest,
} from './number-outages';

/** The clock in the browser may be a little ahead. */
const CLOCK_MS = 60_000;
/** The screen offers it for ten seconds. */
const UNDO_MS = 15_000;

/**
 * Only a real message proves that a number receives. Somebody sends one from another phone and says so
 * here. When nothing arrives, the ticks on that phone tell whether the message got lost on the way to us.
 * Everyone who sees a number may test it.
 */
@Injectable()
export class NumberTestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** "I have sent it." Pressing it twice starts one test. */
  async start(viewer: AuthenticatedUser, numberId: string): Promise<void> {
    await this.change(viewer, numberId, async (tx, number) => {
      const open = await openOutage(tx, numberId);
      if (!number.isActive || !number.isConnected || (open && !isDoubted(causeOf(open)))) {
        throw new BadRequestException(`${number.displayName} is not working now, so there is nothing to test`);
      }
      const now = new Date();
      const waiting = await tx.numberTest.count({
        where: {
          whatsappNumberId: numberId,
          userId: viewer.userId,
          answer: null,
          arrivedAt: null,
          sentAt: { gt: new Date(now.getTime() - TEST_WAIT_MS) },
        },
      });
      if (waiting > 0) return;
      // It can be here before they press the button. A doubted number is still waiting for any message.
      const { lastInboundAt } = number;
      const isHere = !open && !!lastInboundAt && now.getTime() - lastInboundAt.getTime() < SAYS_SO_LATER_MS;
      await tx.numberTest.create({
        data: {
          organizationId: viewer.organizationId,
          whatsappNumberId: numberId,
          userId: viewer.userId,
          sentAt: now,
          arrivedAt: isHere ? lastInboundAt : null,
        },
      });
    });
  }

  /** What the phone shows beside the message. Two ticks mark the number for everybody. */
  async answer(viewer: AuthenticatedUser, numberId: string, testId: string, answer: TestAnswer): Promise<void> {
    await this.change(viewer, numberId, async (tx, number) => {
      const test = await this.ownTest(tx, viewer, numberId, testId);
      if (test.arrivedAt || test.answer === TestAnswer.TWO_TICKS) return;
      if (Date.now() < test.sentAt.getTime() + TEST_WAIT_MS - CLOCK_MS) {
        throw new BadRequestException('Wait ten minutes for the message first');
      }
      await tx.numberTest.update({ where: { id: testId }, data: { answer, answeredAt: new Date() } });
      if (answer === TestAnswer.TWO_TICKS && number.isConnected) await recordFailedTest(tx, number, test.sentAt);
    });
  }

  /** Take "two ticks" back, right after pressing it. */
  async undo(viewer: AuthenticatedUser, numberId: string, testId: string): Promise<void> {
    await this.change(viewer, numberId, async (tx) => {
      const test = await this.ownTest(tx, viewer, numberId, testId);
      if (test.answer !== TestAnswer.TWO_TICKS || test.arrivedAt) return;
      if (Date.now() - test.answeredAt!.getTime() > UNDO_MS) {
        throw new BadRequestException('It is too late to undo this. Test again instead');
      }
      await tx.numberTest.update({ where: { id: testId }, data: { answer: null, answeredAt: null } });
      await undoFailedTest(tx, numberId);
    });
  }

  private async change(
    viewer: AuthenticatedUser,
    id: string,
    run: (tx: Prisma.TransactionClient, number: WhatsAppNumber) => Promise<void>,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const seen = await tx.whatsAppNumber.count({ where: { AND: [visibleNumbersWhere(viewer), { id }] } });
      const number = seen > 0 ? await lockNumber(tx, id) : null;
      if (!number) throw new NotFoundException('WhatsApp number not found');
      await run(tx, number);
    });
    this.realtime.emitNumberUpdated(viewer.organizationId, id);
  }

  /** Only whoever sent it can look at the ticks. */
  private async ownTest(
    tx: Prisma.TransactionClient,
    { organizationId, userId }: AuthenticatedUser,
    whatsappNumberId: string,
    id: string,
  ): Promise<NumberTest> {
    const test = await tx.numberTest.findFirst({ where: { id, organizationId, whatsappNumberId, userId } });
    if (!test) throw new NotFoundException('Test not found');
    return test;
  }
}
