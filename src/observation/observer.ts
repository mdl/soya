import { Queue, Worker, type Job } from 'bullmq';
import { query } from '../db/postgres.js';
import type { LLMProvider } from '../agent/llm/provider.js';
import { getObservationPrompt } from '../agent/prompts/system.js';
import { rateLimited } from '../utils/rate-limiter.js';
import { createLogger } from '../utils/logger.js';
import { getConfig } from '../utils/config.js';

const log = createLogger('observer');

const QUEUE_NAME = 'observations';

interface ObservationJob {
  tokenCa: string;
  intervalMinutes: number;
  startedAt: string;
  iteration: number;
}

export class ObservationEngine {
  private queue: Queue;
  private worker: Worker | null = null;
  private llm: LLMProvider;

  constructor(llm: LLMProvider) {
    const cfg = getConfig();
    this.queue = new Queue(QUEUE_NAME, { connection: { url: cfg.REDIS_URL } });
    this.llm = llm;
  }

  /**
   * Start observing a token. Schedules periodic price/volume checks.
   */
  async startObserving(
    tokenCa: string,
    observationDays: number = 14
  ): Promise<void> {
    log.info(`Starting observation for ${tokenCa} (${observationDays} days)`);

    // Update token status
    await query('UPDATE tokens SET status = $1 WHERE ca = $2', ['observing', tokenCa]);

    // Schedule first observation immediately
    await this.queue.add(
      'observe',
      {
        tokenCa,
        intervalMinutes: 5, // Start frequent
        startedAt: new Date().toISOString(),
        iteration: 0,
      } satisfies ObservationJob,
      {
        jobId: `obs_${tokenCa}_0`,
      }
    );
  }

  /**
   * Start the observation worker that processes scheduled observation jobs.
   */
  startWorker(): void {
    const cfg = getConfig();

    this.worker = new Worker(
      QUEUE_NAME,
      async (job: Job<ObservationJob>) => {
        await this.processObservation(job.data);
      },
      {
        connection: { url: cfg.REDIS_URL },
        concurrency: 3,
      }
    );

    this.worker.on('failed', (job, err) => {
      log.error(`Observation job failed: ${job?.id}`, { error: err.message });
    });

    log.info('Observation worker started');
  }

  private async processObservation(data: ObservationJob): Promise<void> {
    const { tokenCa, iteration, startedAt } = data;
    log.info(`Processing observation #${iteration} for ${tokenCa}`);

    // 1. Fetch current market data
    const snapshot = await this.fetchSnapshot(tokenCa);

    if (snapshot) {
      // 2. Store snapshot
      await query(
        `INSERT INTO observations (token_ca, price_usd, volume_24h, market_cap, liquidity, holder_count)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          tokenCa,
          snapshot.priceUsd,
          snapshot.volume24h,
          snapshot.marketCap,
          snapshot.liquidity,
          snapshot.holderCount,
        ]
      );
    }

    // 3. Check if we should evaluate outcomes
    const startDate = new Date(startedAt);
    const daysSinceStart = (Date.now() - startDate.getTime()) / (1000 * 60 * 60 * 24);

    // Determine next observation interval based on age
    let nextIntervalMinutes: number;
    if (daysSinceStart < 1) {
      nextIntervalMinutes = 5;
    } else if (daysSinceStart < 7) {
      nextIntervalMinutes = 30;
    } else if (daysSinceStart < 30) {
      nextIntervalMinutes = 120;
    } else {
      // Stop observing after max days
      log.info(`Observation period ended for ${tokenCa} (${daysSinceStart.toFixed(0)} days)`);
      await this.labelOutcome(tokenCa);
      return;
    }

    // 4. Check for obvious exit conditions
    if (snapshot) {
      if (snapshot.liquidity !== null && snapshot.liquidity < 100) {
        log.info(`Token ${tokenCa} liquidity dropped to $${snapshot.liquidity} — labeling as rug`);
        await this.setOutcome(tokenCa, 'rug', 'Liquidity dropped below $100');
        return;
      }
    }

    // 5. Periodically (every 10 iterations) ask LLM to evaluate
    if (iteration > 0 && iteration % 10 === 0) {
      await this.labelOutcome(tokenCa);
    }

    // 6. Schedule next observation
    const nextIteration = iteration + 1;
    await this.queue.add(
      'observe',
      {
        tokenCa,
        intervalMinutes: nextIntervalMinutes,
        startedAt,
        iteration: nextIteration,
      } satisfies ObservationJob,
      {
        jobId: `obs_${tokenCa}_${nextIteration}`,
        delay: nextIntervalMinutes * 60 * 1000,
      }
    );
  }

  private async fetchSnapshot(tokenCa: string) {
    try {
      const data = await rateLimited('dexscreener', async () => {
        const response = await fetch(
          `https://api.dexscreener.com/latest/dex/tokens/${tokenCa}`
        );
        if (!response.ok) throw new Error(`DEXScreener ${response.status}`);
        return response.json() as Promise<{ pairs?: any[] }>;
      }, { intervalMs: 1000, intervalCap: 5 });

