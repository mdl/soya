import { Telegraf } from 'telegraf';
import type { TokenAnalysis } from '../types.js';
import { getConfig } from '../utils/config.js';
import { query } from '../db/postgres.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('alert-bot');

export class AlertBot {
  private bot: Telegraf | null = null;
  private chatId: string | null = null;

  async start(): Promise<void> {
    const cfg = getConfig();

    if (!cfg.TELEGRAM_BOT_TOKEN) {
      log.warn('TELEGRAM_BOT_TOKEN not configured, alert bot disabled');
      return;
    }

    this.chatId = cfg.TELEGRAM_CHAT_ID || null;
    this.bot = new Telegraf(cfg.TELEGRAM_BOT_TOKEN);

    // Register commands
    this.registerCommands();

    // Start bot
    this.bot.launch();
    log.info('Alert bot started');
  }

  private registerCommands(): void {
    if (!this.bot) return;

    this.bot.command('start', (ctx) => {
      ctx.reply(
        '🌱 *SOYA — Solana Token Analyser*\n\n' +
        'I will send you alerts when promising tokens are detected.\n\n' +
        'Commands:\n' +
        '/status — System status\n' +
        '/analyse <CA> — Force analyse a token\n' +
        '/label <CA> <gem|rug|neutral> [notes] — Label a token\n' +
        '/performance — Prediction accuracy\n' +
        '/recent — Recent analyses\n' +
        `/chatid — Show your chat ID`,
        { parse_mode: 'Markdown' }
      );
    });

    this.bot.command('chatid', (ctx) => {
      ctx.reply(`Your chat ID: \`${ctx.chat.id}\``, { parse_mode: 'Markdown' });
    });

    this.bot.command('status', async (ctx) => {
      try {
        const stats = await this.getSystemStats();
        ctx.reply(
          `📊 *SOYA Status*\n\n` +
          `Today:\n` +
          `• Tokens seen: ${stats.tokensSeen}\n` +
          `• Analysed: ${stats.tokensAnalysed}\n` +
          `• Alerts sent: ${stats.tokensAlerted}\n` +
          `• Cloud LLM calls: ${stats.cloudLlmCalls}\n\n` +
          `All time:\n` +
          `• Total tokens: ${stats.totalTokens}\n` +
          `• Observing: ${stats.observing}\n` +
          `• Gems: ${stats.gems}\n` +
          `• Rugs: ${stats.rugs}`,
          { parse_mode: 'Markdown' }
        );
      } catch (err: any) {
        ctx.reply(`Error: ${err.message}`);
      }
    });

    this.bot.command('label', async (ctx) => {
      const args = ctx.message.text.split(' ').slice(1);
      if (args.length < 2) {
        ctx.reply('Usage: /label <CA> <gem|rug|neutral> [notes]');
        return;
      }

      const [ca, label, ...notesParts] = args;
      const validLabels = ['gem', 'rug', 'neutral'];
      if (!validLabels.includes(label)) {
        ctx.reply(`Invalid label. Use: ${validLabels.join(', ')}`);
        return;
      }

      const notes = notesParts.join(' ') || null;

      try {
        await query(
          'INSERT INTO human_labels (token_ca, label, notes) VALUES ($1, $2, $3)',
          [ca, label, notes]
        );
        await query(
          `UPDATE tokens SET outcome_label = $1, updated_at = NOW() WHERE ca = $2`,
          [label, ca]
        );
        ctx.reply(`✅ Labeled ${ca.substring(0, 8)}... as *${label}*${notes ? `\nNotes: ${notes}` : ''}`, {
          parse_mode: 'Markdown',
        });
      } catch (err: any) {
        ctx.reply(`Error: ${err.message}`);
      }
    });

    this.bot.command('performance', async (ctx) => {
      try {
        const perf = await this.getPerformanceStats();
        ctx.reply(
          `📈 *Prediction Performance*\n\n` +
          `Total labeled: ${perf.total}\n` +
          `Gems found: ${perf.gems} (${perf.gemRate}%)\n` +
          `Rugs avoided: ${perf.rugsSkipped}\n` +
          `False positives: ${perf.falsePositives}\n` +
          `Accuracy: ${perf.accuracy}%`,
          { parse_mode: 'Markdown' }
        );
      } catch (err: any) {
        ctx.reply(`Error: ${err.message}`);
      }
    });

    this.bot.command('recent', async (ctx) => {
      try {
        const result = await query(
          `SELECT t.ca, t.name, t.symbol, ta.score, ta.recommendation, ta.analysed_at 
           FROM token_analyses ta 
           JOIN tokens t ON t.ca = ta.token_ca 
           ORDER BY ta.analysed_at DESC LIMIT 10`
        );

        if (result.rows.length === 0) {
          ctx.reply('No analyses yet.');
          return;
        }

        const lines = result.rows.map(
          (r: any) =>
            `${r.recommendation === 'alert' ? '🚨' : r.recommendation === 'observe' ? '👀' : '⏭️'} ` +
            `*${r.symbol || r.name || r.ca.substring(0, 8)}* — Score: ${r.score}/10\n` +
            `\`${r.ca}\``
        );

        ctx.reply(`📋 *Recent Analyses*\n\n${lines.join('\n\n')}`, {
          parse_mode: 'Markdown',
        });
      } catch (err: any) {
        ctx.reply(`Error: ${err.message}`);
      }
    });

    // Handle /analyse — will be wired up by the orchestrator
    this.bot.command('analyse', (ctx) => {
      const ca = ctx.message.text.split(' ')[1];
      if (!ca) {
        ctx.reply('Usage: /analyse <contract_address>');
        return;
      }
      // Emit event for orchestrator to pick up
      this.onAnalyseRequest?.(ca, ctx.chat.id.toString());
      ctx.reply(`🔍 Queuing analysis for \`${ca}\`...`, { parse_mode: 'Markdown' });
    });
  }

