import type { TokenSignal } from '../types.js';
import { getConfig } from '../utils/config.js';
import { rateLimited } from '../utils/rate-limiter.js';
import { createLogger } from '../utils/logger.js';
import { query } from '../db/postgres.js';

const log = createLogger('fast-filter');

export interface FilterResult {
  pass: boolean;
  reason?: string;
  metadata?: Record<string, any>;
}

/**
 * Fast, rule-based pre-filter that eliminates obvious bad tokens
 * BEFORE the expensive LLM analysis runs.
 *
 * Goals:
 * - Run in < 1 second
 * - No LLM calls
 * - Eliminate ~90% of incoming signals
 */
export async function fastFilter(signal: TokenSignal): Promise<FilterResult> {
  const { contractAddress: ca } = signal;

  // 1. Dedup — already seen?
  const existing = await query('SELECT ca, status FROM tokens WHERE ca = $1', [ca]);
  if (existing.rows.length > 0) {
    return { pass: false, reason: `Already tracked (status: ${existing.rows[0].status})` };
  }

  // 2. Basic format check
  if (ca.length < 32 || ca.length > 44) {
    return { pass: false, reason: 'Invalid address length' };
  }

  // 3. Fetch DEX data for liquidity/age checks
  let dexData: any = null;
  try {
    dexData = await rateLimited('dexscreener', async () => {
      const response = await fetch(
        `https://api.dexscreener.com/latest/dex/tokens/${ca}`
      );
      if (!response.ok) throw new Error(`DEXScreener ${response.status}`);
      return response.json();
    }, { intervalMs: 1000, intervalCap: 5 });
  } catch (err: any) {
    log.warn(`DEXScreener lookup failed for ${ca}: ${err.message}`);
    // Don't reject — let the agent decide
    return {
      pass: true,
      reason: 'DEX data unavailable — passing to agent for analysis',
      metadata: { dexDataUnavailable: true },
    };
  }

  const pairs = dexData?.pairs || [];

  // 4. No trading pairs found
  if (pairs.length === 0) {
    return { pass: false, reason: 'No trading pairs found on DEXScreener' };
  }

  // Get main pair (highest liquidity)
  const mainPair = pairs.sort(
    (a: any, b: any) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0)
  )[0];

  const liquidity = mainPair?.liquidity?.usd || 0;
  const volume24h = mainPair?.volume?.h24 || 0;
  const pairCreatedAt = mainPair?.pairCreatedAt
    ? new Date(mainPair.pairCreatedAt)
    : null;

  // 5. Minimum liquidity threshold
  if (liquidity < 1000) {
    return {
      pass: false,
      reason: `Liquidity too low: $${liquidity.toFixed(0)}`,
      metadata: { liquidity },
    };
  }

  // 6. Token too old (> 30 days) — we want fresh opportunities
  if (pairCreatedAt) {
    const ageMs = Date.now() - pairCreatedAt.getTime();
    const ageDays = ageMs / (1000 * 60 * 60 * 24);
    if (ageDays > 30) {
      return {
        pass: false,
        reason: `Token too old: ${ageDays.toFixed(0)} days`,
        metadata: { ageDays },
      };
    }
  }

  // 7. Zero volume in last 24h — dead token
  if (volume24h === 0 && liquidity < 10000) {
    return {
      pass: false,
      reason: 'No volume in 24h with low liquidity',
      metadata: { volume24h, liquidity },
    };
  }

  // Passed all filters
  log.info(`Token ${ca} PASSED fast filter`, {
    liquidity,
    volume24h,
    dex: mainPair?.dexId,
    name: mainPair?.baseToken?.name,
  });

  return {
    pass: true,
    metadata: {
      name: mainPair?.baseToken?.name,
      symbol: mainPair?.baseToken?.symbol,
      liquidity,
      volume24h,
      dex: mainPair?.dexId,
      priceUsd: mainPair?.priceUsd,
      fdv: mainPair?.fdv,
      pairCreatedAt: pairCreatedAt?.toISOString(),
    },
  };
}
