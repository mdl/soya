import { Connection, PublicKey } from '@solana/web3.js';
import { getConfig } from './config.js';
import { createLogger } from './logger.js';

const log = createLogger('solana');

let _connection: Connection | null = null;

export function getConnection(): Connection {
  if (!_connection) {
    const cfg = getConfig();
    _connection = new Connection(cfg.SOLANA_RPC_URL, 'confirmed');
    log.info(`Connected to Solana RPC: ${cfg.SOLANA_RPC_URL}`);
  }
  return _connection;
}

/**
 * Extract Solana contract addresses from text.
 * Solana addresses are base58-encoded, 32-44 characters.
 */
export function extractContractAddresses(text: string): string[] {
  const regex = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
  const matches = text.match(regex) || [];

  // Filter to only valid Solana public keys
  return matches.filter(addr => {
    try {
      new PublicKey(addr);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Validate a single Solana address.
 */
export function isValidSolanaAddress(address: string): boolean {
  try {
    new PublicKey(address);
    return true;
  } catch {
    return false;
  }
}

/**
 * Get token account info from on-chain.
 */
export async function getTokenInfo(mintAddress: string) {
  const conn = getConnection();
  const mint = new PublicKey(mintAddress);

  try {
    const accountInfo = await conn.getAccountInfo(mint);
    if (!accountInfo) return null;

    const supply = await conn.getTokenSupply(mint);

    return {
      exists: true,
      owner: accountInfo.owner.toBase58(),
      lamports: accountInfo.lamports,
      supply: supply.value.uiAmount,
      decimals: supply.value.decimals,
    };
  } catch (err) {
    log.error(`Failed to fetch token info for ${mintAddress}`, { error: err });
    return null;
  }
}
