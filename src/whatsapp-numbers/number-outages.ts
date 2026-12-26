import {
  LinkedCause,
  OutageCause,
  OutageResult,
  Prisma,
  Role,
  TestAnswer,
  UnlinkReason,
  WhatsAppProvider,
  type NumberOutage,
  type WhatsAppNumber,
} from '@prisma/client';

/**
 * A number "is out" from the moment it stops working by itself until it works again. Disconnecting it here,
 * turning it off or an unfinished first connection is no outage. Rows are written together with the link, in
 * the transaction that holds the lock on the number, so there is never more than one open.
 *
 * A number can also count as out while it is connected: when WhatsApp blocked sending, when Meta refuses the
 * access token of a number next to the phone app, and after a test message that did not arrive.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** QR links often drop for a moment and come back by themselves. What was sent meanwhile still arrives. */
export const SHORT_BREAK_MS = 2 * MINUTE;
/** What came back is shown for so long. After that nobody still waits for an answer to it. */
export const GAP_SHOWN_MS = 7 * DAY;
/** Messages may be missing after these. */
export const UNRESOLVED: OutageResult[] = [OutageResult.FETCHING, OutageResult.NOT_SHARED, OutageResult.NOTHING];

/** Why a number is out. Numbers that are still connected have causes of their own. */
export const Cause = { ...OutageCause, ...LinkedCause };
export type Cause = OutageCause | LinkedCause;
export const causeOf = (o: Pick<NumberOutage, 'cause' | 'linkedCause'>): Cause => o.linkedCause ?? o.cause;
/** The version before may have to come back, and it reads only `cause`. So that always holds one it knows. */
const asColumns = (cause: Cause): Pick<NumberOutage, 'cause' | 'linkedCause'> =>
  cause in LinkedCause
    ? { cause: cause === Cause.TEST ? OutageCause.META : OutageCause.ACCESS, linkedCause: cause as LinkedCause }
    : { cause: cause as OutageCause, linkedCause: null };
/** Outages in which messages may be missing. The columns of BLOCKED and UNPROVEN say ACCESS too. */
export const MAY_MISS = { cause: { not: OutageCause.ACCESS } };

/** Nobody can send, but customers' messages still arrive, so none are missing. */
export const STILL_RECEIVING: Cause[] = [Cause.ACCESS, Cause.BLOCKED];
/** Connected as far as anybody can see, but a test message did not arrive. */
export const DOUBTED: LinkedCause[] = [Cause.TEST, Cause.UNPROVEN];
/** Whether a number can count as out because of this while it is connected. */
export const canBeConnected = (n: Pick<WhatsAppNumber, 'onPhoneApp'>, cause: Cause): boolean =>
  cause in LinkedCause || (cause === Cause.ACCESS && n.onPhoneApp);
/** Main does not know these rows, so after a time with that version one can be about the link before. */
export const isOut = (n: Pick<WhatsAppNumber, 'isConnected' | 'onPhoneApp'>, o: NumberOutage): boolean =>
  n.isConnected ? canBeConnected(n, causeOf(o)) : !o.linkedCause;
export const isDoubted = (cause: Cause): boolean => (DOUBTED as Cause[]).includes(cause);
/** How long we wait for a test message before we ask about the ticks. */
export const TEST_WAIT_MS = 10 * MINUTE;
/** How long an answer about the ticks can be taken back. The screen offers it for ten seconds. */
export const UNDO_MS = 15_000;
/** Somebody sends the test message and says so afterwards. It can arrive in between. */
export const SAYS_SO_LATER_MS = 10 * MINUTE;

type Tx = Prisma.TransactionClient;
type Db = Pick<Tx, 'numberOutage'>;