  // Callback for manual analyse requests
  onAnalyseRequest?: (ca: string, chatId: string) => void;

  /**
   * Send a token alert to the configured chat.
   */
  async sendAlert(analysis: TokenAnalysis): Promise<void> {
    if (!this.bot || !this.chatId) {
      log.warn('Cannot send alert: bot or chatId not configured');
      return;
    }

    const positiveSignals = analysis.signals
      .filter(s => s.type === 'positive')
      .map(s => `✅ ${s.detail}`)
      .join('\n');

    const negativeSignals = analysis.signals
      .filter(s => s.type === 'negative')
      .map(s => `❌ ${s.detail}`)
      .join('\n');

    const neutralSignals = analysis.signals
      .filter(s => s.type === 'neutral')
      .map(s => `⚠️ ${s.detail}`)
      .join('\n');

    const scoreEmoji = analysis.score >= 8 ? '🔥' : analysis.score >= 7 ? '🚨' : '👀';

    const message =
      `${scoreEmoji} *SOYA ALERT — Score: ${analysis.score}/10*\n` +
      `Confidence: ${(analysis.confidence * 100).toFixed(0)}%\n\n` +
      `Token: \`${analysis.contractAddress}\`\n\n` +
      `*Key Findings:*\n` +
      `${positiveSignals}\n` +
      `${negativeSignals}\n` +
      `${neutralSignals}\n\n` +
      `*Reasoning:*\n${analysis.reasoning.substring(0, 500)}\n\n` +
      `📊 [DEXScreener](https://dexscreener.com/solana/${analysis.contractAddress}) | ` +
      `🔍 [Birdeye](https://birdeye.so/token/${analysis.contractAddress}?chain=solana) | ` +
      `🗺️ [BubbleMaps](https://app.bubblemaps.io/sol/token/${analysis.contractAddress}) | ` +
      `✅ [RugCheck](https://rugcheck.xyz/tokens/${analysis.contractAddress})`;

    try {
      await this.bot.telegram.sendMessage(this.chatId, message, {
        parse_mode: 'Markdown',
        link_preview_options: { is_disabled: true },
      });
      log.info(`Alert sent for ${analysis.contractAddress}`);
    } catch (err: any) {
      log.error(`Failed to send alert`, { error: err.message });
    }
  }

  private async getSystemStats() {
    const today = await query(
      `SELECT * FROM system_stats WHERE stat_date = CURRENT_DATE`
    );

    const totals = await query(`
      SELECT 
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'observing') as observing,
        COUNT(*) FILTER (WHERE outcome_label = 'gem') as gems,
        COUNT(*) FILTER (WHERE outcome_label = 'rug') as rugs
      FROM tokens
    `);

    const row = today.rows[0] || {};
    const total = totals.rows[0] || {};

    return {
      tokensSeen: row.tokens_seen || 0,
      tokensAnalysed: row.tokens_analysed || 0,
      tokensAlerted: row.tokens_alerted || 0,
      cloudLlmCalls: row.cloud_llm_calls || 0,
      totalTokens: total.total || 0,
      observing: total.observing || 0,
      gems: total.gems || 0,
      rugs: total.rugs || 0,
    };
  }

  private async getPerformanceStats() {
    const result = await query(`
      SELECT 
        COUNT(*) FILTER (WHERE outcome_label IS NOT NULL) as total,
        COUNT(*) FILTER (WHERE outcome_label = 'gem') as gems,
        COUNT(*) FILTER (WHERE outcome_label = 'rug' AND status != 'alerted') as rugs_skipped,
        COUNT(*) FILTER (WHERE outcome_label = 'rug' AND status = 'alerted') as false_positives
      FROM tokens
    `);

    const row = result.rows[0] || {};
    const total = parseInt(row.total) || 0;
    const gems = parseInt(row.gems) || 0;
    const falsePositives = parseInt(row.false_positives) || 0;

    return {
      total,
      gems,
      gemRate: total > 0 ? ((gems / total) * 100).toFixed(1) : '0',
      rugsSkipped: parseInt(row.rugs_skipped) || 0,
      falsePositives,
      accuracy: total > 0 ? (((total - falsePositives) / total) * 100).toFixed(1) : '0',
    };
  }

  async stop(): Promise<void> {
    if (this.bot) {
      this.bot.stop();
      log.info('Alert bot stopped');
    }
  }
}
