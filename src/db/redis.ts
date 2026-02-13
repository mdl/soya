import Redis from 'ioredis';
import { getConfig } from '../utils/config.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('redis');

let _redis: Redis | null = null;

export function getRedis(): Redis {
  if (!_redis) {
    const cfg = getConfig();
    _redis = new Redis(cfg.REDIS_URL, {
      maxRetriesPerRequest: null, // Required for BullMQ
      enableReadyCheck: false,
    });
    _redis.on('error', (err) => log.error('Redis error', { error: err.message }));
    _redis.on('connect', () => log.info('Redis connected'));
  }
  return _redis;
}

export async function closeRedis(): Promise<void> {
  if (_redis) {
    await _redis.quit();
    _redis = null;
    log.info('Redis connection closed');
  }
}
