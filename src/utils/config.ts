import 'dotenv/config';
import { z } from 'zod';

const configSchema = z.object({
  // Database
  DATABASE_URL: z.string(),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  QDRANT_URL: z.string().default('http://localhost:6333'),

  // LLM
  OLLAMA_URL: z.string().default('http://localhost:11434'),
  OLLAMA_MODEL: z.string().default('llama3.1:8b'),
  OLLAMA_EMBED_MODEL: z.string().default('nomic-embed-text'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),

  // Solana
  SOLANA_RPC_URL: z.string().default('https://api.mainnet-beta.solana.com'),
  HELIUS_API_KEY: z.string().optional(),

  // Telegram
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  TELEGRAM_API_ID: z.string().optional(),
  TELEGRAM_API_HASH: z.string().optional(),
  TELEGRAM_SESSION_STRING: z.string().optional(),
  TELEGRAM_MONITOR_CHANNELS: z.string().optional(),

  // Analysis settings
  ALERT_SCORE_THRESHOLD: z.coerce.number().default(7),
  MAX_CLOUD_LLM_CALLS_PER_DAY: z.coerce.number().default(50),
  OBSERVATION_MAX_DAYS: z.coerce.number().default(30),
});

export type Config = z.infer<typeof configSchema>;

let _config: Config | null = null;

export function getConfig(): Config {
  if (!_config) {
    _config = configSchema.parse(process.env);
  }
  return _config;
}

export function getMonitorChannels(): string[] {
  const cfg = getConfig();
  if (!cfg.TELEGRAM_MONITOR_CHANNELS) return [];
  return cfg.TELEGRAM_MONITOR_CHANNELS.split(',').map(c => c.trim()).filter(Boolean);
}
