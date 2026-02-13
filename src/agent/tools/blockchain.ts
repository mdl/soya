import type { AgentTool } from '../../types.js';
import { getConfig } from '../../utils/config.js';
import { getConnection } from '../../utils/solana.js';
import { rateLimited } from '../../utils/rate-limiter.js';
import { createLogger } from '../../utils/logger.js';
import { PublicKey } from '@solana/web3.js';

const log = createLogger('tool:blockchain');

async function fetchHelius(endpoint: string, body?: any): Promise<any> {
  const cfg = getConfig();
  const url = `https://api.helius.xyz/v0${endpoint}?api-key=${cfg.HELIUS_API_KEY}`;

  return rateLimited('helius', async () => {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      throw new Error(`Helius API error: ${response.status} ${await response.text()}`);
    }
    return response.json();
  });
}

async function fetchHeliusRpc(method: string, params: any[]): Promise<any> {
  const cfg = getConfig();
  const url = `https://mainnet.helius-rpc.com/?api-key=${cfg.HELIUS_API_KEY}`;

  return rateLimited('helius', async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!response.ok) {
      throw new Error(`Helius RPC error: ${response.status}`);
    }
    const data = await response.json() as { result?: any; error?: any };
    if (data.error) {
      throw new Error(`RPC error: ${JSON.stringify(data.error)}`);
    }
    return data.result;
  });
}

export const fetchTokenMetadata: AgentTool = {
  name: 'fetch_token_metadata',
  description:
    'Fetch on-chain metadata for a Solana token: name, symbol, supply, decimals, mint authority, freeze authority, description, and image. Essential first step for any token analysis.',
  parameters: {
    type: 'object',
    properties: {
      contract_address: {
        type: 'string',
        description: 'The Solana token contract address (mint address)',
      },
    },
    required: ['contract_address'],
  },
  execute: async (args) => {
    const ca = args.contract_address as string;
    log.info(`Fetching metadata for ${ca}`);

    try {
      // Try Helius DAS API for rich metadata
      const cfg = getConfig();
      if (cfg.HELIUS_API_KEY) {
        const asset = await fetchHeliusRpc('getAsset', [ca]);
        return JSON.stringify({
          name: asset?.content?.metadata?.name || 'Unknown',
          symbol: asset?.content?.metadata?.symbol || 'Unknown',
          description: asset?.content?.metadata?.description || '',
          image: asset?.content?.links?.image || '',
          supply: asset?.token_info?.supply,
          decimals: asset?.token_info?.decimals,
          mintAuthority: asset?.authorities?.find((a: any) => a.scopes?.includes('mint'))?.address || null,
          freezeAuthority: asset?.authorities?.find((a: any) => a.scopes?.includes('freeze'))?.address || null,
          owner: asset?.ownership?.owner,
          tokenProgram: asset?.token_info?.token_program,
        });
      }

      // Fallback to basic RPC
      const conn = getConnection();
      const mint = new PublicKey(ca);
      const supply = await conn.getTokenSupply(mint);

      return JSON.stringify({
        supply: supply?.value?.uiAmount,
        decimals: supply?.value?.decimals,
        note: 'Limited data without Helius API key',
      });
    } catch (err: any) {
      log.error(`Error fetching metadata for ${ca}`, { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  },
};

export const fetchHolders: AgentTool = {
  name: 'fetch_holders',
  description:
    'Fetch top token holders and holder distribution for a Solana token. Shows concentration risk and whale activity.',
  parameters: {
    type: 'object',
    properties: {
      contract_address: {
        type: 'string',
        description: 'The Solana token contract address',
      },
      limit: {
        type: 'number',
        description: 'Number of top holders to return (default: 20)',
      },
    },
    required: ['contract_address'],
  },
  execute: async (args) => {
    const ca = args.contract_address as string;
    const limit = (args.limit as number) || 20;
    log.info(`Fetching holders for ${ca}`);

    try {
      const cfg = getConfig();
      if (!cfg.HELIUS_API_KEY) {
        return JSON.stringify({ error: 'Helius API key required for holder data' });
      }

      // Use Helius to get token accounts
      const result = await fetchHeliusRpc('getTokenLargestAccounts', [ca]);

      const holders = (result?.value || []).slice(0, limit).map((h: any, i: number) => ({
        rank: i + 1,
        address: h.address,
        amount: h.uiAmount,
        percentage: h.uiAmount, // Will be calculated relative to supply
      }));

      const totalInTop = holders.reduce(
        (sum: number, h: any) => sum + (h.amount || 0),
        0
      );

      return JSON.stringify({
        topHolders: holders,
        totalInTopHolders: totalInTop,
        holderCount: holders.length,
        note: 'Percentage is raw amount — compare to total supply for concentration',
      });
    } catch (err: any) {
      log.error(`Error fetching holders for ${ca}`, { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  },
};

export const analyseWallet: AgentTool = {
  name: 'analyse_wallet',
  description:
    'Analyse a Solana wallet: recent transactions, token holdings, and patterns. Use this to check deployer wallets, top holders, or smart money wallets.',
  parameters: {
    type: 'object',
    properties: {
      wallet_address: {
        type: 'string',
        description: 'The Solana wallet address to analyse',
      },
    },
    required: ['wallet_address'],
  },
  execute: async (args) => {
    const wallet = args.wallet_address as string;
    log.info(`Analysing wallet ${wallet}`);

    try {
      const cfg = getConfig();
      if (!cfg.HELIUS_API_KEY) {
        return JSON.stringify({ error: 'Helius API key required for wallet analysis' });
      }

      // Get recent transactions
      const txns = await fetchHelius(`/addresses/${wallet}/transactions`, null);
      const recentTxns = (txns || []).slice(0, 20);

      // Get token balances
      const balances = await fetchHeliusRpc('getTokenAccountsByOwner', [
        wallet,
        { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
        { encoding: 'jsonParsed' },
      ]);

      const tokenBalances = (balances?.value || []).slice(0, 20).map((b: any) => ({
        mint: b.account?.data?.parsed?.info?.mint,
        amount: b.account?.data?.parsed?.info?.tokenAmount?.uiAmount,
      }));

      return JSON.stringify({
        recentTransactions: recentTxns.length,
        transactionSummary: recentTxns.slice(0, 5).map((tx: any) => ({
          signature: tx.signature,
          type: tx.type,
          description: tx.description,
          timestamp: tx.timestamp,
        })),
        tokenHoldings: tokenBalances.filter((b: any) => b.amount > 0),
      });
    } catch (err: any) {
      log.error(`Error analysing wallet ${wallet}`, { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  },
};
