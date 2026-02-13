import 'dotenv/config';
import type { TokenSignal } from './types.js';
import { getConfig } from './utils/config.js';
import { createLogger } from './utils/logger.js';
import { runMigrations } from './db/migrations.js';
import { ensureCollection } from './db/qdrant.js';
import { query } from './db/postgres.js';
import { closePool } from './db/postgres.js';
import { closeRedis } from './db/redis.js';
import { fastFilter } from './filter/fast-filter.js';
import { AnalysisAgent } from './agent/agent.js';
import { OllamaProvider } from './agent/llm/ollama.js';
import { OpenAIProvider } from './agent/llm/openai.js';
import { fetchTokenMetadata, fetchHolders, analyseWallet } from './agent/tools/blockchain.js';
import { fetchDexData, fetchTrendingTokens } from './agent/tools/dex.js';
import { browseWebsite, checkRugPull, closeBrowser } from './agent/tools/browser.js';
import { createMemoryTool } from './agent/tools/memory.js';
import { searchTwitter, searchTelegram } from './agent/tools/social.js';
import { TelegramMonitor } from './sources/telegram-monitor.js';
import { ObservationEngine } from './observation/observer.js';
import { AlertBot } from './alerts/bot.js';
import { KnowledgeLayer } from './knowledge/knowledge.js';

const log = createLogger('main');

class Soya {
  private monitor: TelegramMonitor;
  private agent: AnalysisAgent;
  private observer: ObservationEngine;
  private alertBot: AlertBot;
  private knowledge: KnowledgeLayer;
  private processingQueue: TokenSignal[] = [];
  private isProcessing = false;

  constructor() {
    const cfg = getConfig();

    // Initialize LLM providers
    const ollamaProvider = new OllamaProvider();
    const openaiProvider = cfg.OPENAI_API_KEY ? new OpenAIProvider() : null;

    // Use Ollama for embeddings (free, local)
    const embedProvider = ollamaProvider;

    // Initialize knowledge layer
    this.knowledge = new KnowledgeLayer(embedProvider);

    // Initialize agent with all tools
    const memoryTool = createMemoryTool(embedProvider);
    this.agent = new AnalysisAgent(ollamaProvider, openaiProvider, [
      fetchTokenMetadata,
      fetchHolders,
      analyseWallet,
      fetchDexData,
      fetchTrendingTokens,
      browseWebsite,
      checkRugPull,
      memoryTool,
      searchTwitter,
      searchTelegram,
    ]);

    // Initialize observation engine
    this.observer = new ObservationEngine(ollamaProvider);

    // Initialize Telegram components
    this.monitor = new TelegramMonitor();
    this.alertBot = new AlertBot();
  }

