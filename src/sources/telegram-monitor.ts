import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import type { TokenSignal } from '../types.js';
import { extractContractAddresses } from '../utils/solana.js';
import { getConfig, getMonitorChannels } from '../utils/config.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('telegram-monitor');

type SignalHandler = (signal: TokenSignal) => void;

export class TelegramMonitor {
  private client: TelegramClient | null = null;
  private handlers: SignalHandler[] = [];
  private running = false;

  onSignal(handler: SignalHandler): void {
    this.handlers.push(handler);
  }

  private emit(signal: TokenSignal): void {
    for (const handler of this.handlers) {
      try {
        handler(signal);
      } catch (err: any) {
        log.error('Signal handler error', { error: err.message });
      }
    }
  }

  async start(): Promise<void> {
    const cfg = getConfig();

    if (!cfg.TELEGRAM_API_ID || !cfg.TELEGRAM_API_HASH) {
      log.warn(
        'Telegram API credentials not configured. Telegram monitoring disabled. ' +
        'Set TELEGRAM_API_ID and TELEGRAM_API_HASH in .env'
      );
      return;
    }

    const apiId = parseInt(cfg.TELEGRAM_API_ID);
    const apiHash = cfg.TELEGRAM_API_HASH;
    const session = new StringSession(cfg.TELEGRAM_SESSION_STRING || '');

    this.client = new TelegramClient(session, apiId, apiHash, {
      connectionRetries: 5,
    });

    await this.client.start({
      phoneNumber: async () => {
        // This will prompt in terminal for first login
        const readline = await import('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        return new Promise(resolve => rl.question('Enter phone number: ', resolve));
      },
      password: async () => {
        const readline = await import('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        return new Promise(resolve => rl.question('Enter 2FA password: ', resolve));
      },
      phoneCode: async () => {
        const readline = await import('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        return new Promise(resolve => rl.question('Enter code: ', resolve));
      },
      onError: (err) => { log.error('Telegram auth error', { error: err.message }); },
    });

    // Save session for future use
    const sessionString = this.client.session.save() as unknown as string;
    if (sessionString && sessionString !== cfg.TELEGRAM_SESSION_STRING) {
      log.info('New session string generated. Add to TELEGRAM_SESSION_STRING in .env:');
      log.info(sessionString);
    }

    log.info('Telegram client connected');

    // Listen for new messages in monitored channels
    this.running = true;

    const channels = getMonitorChannels();
    if (channels.length === 0) {
      log.warn('No channels configured in TELEGRAM_MONITOR_CHANNELS');
      return;
    }

    log.info(`Monitoring ${channels.length} channels: ${channels.join(', ')}`);

    this.client.addEventHandler(
      async (event: any) => {
        if (!this.running) return;

        try {
          const message = event.message;
          if (!message || !message.text) return;

          // Get channel info
          const chat = await message.getChat();
          const channelName = (chat as any)?.title || (chat as any)?.username || 'unknown';

          // Extract Solana contract addresses from message
          const addresses = extractContractAddresses(message.text);

          for (const ca of addresses) {
            log.info(`Signal detected: ${ca} from ${channelName}`);

            this.emit({
              contractAddress: ca,
              source: `telegram:${channelName}`,
              sourceContext: message.text.substring(0, 500),
              detectedAt: new Date(),
            });
          }
        } catch (err: any) {
          log.error('Error processing message', { error: err.message });
        }
      },
      new (await import('telegram/events/index.js')).NewMessage({})
    );
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.client) {
      await this.client.disconnect();
      log.info('Telegram monitor stopped');
    }
  }
}
