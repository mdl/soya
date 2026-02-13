import type { AgentTool } from '../../types.js';
import { findSimilarTokens } from '../../db/qdrant.js';
import { createLogger } from '../../utils/logger.js';
import type { LLMProvider } from '../llm/provider.js';

const log = createLogger('tool:memory');

/**
 * Creates a memory query tool that uses embeddings to find similar past tokens.
 * Needs the LLM provider reference for generating embeddings.
 */
export function createMemoryTool(embedProvider: LLMProvider): AgentTool {
  return {
    name: 'query_memory',
    description:
      'Search the vector database for similar tokens that were previously analysed. Returns the most similar past tokens with their outcomes (gem/rug/neutral). Use this to check if the current token matches patterns of past winners or scams.',
    parameters: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description:
            'A text description of the token to search for similar ones. Include key characteristics like: token type, liquidity level, holder distribution, social presence, contract features.',
        },
        limit: {
          type: 'number',
          description: 'Number of similar tokens to return (default: 5)',
        },
        exclude_ca: {
          type: 'string',
          description: 'Optionally exclude a specific contract address from results',
        },
      },
      required: ['description'],
    },
    execute: async (args) => {
      const description = args.description as string;
      const limit = (args.limit as number) || 5;
      const excludeCa = args.exclude_ca as string | undefined;

      log.info('Querying memory for similar tokens');

      try {
        const embedding = await embedProvider.embed(description);
        const similar = await findSimilarTokens(embedding, limit, excludeCa);

        if (similar.length === 0) {
          return JSON.stringify({
            found: false,
            message: 'No similar tokens found in memory. The database may be empty (bootstrapping phase).',
          });
        }

        return JSON.stringify({
          found: true,
          count: similar.length,
          similarTokens: similar.map(s => ({
            contractAddress: s.tokenCa,
            name: s.payload.name,
            symbol: s.payload.symbol,
            similarityScore: s.score,
            analysisScore: s.payload.score,
            outcome: s.payload.outcome_label || 'pending',
            summary: s.payload.summary,
          })),
        });
      } catch (err: any) {
        log.error('Error querying memory', { error: err.message });
        return JSON.stringify({ error: err.message });
      }
    },
  };
}
