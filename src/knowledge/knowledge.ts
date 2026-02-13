import type { LLMProvider } from '../agent/llm/provider.js';
import { upsertTokenEmbedding, type TokenEmbeddingPayload } from '../db/qdrant.js';
import { query } from '../db/postgres.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('knowledge');

/**
 * Knowledge layer — embeds analysed tokens into the vector DB
 * and provides performance statistics for agent self-improvement.
 */
export class KnowledgeLayer {
  private embedProvider: LLMProvider;

  constructor(embedProvider: LLMProvider) {
    this.embedProvider = embedProvider;
  }

  /**
   * Store a token analysis result in the vector DB for future similarity search.
   */
  async storeTokenProfile(
    tokenCa: string,
    name: string,
    symbol: string,
    analysisReasoning: string,
    score: number | null,
    outcomeLabel: string | null
  ): Promise<void> {
    // Create a text summary for embedding
    const summary = this.createEmbeddingText(
      tokenCa,
      name,
      symbol,
      analysisReasoning,
      score,
      outcomeLabel
    );

    try {
      const embedding = await this.embedProvider.embed(summary);

      const payload: TokenEmbeddingPayload = {
        token_ca: tokenCa,
        name,
        symbol,
        summary,
        score,
        outcome_label: outcomeLabel,
        analysed_at: new Date().toISOString(),
      };

      await upsertTokenEmbedding(tokenCa, embedding, payload);
      log.info(`Stored embedding for ${tokenCa} (${symbol})`);
    } catch (err: any) {
      log.error(`Failed to store embedding for ${tokenCa}`, { error: err.message });
    }
  }

  /**
   * Get performance statistics as a formatted string for the agent's system prompt.
   */
  async getPerformanceStats(): Promise<string> {
    try {
      const result = await query(`
        SELECT 
          COUNT(*) FILTER (WHERE outcome_label IS NOT NULL) as total_labeled,
          COUNT(*) FILTER (WHERE outcome_label = 'gem') as gems,
          COUNT(*) FILTER (WHERE outcome_label = 'rug') as rugs,
          COUNT(*) FILTER (WHERE outcome_label = 'neutral') as neutrals,
          AVG(ta.score) FILTER (WHERE t.outcome_label = 'gem') as avg_gem_score,
          AVG(ta.score) FILTER (WHERE t.outcome_label = 'rug') as avg_rug_score,
          COUNT(*) FILTER (WHERE t.outcome_label = 'rug' AND ta.score >= 7) as false_positives,
          COUNT(*) FILTER (WHERE t.outcome_label = 'gem' AND ta.score < 5) as missed_gems
        FROM tokens t
        LEFT JOIN token_analyses ta ON ta.token_ca = t.ca
      `);

      const row = result.rows[0] || {};
      const total = parseInt(row.total_labeled) || 0;

      if (total < 5) {
        return 'Insufficient data — system is still in bootstrapping phase. Be cautious with scores.';
      }

      return `Analysis of ${total} labeled tokens:
- Gems: ${row.gems || 0}, Rugs: ${row.rugs || 0}, Neutral: ${row.neutrals || 0}
- Average score for gems: ${parseFloat(row.avg_gem_score || 0).toFixed(1)}, for rugs: ${parseFloat(row.avg_rug_score || 0).toFixed(1)}
- False positives (scored ≥7 but turned out rug): ${row.false_positives || 0}
- Missed gems (scored <5 but turned out gem): ${row.missed_gems || 0}`;
    } catch (err: any) {
      log.error('Failed to get performance stats', { error: err.message });
      return 'Performance stats unavailable.';
    }
  }

  private createEmbeddingText(
    tokenCa: string,
    name: string,
    symbol: string,
    reasoning: string,
    score: number | null,
    outcomeLabel: string | null
  ): string {
    return [
      `Token: ${name} (${symbol})`,
      `Address: ${tokenCa}`,
      `Analysis score: ${score ?? 'N/A'}`,
      `Outcome: ${outcomeLabel ?? 'pending'}`,
      `Analysis: ${reasoning.substring(0, 500)}`,
    ].join('\n');
  }
}
