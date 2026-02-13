import 'dotenv/config';
import { runMigrations } from './migrations.js';
import { closePool } from './postgres.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('migrate');

async function main() {
  try {
    log.info('Running database migrations...');
    await runMigrations();
    log.info('Migrations complete');
  } catch (err) {
    log.error('Migration failed', { error: err });
    process.exit(1);
  } finally {
    await closePool();
  }
}

main();