/** What a change of the link means. Leave it out when it says nothing about an outage. */
export type LinkChange =
  /** `until`: when Meta says that a block ends, null for no end. Leave it out when Meta did not say. */
  | { kind: 'lost'; cause: Cause; at: Date; until?: Date | null }
  | { kind: 'back'; at: Date; fetching: boolean }
  /** WhatsApp lets it send again. Only this ends BLOCKED: connecting the number again does not help. */
  | { kind: 'unblocked'; at: Date }
  /** Somebody disconnected it here, so nobody has to be told. */
  | { kind: 'ended here' };

export const lostBecause = (cause: Cause, at = new Date()): LinkChange => ({ kind: 'lost', cause, at });
export const unlinked = (reason: UnlinkReason | null, at: Date): LinkChange =>
  !reason || reason === UnlinkReason.HERE ? { kind: 'ended here' } : lostBecause(OutageCause[reason], at);

/** Everything that says whether a number works waits here, so each change sees how the one before left it. */
export async function lockNumber(tx: Tx, id: string): Promise<WhatsAppNumber | null> {
  await tx.$queryRaw`SELECT 1 FROM "WhatsAppNumber" WHERE "id" = ${id} FOR NO KEY UPDATE`;
  return tx.whatsAppNumber.findUnique({ where: { id } });
}

export const openOutage = (tx: Tx, whatsappNumberId: string): Promise<NumberOutage | null> =>
  tx.numberOutage.findFirst({ where: { whatsappNumberId, endedAt: null } });

/** `before` is the number as it was, read under the lock. */
export async function recordLinkChange(tx: Tx, before: WhatsAppNumber, change: LinkChange): Promise<void> {
  let open = await openOutage(tx, before.id);
  if (open?.linkedCause && !before.isConnected) {
    // It lost its link, and nobody wrote that down: a server with the previous version was running.
    await tx.numberOutage.delete({ where: { id: open.id } });
    open = null;
  }
  const was = open && causeOf(open);
  const wasMissing = !!was && ![...STILL_RECEIVING, ...DOUBTED].includes(was);
  const isLinkNews = change.kind === 'lost' ? !STILL_RECEIVING.includes(change.cause) : change.kind !== 'unblocked';
  const endsImport = isLinkNews && (change.kind !== 'back' || change.fetching || wasMissing);
  // An import ends with the connection, and with the next import. Hearing again that it works changes nothing.
  if (endsImport) {
    await tx.numberOutage.updateMany({
      where: { whatsappNumberId: before.id, result: OutageResult.FETCHING },
      data: { result: OutageResult.NOTHING },
    });
  }
  // Silence says something only about the link as it was.
  if (isLinkNews && before.quietSince) {
    await tx.whatsAppNumber.update({ where: { id: before.id }, data: { quietSince: null } });
  }

  switch (change.kind) {
    case 'lost':
      return recordLoss(tx, before, open, change);
    case 'ended here':
      if (open) await tx.numberOutage.delete({ where: { id: open.id } });
      return;
    case 'unblocked':
      // Reports can come in any order.
      if (was !== Cause.BLOCKED || open!.startedAt > change.at) return;
      await end(tx, before, open!, change.at);
      return doubtAgain(tx, before, change.at);
    case 'back': {
      // WhatsApp may have blocked it meanwhile, which we could not see. So Meta is asked.
      if (!before.isConnected || was === Cause.ACCESS) {
        // Without an outage, somebody disconnected it here. That is why nothing came until now.
        const wasEndedHere = !before.isConnected && !open;
        await tx.whatsAppNumber.update({
          where: { id: before.id },
          data: { metaCheckedAt: null, ...(wasEndedHere && { linkChangedAt: change.at }) },
        });
      }
      if (was === Cause.BLOCKED) return;
      const isDoubted = await hasFailedTest(tx, before.id);
      const isBlink =
        before.provider === WhatsAppProvider.UNOFFICIAL && !!open && Date.now() - open.startedAt.getTime() < SHORT_BREAK_MS;
      if (open && (was === Cause.UNPROVEN || (isBlink && !isDoubted))) {
        await tx.numberOutage.delete({ where: { id: open.id } });
      } else if (open) await end(tx, before, open, change.at, change.fetching);
      return doubtAgain(tx, before, change.at);
    }
  }
}