  async start(): Promise<void> {
    log.info('🌱 Starting SOYA — Solana Token Analyser');
    const cfg = getConfig();

    // 1. Run database migrations
    log.info('Running database migrations...');
    await runMigrations();

    // 2. Ensure vector DB collection exists
    try {
      await ensureCollection();
    } catch (err: any) {
      log.warn(`Qdrant not available: ${err.message}. Vector memory will be disabled.`);
    }

    // 3. Start observation engine worker
    this.observer.startWorker();

    // 4. Start alert bot
    await this.alertBot.start();

    // Wire up manual analyse command
    this.alertBot.onAnalyseRequest = (ca: string) => {
      this.queueSignal({
        contractAddress: ca,
        source: 'manual',
        sourceContext: 'Requested via /analyse command',
        detectedAt: new Date(),
      });
    };

    // 5. Start Telegram channel monitor
    this.monitor.onSignal((signal) => this.queueSignal(signal));

    try {
      await this.monitor.start();
    } catch (err: any) {
      log.warn(`Telegram monitor failed to start: ${err.message}`);
      log.info('System running without Telegram monitoring. Use /analyse to manually submit tokens.');
    }

    // 6. Ensure today's stats row exists
    await query(
      `INSERT INTO system_stats (stat_date) VALUES (CURRENT_DATE) ON CONFLICT (stat_date) DO NOTHING`
    );

    log.info('🌱 SOYA is running');
    log.info(`Alert threshold: score >= ${cfg.ALERT_SCORE_THRESHOLD}`);
    log.info('Waiting for token signals...');

    // Handle graceful shutdown
    const shutdown = async () => {
      log.info('Shutting down...');
      await this.stop();
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  /**
   * Queue a token signal for processing.
   */
  private queueSignal(signal: TokenSignal): void {
    log.info(`Signal queued: ${signal.contractAddress} from ${signal.source}`);
    this.processingQueue.push(signal);
    this.processQueue();
  }

  /**
   * Process queued signals sequentially to manage resources.
   */
  private async processQueue(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;

    while (this.processingQueue.length > 0) {
      const signal = this.processingQueue.shift()!;
      try {
        await this.processSignal(signal);
      } catch (err: any) {
        log.error(`Failed to process signal ${signal.contractAddress}`, {
          error: err.message,
        });
      }
    }

    this.isProcessing = false;
  }

  /**
   * Full processing pipeline for a single token signal.
   */
  private async processSignal(signal: TokenSignal): Promise<void> {
    const { contractAddress: ca } = signal;
    const cfg = getConfig();

    log.info(`Processing signal: ${ca}`);

    // Update daily stats
    await query(
      `UPDATE system_stats SET tokens_seen = tokens_seen + 1 WHERE stat_date = CURRENT_DATE`
    );

    // 1. Fast filter
    const filterResult = await fastFilter(signal);

    if (!filterResult.pass) {
      log.info(`Token ${ca} FILTERED OUT: ${filterResult.reason}`);
      // Still store it for records
      await query(
        `INSERT INTO tokens (ca, source, source_context, status, metadata) 
         VALUES ($1, $2, $3, 'filtered', $4)
         ON CONFLICT (ca) DO NOTHING`,
        [ca, signal.source, signal.sourceContext, JSON.stringify({
          filterReason: filterResult.reason,
          ...filterResult.metadata,
        })]
      );
      return;
    }

    // 2. Store token as pending analysis
    await query(
      `INSERT INTO tokens (ca, name, symbol, source, source_context, status, metadata) 
       VALUES ($1, $2, $3, $4, $5, 'analysing', $6)
       ON CONFLICT (ca) DO UPDATE SET status = 'analysing', updated_at = NOW()`,
      [
        ca,
        filterResult.metadata?.name || null,
        filterResult.metadata?.symbol || null,
        signal.source,
        signal.sourceContext,
        JSON.stringify(filterResult.metadata || {}),
      ]
    );

    // 3. Run agent analysis
    log.info(`Running agent analysis for ${ca}...`);
    const performanceStats = await this.knowledge.getPerformanceStats();
    const analysis = await this.agent.analyse(signal, performanceStats);

    // 4. Store analysis
    await query(
      `INSERT INTO token_analyses (token_ca, score, confidence, reasoning, recommendation, signals, raw_data, llm_model_used, cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        ca,
        analysis.score,
        analysis.confidence,
        analysis.reasoning,
        analysis.recommendation,
        JSON.stringify(analysis.signals),
        JSON.stringify(analysis.rawData),
        analysis.modelUsed,
        analysis.costUsd,
      ]
    );

    await query(
      `UPDATE system_stats SET tokens_analysed = tokens_analysed + 1 WHERE stat_date = CURRENT_DATE`
    );

    // 5. Store in vector DB for future similarity search
    await this.knowledge.storeTokenProfile(
      ca,
      filterResult.metadata?.name || '',
      filterResult.metadata?.symbol || '',
      analysis.reasoning,
      analysis.score,
      null // outcome not known yet
    );

    // 6. Decision: alert or skip
    if (analysis.score >= cfg.ALERT_SCORE_THRESHOLD) {
      log.info(`🚨 ALERT: ${ca} scored ${analysis.score}/10`);

      await query(
        `UPDATE tokens SET status = 'alerted', updated_at = NOW() WHERE ca = $1`,
        [ca]
      );
      await query(
        `UPDATE system_stats SET tokens_alerted = tokens_alerted + 1 WHERE stat_date = CURRENT_DATE`
      );

      // Send alert
      await this.alertBot.sendAlert(analysis);

      // Start observation
      await this.observer.startObserving(ca, analysis.suggestedObservationDays);
    } else if (analysis.recommendation === 'observe') {
      log.info(`👀 Observing: ${ca} scored ${analysis.score}/10`);
      await query(
        `UPDATE tokens SET status = 'observing', updated_at = NOW() WHERE ca = $1`,
        [ca]
      );
      await this.observer.startObserving(ca, analysis.suggestedObservationDays);
    } else {
      log.info(`⏭️ Skipping: ${ca} scored ${analysis.score}/10`);
      await query(
        `UPDATE tokens SET status = 'skipped', updated_at = NOW() WHERE ca = $1`,
        [ca]
      );
    }
  }

  async stop(): Promise<void> {
    log.info('Stopping SOYA...');
    await this.monitor.stop();
    await this.alertBot.stop();
    await this.observer.stop();
    await closeBrowser();
    await closePool();
    await closeRedis();
    log.info('SOYA stopped');
  }
}

// Start the application
const soya = new Soya();
soya.start().catch((err) => {
  log.error('Fatal error', { error: err });
  process.exit(1);
});
