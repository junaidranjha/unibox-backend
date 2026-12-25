import { Prisma } from '@prisma/client';

/** Deleting a large workspace takes longer than Prisma's usual 5 seconds. */
export const DELETE_TX = { maxWait: 10_000, timeout: 120_000 } as const;

/**
 * A big delete can meet a message that is being saved, each waiting for the other. PostgreSQL then
 * stops one of them, and it is safe to run it again.
 */
export async function retryDeadlock<T>(run: () => Promise<T>, tries = 4): Promise<T> {
  for (let left = tries - 1; ; left--) {
    try {
      return await run();
    } catch (err) {
      if (left <= 0 || !isDeadlock(err)) throw err;
    }
  }
}

function isDeadlock(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code === 'P2034' || err.meta?.code === '40P01';
  }
  // Prisma does not map a deadlock inside a cascade to a code of its own.
  return err instanceof Prisma.PrismaClientUnknownRequestError && err.message.includes('40P01');
}
