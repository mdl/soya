import pg from 'pg';
import { getConfig } from '../utils/config.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('postgres');

let _pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!_pool) {
    const cfg = getConfig();
    _pool = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 10 });
    _pool.on('error', (err) => log.error('Unexpected pool error', { error: err.message }));
    log.info('PostgreSQL pool created');
  }
  return _pool;
}

export async function query<T extends pg.QueryResultRow = any>(
  text: string,
  params?: any[]
): Promise<pg.QueryResult<T>> {
  const pool = getPool();
  const start = Date.now();
  const result = await pool.query<T>(text, params);
  const duration = Date.now() - start;
  if (duration > 500) {
    log.warn(`Slow query (${duration}ms): ${text.substring(0, 100)}`);
  }
  return result;
}

export async function closePool(): Promise<void> {
  if (_pool) {
    await _pool.end();
    _pool = null;
    log.info('PostgreSQL pool closed');
  }
}
