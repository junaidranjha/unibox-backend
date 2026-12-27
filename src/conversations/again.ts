import { Prisma, type PrismaClient } from '@prisma/client';

/** A long chat takes a while to join. */
export const LONG_TX = { maxWait: 10_000, timeout: 60_000 };

/** Two changes waited for each other and the database stopped one of them. Prisma has no code for that in every place. */
const isDeadlock = (err: unknown): boolean =>
  (err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2034' || (err.code === 'P2010' && err.meta?.code === '40P01'))) ||
  (err instanceof Prisma.PrismaClientUnknownRequestError && err.message.includes('40P01'));

/** The value was just taken (P2002), or the database let one of two changes go first. */
const isOvertaken = (err: unknown): boolean => isDeadlock(err) || (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002');

/** Two events about one customer can come at once. The one that comes second looks again. */
export async function again<T>(work: () => Promise<T>, isReason = isOvertaken): Promise<T> {
  for (let left = 3; ; left--) {
    try {
      return await work();
    } catch (err) {
      if (left === 0 || !isReason(err)) throw err;
    }
  }
}

/** For work that says by itself what it means when a value is taken. */
export const againAfterDeadlock = <T>(work: () => Promise<T>): Promise<T> => again(work, isDeadlock);

/**
 * A transaction about whose chat is whose. When Prisma gives up, its last statement goes on in the database and
 * keeps the chats locked, so the database stops a statement a little earlier by itself.
 */
export const inLongTx = <T>(db: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<T>, { maxWait, timeout } = LONG_TX): Promise<T> =>
  again(() =>
    db.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.raw(`SET LOCAL statement_timeout = ${timeout - 5_000}`));
      return work(tx);
    }, { maxWait, timeout }),
  );

/** The database or Prisma stopped it. Nothing has changed then. */
export const tookTooLong = (err: unknown): boolean =>
  (err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2028' || (err.code === 'P2010' && err.meta?.code === '57014'))) ||
  (err instanceof Prisma.PrismaClientUnknownRequestError && err.message.includes('statement timeout'));

/**
 * A notice about a new phone number changes whose chat is whose. Whoever finds out where a message belongs has to see
 * all of it or nothing, also with several workers. Notices take the same lock alone (see changeNumber). It ends with
 * the transaction, also after an error. Joining two chats can be part of `work`, so there is time for all of one.
 * `work` must not come here again: with a notice waiting in between, neither would go on.
 *
 * Two events about one person (`userIds`) go one after the other. Two first messages, one with the number and one
 * without, would each open a chat with the same id. The two-part key keeps these locks apart from the one above.
 */
export const identityLock = (organizationId: string): string => `new number ${organizationId}`;
export const whileNobodyMoves = <T>(db: PrismaClient, organizationId: string, userIds: string[], work: () => Promise<T>): Promise<T> =>
  db.$transaction(async (tx) => {
    await holdStill(tx, organizationId, userIds);
    return work();
  }, { ...LONG_TX, timeout: 3 * LONG_TX.timeout });

/**
 * The same for work that is one transaction itself. It needs one connection to the database and not two, so many
 * people at once do not wait for each other's. Call it before anything else there.
 */
export async function holdStill(tx: Prisma.TransactionClient, organizationId: string, userIds: string[]): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${identityLock(organizationId)}))::text`;
  // Always in the same order, so two imports cannot block each other.
  const keys = userIds.map((id) => `${organizationId} ${id}`);
  if (keys.length) {
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(1, k)::text
      FROM (SELECT DISTINCT hashtext(key) AS k FROM unnest(${keys}::text[]) AS key ORDER BY k OFFSET 0) sorted`;
  }
}
