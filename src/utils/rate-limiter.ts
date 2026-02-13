import PQueue from 'p-queue';

const queues = new Map<string, PQueue>();

/**
 * Get or create a rate-limited queue for a given API/service.
 * Ensures we don't exceed rate limits for external services.
 */
export function getRateLimiter(
  name: string,
  opts: { concurrency?: number; intervalMs?: number; intervalCap?: number } = {}
): PQueue {
  if (!queues.has(name)) {
    const queue = new PQueue({
      concurrency: opts.concurrency ?? 2,
      interval: opts.intervalMs ?? 1000,
      intervalCap: opts.intervalCap ?? 5,
    });
    queues.set(name, queue);
  }
  return queues.get(name)!;
}

/**
 * Execute a function with rate limiting for the named service.
 */
export async function rateLimited<T>(
  serviceName: string,
  fn: () => Promise<T>,
  opts?: { concurrency?: number; intervalMs?: number; intervalCap?: number }
): Promise<T> {
  const queue = getRateLimiter(serviceName, opts);
  return queue.add(fn, { throwOnTimeout: true }) as Promise<T>;
}
