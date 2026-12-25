import type { Queue } from 'bullmq';

/**
 * Adds a job, but gives up waiting after a few seconds. BullMQ waits for as long as Redis is down,
 * which would leave a request hanging. The job is still added if Redis comes back.
 */
export async function addSoon<T>(queue: Queue<T>, name: string, data: T, ms = 3000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis does not answer')), ms);
  });
  try {
    await Promise.race([(queue as Queue).add(name, data), tooLate]);
  } finally {
    clearTimeout(timer);
  }
}