async function recordLoss(
  tx: Tx,
  before: WhatsAppNumber,
  open: NumberOutage | null,
  { cause, at, until }: Extract<LinkChange, { kind: 'lost' }>,
): Promise<void> {
  const was = open && causeOf(open);
  const fresh = { cause, startedAt: at, lastMessageAt: before.lastInboundAt, until: until ?? null };
  const change = (data: Omit<typeof fresh, 'until'> & { until?: Date | null }) =>
    tx.numberOutage.update({ where: { id: open!.id }, data: { ...data, ...asColumns(data.cause) } });

  if (!open || !was) {
    if (before.isConnected) await start(tx, before, fresh);
  } else if (before.isConnected && !canBeConnected(before, was)) {
    // It worked in between, and nobody wrote that down: a server with the previous version was running.
    await tx.numberOutage.delete({ where: { id: open.id } });
    await start(tx, before, fresh);
  } else if (isDoubted(was)) {
    if (STILL_RECEIVING.includes(cause)) {
      // Two different things: what is missing until now, and that nobody can send from now on.
      if (was === Cause.TEST) await end(tx, before, open, at);
      else await tx.numberOutage.delete({ where: { id: open.id } });
      await start(tx, before, fresh);
    } else await change({ cause, startedAt: at, lastMessageAt: missingFrom(open) });
  } else if (STILL_RECEIVING.includes(was)) {
    // Until now messages still arrived. The other way round they stay missing, whatever is wrong with sending.
    if (cause === Cause.BLOCKED) {
      // Meta's newest word about the end counts. A refused message says nothing about it.
      if (was === cause && until !== undefined && at >= open.startedAt) {
        await tx.numberOutage.update({ where: { id: open.id }, data: { startedAt: at, until } });
      }
    } else if (cause !== was) await change(fresh);
  }
}

/** Why nothing can be sent although the number is connected, or null. */
export async function cannotSend(db: Db, number: WhatsAppNumber): Promise<Cause | null> {
  const open = await db.numberOutage.findFirst({
    where: { whatsappNumberId: number.id, endedAt: null, ...notExpired() },
    select: { cause: true, linkedCause: true },
  });
  const cause = open && causeOf(open);
  return cause && STILL_RECEIVING.includes(cause) && canBeConnected(number, cause) ? cause : null;
}

/** A block is over at its end, also before the next sweep writes that down. */
export const notExpired = () => ({ OR: [{ until: null }, { until: { gt: new Date() } }] });

async function start(
  tx: Tx,
  number: WhatsAppNumber,
  { cause, ...data }: { cause: Cause; startedAt: Date; lastMessageAt?: Date | null; until?: Date | null },
): Promise<void> {
  await tx.numberOutage.create({
    data: { organizationId: number.organizationId, whatsappNumberId: number.id, ...data, ...asColumns(cause) },
  });
}

async function end(tx: Tx, number: WhatsAppNumber, open: NumberOutage, at: Date, fetching = false): Promise<void> {
  const hasPhone = number.onPhoneApp || number.provider === WhatsAppProvider.UNOFFICIAL;
  const isMissing = !STILL_RECEIVING.includes(causeOf(open));
  await tx.numberOutage.update({
    where: { id: open.id },
    data: {
      endedAt: at,
      result: isMissing ? (fetching ? OutageResult.FETCHING : OutageResult.NOTHING) : null,
      checkerId: isMissing && hasPhone ? await whoChecks(tx, number, open.checkerId) : null,
    },
  });
}

// ---------- test messages ----------

/** WhatsApp delivered a test message, and nothing has arrived here since. */
export const FAILED_TEST = { answer: TestAnswer.TWO_TICKS, arrivedAt: null };

