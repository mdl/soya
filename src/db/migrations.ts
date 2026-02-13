import { query } from './postgres.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('migrations');

const MIGRATIONS = [
  {
    name: '001_initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS tokens (
        ca TEXT PRIMARY KEY,
        name TEXT,
        symbol TEXT,
        source TEXT NOT NULL,
        source_context TEXT,
        status TEXT NOT NULL DEFAULT 'new',
        outcome_label TEXT,
        outcome_details JSONB,
        metadata JSONB DEFAULT '{}',
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS token_analyses (
        id SERIAL PRIMARY KEY,
        token_ca TEXT NOT NULL REFERENCES tokens(ca),
        score REAL,
        confidence REAL,
        reasoning TEXT,
        recommendation TEXT NOT NULL,
        signals JSONB DEFAULT '[]',
        raw_data JSONB DEFAULT '{}',
        llm_model_used TEXT,
        cost_usd REAL DEFAULT 0,
        analysed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS observations (
        id SERIAL PRIMARY KEY,
        token_ca TEXT NOT NULL REFERENCES tokens(ca),
        price_usd REAL,
        volume_24h REAL,
        market_cap REAL,
        liquidity REAL,
        holder_count INTEGER,
        metadata JSONB DEFAULT '{}',
        observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS human_labels (
        id SERIAL PRIMARY KEY,
        token_ca TEXT NOT NULL REFERENCES tokens(ca),
        label TEXT NOT NULL,
        notes TEXT,
        labeled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS system_stats (
        id SERIAL PRIMARY KEY,
        stat_date DATE NOT NULL DEFAULT CURRENT_DATE,
        tokens_seen INTEGER DEFAULT 0,
        tokens_analysed INTEGER DEFAULT 0,
        tokens_alerted INTEGER DEFAULT 0,
        cloud_llm_calls INTEGER DEFAULT 0,
        local_llm_calls INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(stat_date)
      );

      CREATE INDEX IF NOT EXISTS idx_tokens_status ON tokens(status);
      CREATE INDEX IF NOT EXISTS idx_tokens_outcome ON tokens(outcome_label);
      CREATE INDEX IF NOT EXISTS idx_tokens_first_seen ON tokens(first_seen_at);
      CREATE INDEX IF NOT EXISTS idx_analyses_token ON token_analyses(token_ca);
      CREATE INDEX IF NOT EXISTS idx_observations_token ON observations(token_ca);
      CREATE INDEX IF NOT EXISTS idx_observations_time ON observations(observed_at);
    `,
  },
];

export async function runMigrations(): Promise<void> {
  // Create migrations tracking table
  await query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  for (const migration of MIGRATIONS) {
    const existing = await query('SELECT name FROM _migrations WHERE name = $1', [migration.name]);
    if (existing.rows.length > 0) {
      log.info(`Migration ${migration.name} already applied, skipping`);
      continue;
    }

    log.info(`Running migration: ${migration.name}`);
    await query(migration.sql);
    await query('INSERT INTO _migrations (name) VALUES ($1)', [migration.name]);
    log.info(`Migration ${migration.name} applied successfully`);
  }
}