      const pairs = data?.pairs || [];
      if (pairs.length === 0) return null;

      const mainPair = pairs.sort(
        (a: any, b: any) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0)
      )[0];

      return {
        priceUsd: parseFloat(mainPair.priceUsd) || null,
        volume24h: mainPair.volume?.h24 || null,
        marketCap: mainPair.marketCap || null,
        liquidity: mainPair.liquidity?.usd || null,
        holderCount: null, // Would need separate API call
      };
    } catch (err: any) {
      log.error(`Failed to fetch snapshot for ${tokenCa}`, { error: err.message });
      return null;
    }
  }

  private async labelOutcome(tokenCa: string): Promise<void> {
    // Get observation history
    const observations = await query(
      `SELECT price_usd, volume_24h, liquidity, observed_at 
       FROM observations WHERE token_ca = $1 ORDER BY observed_at ASC`,
      [tokenCa]
    );

    if (observations.rows.length < 3) return;

    // Get initial analysis
    const analysis = await query(
      'SELECT score, reasoning FROM token_analyses WHERE token_ca = $1 ORDER BY analysed_at DESC LIMIT 1',
      [tokenCa]
    );

    const prompt = getObservationPrompt();
    const observationSummary = observations.rows.map((o: any) => ({
      price: o.price_usd,
      volume: o.volume_24h,
      liquidity: o.liquidity,
      time: o.observed_at,
    }));

    try {
      const response = await this.llm.chat(
        [
          { role: 'system', content: prompt },
          {
            role: 'user',
            content: `Token: ${tokenCa}
Initial analysis score: ${analysis.rows[0]?.score || 'N/A'}
Initial reasoning: ${analysis.rows[0]?.reasoning?.substring(0, 500) || 'N/A'}

Observation history (${observationSummary.length} data points):
${JSON.stringify(observationSummary.slice(-20))}

First observed price: $${observationSummary[0]?.price || 'unknown'}
Latest price: $${observationSummary[observationSummary.length - 1]?.price || 'unknown'}
`,
          },
        ],
        { jsonMode: true, temperature: 0.2 }
      );

      const result = JSON.parse(response.content || '{}');

      if (result.outcomeLabel && result.outcomeLabel !== 'pending') {
        await this.setOutcome(tokenCa, result.outcomeLabel, result.reasoning);

        if (!result.shouldContinueObserving) {
          log.info(`Stopping observation for ${tokenCa}: ${result.outcomeLabel}`);
        }
      }
    } catch (err: any) {
      log.error(`Failed to evaluate outcome for ${tokenCa}`, { error: err.message });
    }
  }

  private async setOutcome(
    tokenCa: string,
    label: string,
    details: string
  ): Promise<void> {
    await query(
      `UPDATE tokens SET outcome_label = $1, outcome_details = $2, status = 'completed', updated_at = NOW() WHERE ca = $3`,
      [label, JSON.stringify({ reasoning: details }), tokenCa]
    );
    log.info(`Token ${tokenCa} labeled as: ${label}`);
  }

  async stop(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      log.info('Observation worker stopped');
    }
    await this.queue.close();
  }
}