const hasFailedTest = async (tx: Tx, whatsappNumberId: string): Promise<boolean> =>
  (await tx.numberTest.count({ where: { whatsappNumberId, ...FAILED_TEST } })) > 0;

/** It looks connected again, as it did when the test failed. So it stays marked until a message arrives. */
async function doubtAgain(tx: Tx, number: WhatsAppNumber, at: Date): Promise<void> {
  if (!(await hasFailedTest(tx, number.id))) return;
  await start(tx, number, { cause: Cause.UNPROVEN, startedAt: at });
}

/** The phone shows two ticks, so messages get lost between WhatsApp and us. Read `number` under the lock. */
export async function recordFailedTest(tx: Tx, number: WhatsAppNumber, sentAt: Date): Promise<void> {
  const open = await openOutage(tx, number.id);
  if (!open) await start(tx, number, { cause: Cause.TEST, startedAt: sentAt, lastMessageAt: number.lastInboundAt });
  else if (open.linkedCause === Cause.UNPROVEN) {
    await tx.numberOutage.update({ where: { id: open.id }, data: asColumns(Cause.TEST) });
  }
}

/** The answer about the ticks was a mistake, and is taken back already. */
export async function undoFailedTest(tx: Tx, whatsappNumberId: string): Promise<void> {
  const open = await openOutage(tx, whatsappNumberId);
  if (!open || !isDoubted(causeOf(open))) return;
  const earlier = await tx.numberTest.findFirst({
    where: { whatsappNumberId, ...FAILED_TEST },
    orderBy: { sentAt: 'desc' },
    select: { sentAt: true },
  });
  if (!earlier) await tx.numberOutage.delete({ where: { id: open.id } });
  // It started with a reconnection after the earlier test, so that is what it was until now.
  else if (open.linkedCause === Cause.TEST && open.startedAt > earlier.sentAt) {
    await tx.numberOutage.update({ where: { id: open.id }, data: asColumns(Cause.UNPROVEN) });
  }
}

/** Any message that arrives proves that the number receives. Read `number` under the lock. */
export async function recordArrival(tx: Tx, number: WhatsAppNumber, receivedAt: Date): Promise<void> {
  const whatsappNumberId = number.id;
  if (number.quietSince) await tx.whatsAppNumber.update({ where: { id: number.id }, data: { quietSince: null } });
  const perhapsItself = { sentAt: { lt: new Date(receivedAt.getTime() + SAYS_SO_LATER_MS) } };
  await tx.numberTest.updateMany({
    where: {
      whatsappNumberId,
      arrivedAt: null,
      OR: [
        { answer: TestAnswer.TWO_TICKS, sentAt: { lt: receivedAt } },
        { answer: TestAnswer.ONE_TICK, ...perhapsItself },
        { answer: null, ...perhapsItself },
      ],
    },
    data: { arrivedAt: receivedAt },
  });
  const open = await openOutage(tx, whatsappNumberId);
  // An event from before it stopped can be handled late.
  if (!open || open.startedAt >= receivedAt || (await hasFailedTest(tx, whatsappNumberId))) return;
  if (open.linkedCause === Cause.TEST) await end(tx, number, open, receivedAt);
  if (open.linkedCause === Cause.UNPROVEN) await tx.numberOutage.delete({ where: { id: open.id } });
}

/** Whoever still has to check an earlier gap checks this one too. Then whoever connected it, or an owner. */
async function whoChecks(tx: Tx, number: WhatsAppNumber, connectedBy: string | null): Promise<string | null> {
  const { organizationId } = number;
  const unchecked = await tx.numberOutage.findFirst({
    where: { whatsappNumberId: number.id, checkerId: { not: null }, ...unfinishedCheck() },
    orderBy: { endedAt: 'desc' },
    select: { checkerId: true },
  });
  const isManager = { organizationId, role: { in: [Role.OWNER, Role.ADMIN] } };
  if (unchecked && (await tx.membership.count({ where: { ...isManager, userId: unchecked.checkerId! } })) > 0) {
    return unchecked.checkerId;
  }
  if (connectedBy) return connectedBy;
  const owner = await tx.membership.findFirst({
    where: { organizationId, role: Role.OWNER },
    orderBy: { createdAt: 'asc' },
    select: { userId: true },
  });
  return owner?.userId ?? null;
}

