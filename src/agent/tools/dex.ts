import type { AgentTool } from '../../types.js';
import { rateLimited } from '../../utils/rate-limiter.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('tool:dex');

async function fetchDexScreener(endpoint: string): Promise<any> {
  return rateLimited('dexscreener', async () => {
    const url = `https://api.dexscreener.com${endpoint}`;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`DEXScreener API error: ${response.status}`);
    }
    return response.json();
  }, { intervalMs: 1000, intervalCap: 5 });
}

export const fetchDexData: AgentTool = {
  name: 'fetch_dex_data',
  description:
    'Fetch DEX trading data for a Solana token: price, volume, liquidity, price changes, and pair info from DEXScreener. This is essential for understanding market activity.',
  parameters: {
    type: 'object',
    properties: {
      contract_address: {
        type: 'string',
        description: 'The Solana token contract address',
      },
    },
    required: ['contract_address'],
  },
  execute: async (args) => {
    const ca = args.contract_address as string;
    log.info(`Fetching DEX data for ${ca}`);

    try {
      const data = await fetchDexScreener(`/latest/dex/tokens/${ca}`);
      const pairs = data?.pairs || [];

      if (pairs.length === 0) {
        return JSON.stringify({
          found: false,
          message: 'No trading pairs found on DEXScreener',
        });
      }

      // Get the most liquid pair
      const mainPair = pairs.sort(
        (a: any, b: any) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0)
      )[0];

      return JSON.stringify({
        found: true,
        pairCount: pairs.length,
        mainPair: {
          dexId: mainPair.dexId,
          pairAddress: mainPair.pairAddress,
          baseToken: {
            name: mainPair.baseToken?.name,
            symbol: mainPair.baseToken?.symbol,
          },
          priceUsd: mainPair.priceUsd,
          priceNative: mainPair.priceNative,
          volume: {
            h1: mainPair.volume?.h1,
            h6: mainPair.volume?.h6,
            h24: mainPair.volume?.h24,
          },
          priceChange: {
            m5: mainPair.priceChange?.m5,
            h1: mainPair.priceChange?.h1,
            h6: mainPair.priceChange?.h6,
            h24: mainPair.priceChange?.h24,
          },
          liquidity: {
            usd: mainPair.liquidity?.usd,
            base: mainPair.liquidity?.base,
            quote: mainPair.liquidity?.quote,
          },
          fdv: mainPair.fdv,
          marketCap: mainPair.marketCap,
          pairCreatedAt: mainPair.pairCreatedAt,
          info: {
            websites: mainPair.info?.websites,
            socials: mainPair.info?.socials,
          },
          txns: {
            h1: mainPair.txns?.h1,
            h6: mainPair.txns?.h6,
            h24: mainPair.txns?.h24,
          },
        },
        allDexes: pairs.map((p: any) => ({
          dex: p.dexId,
          liquidity: p.liquidity?.usd,
          volume24h: p.volume?.h24,
        })),
      });
    } catch (err: any) {
      log.error(`Error fetching DEX data for ${ca}`, { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  },
};

export const fetchTrendingTokens: AgentTool = {
  name: 'fetch_trending_tokens',
  description:
    'Fetch currently trending tokens on Solana from DEXScreener. Useful for understanding current market sentiment and comparing a token against trending ones.',
  parameters: {
    type: 'object',
    properties: {},
  },
  execute: async () => {
    log.info('Fetching trending tokens');

    try {
      const data = await fetchDexScreener('/token-boosts/top/v1');
      const solanaTokens = (data || [])
        .filter((t: any) => t.chainId === 'solana')
        .slice(0, 10);

      return JSON.stringify({
        trending: solanaTokens.map((t: any) => ({
          address: t.tokenAddress,
          description: t.description,
          amount: t.amount,
        })),
      });
    } catch (err: any) {
      log.error('Error fetching trending tokens', { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  },
};