/** Messages may be missing, and nobody has looked on the phone yet. */
export const unfinishedCheck = () =>
  ({
    result: { in: UNRESOLVED },
    checkedAt: null,
    endedAt: { gt: new Date(Date.now() - GAP_SHOWN_MS) },
  }) satisfies Prisma.NumberOutageWhereInput;

/** From when messages may be missing: the last one that arrived says more than the moment we were told. */
export const missingFrom = (o: { lastMessageAt: Date | null; startedAt: Date }): Date => o.lastMessageAt ?? o.startedAt;

/** The import of a phone's older chats went on or ended. That also decides about the outage before it. */
export async function recordImportResult(db: Pick<Tx, '$executeRaw'>, whatsappNumberId: string): Promise<void> {
  // A complete import holds half a year, so it also fills the gaps that were left before.
  await db.$executeRaw`
    UPDATE "NumberOutage" o SET "result" = (CASE i."historyState"
        WHEN 'DONE' THEN CASE WHEN i."skippedMessages" > 0 THEN 'PART' ELSE 'ALL' END
        WHEN 'DECLINED' THEN 'NOT_SHARED'
        WHEN 'STALLED' THEN 'NOTHING'
        WHEN 'FAILED' THEN 'NOTHING'
        ELSE 'FETCHING' END)::"OutageResult"
    FROM "PhoneImport" i
    WHERE i."whatsappNumberId" = ${whatsappNumberId} AND o."whatsappNumberId" = i."whatsappNumberId"
      AND o."cause" <> 'ACCESS'
      AND (o."endedAt" = i."startedAt"
        OR (i."historyState" = 'DONE' AND o."endedAt" < i."startedAt" AND o."result" IN ('FETCHING', 'NOT_SHARED', 'NOTHING')))`;
}

/** Whether customers wrote at this moment to a number that did not work. */
export async function isInGap(db: Db, whatsappNumberId: string, at: Date): Promise<boolean> {
  const found = await db.numberOutage.count({
    where: {
      whatsappNumberId,
      ...MAY_MISS,
      endedAt: { gte: at },
      OR: [{ lastMessageAt: { lt: at } }, { lastMessageAt: null, startedAt: { lt: at } }],
    },
  });
  return found > 0;
}

/** Which messages of an import nobody has seen yet. */
export interface Missed {
  /** Everything up to here was handled, on the phone or here. */
  settledAt: Date;
  /** After `settledAt` and up to here, messages are new to the team. Null when nothing was missed. */
  until: Date | null;
}

/**
 * Older chats count as handled, except what customers wrote while the number did not work. `usual` is where
 * that line lies without an outage, and `importStartedAt` says which import the chats are from.
 */
export async function missedMessages(
  db: Db,
  whatsappNumberId: string,
  usual: Date,
  importStartedAt?: Date,
): Promise<Missed> {
  const gaps = await db.numberOutage.findMany({
    where: {
      whatsappNumberId,
      endedAt: { not: null },
      ...MAY_MISS,
      OR: [
        ...(importStartedAt ? [{ endedAt: importStartedAt }] : []),
        unfinishedCheck(),
      ],
    },
  });
  if (gaps.length === 0) return { settledAt: usual, until: null };
  return {
    settledAt: new Date(Math.min(...gaps.map((g) => missingFrom(g).getTime()))),
    until: new Date(Math.max(...gaps.map((g) => g.endedAt!.getTime()))),
  };
}
