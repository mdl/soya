import type { AgentTool } from '../../types.js';
import { rateLimited } from '../../utils/rate-limiter.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('tool:social');

export const searchTwitter: AgentTool = {
  name: 'search_twitter',
  description:
    'Search Twitter/X for mentions of a token by name, symbol, or contract address. Returns recent tweets and basic sentiment analysis. Note: uses web scraping so results may be limited.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query — use token symbol like "$TOKEN" or contract address',
      },
    },
    required: ['query'],
  },
  execute: async (args) => {
    const searchQuery = args.query as string;
    log.info(`Searching Twitter for: ${searchQuery}`);

    try {
      // Use Nitter instances or Twitter search scraping
      // This is a simplified version — in production you'd use a proper scraper
      const nitterInstances = [
        'nitter.privacydev.net',
        'nitter.poast.org',
        'nitter.woodland.cafe',
      ];

      for (const instance of nitterInstances) {
        try {
          const url = `https://${instance}/search?f=tweets&q=${encodeURIComponent(searchQuery)}`;
          const response = await rateLimited('twitter', async () => {
            return fetch(url, {
              headers: {
                'User-Agent':
                  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              },
            });
          }, { intervalMs: 2000, intervalCap: 1 });

          if (response.ok) {
            const html = await response.text();
            // Basic extraction of tweet content
            const tweetMatches = html.match(/class="tweet-content[^"]*"[^>]*>([^<]+)</g) || [];
            const tweets = tweetMatches.slice(0, 10).map(t =>
              t.replace(/class="tweet-content[^"]*"[^>]*>/, '').trim()
            );

            return JSON.stringify({
              source: instance,
              query: searchQuery,
              tweetCount: tweets.length,
              tweets,
              note: 'Results from Nitter — may not reflect all Twitter activity',
            });
          }
        } catch {
          continue; // Try next instance
        }
      }

      return JSON.stringify({
        query: searchQuery,
        error: 'Unable to reach any Twitter/Nitter endpoint',
        suggestion: 'Try using the browse_website tool to check Twitter directly',
      });
    } catch (err: any) {
      log.error(`Error searching Twitter for ${searchQuery}`, { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  },
};

export const searchTelegram: AgentTool = {
  name: 'search_telegram',
  description:
    'Search for a token mention across Telegram by checking common crypto group search engines. Limited to publicly indexed messages.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query — token name, symbol, or contract address',
      },
    },
    required: ['query'],
  },
  execute: async (args) => {
    const searchQuery = args.query as string;
    log.info(`Searching Telegram for: ${searchQuery}`);

    try {
      // Use tgstat.com or similar public Telegram search
      const response = await rateLimited('telegram-search', async () => {
        return fetch(
          `https://search.buzz/search?q=${encodeURIComponent(searchQuery)}&type=channels`,
          {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            },
          }
        );
      }, { intervalMs: 2000, intervalCap: 1 });

      if (response.ok) {
        const text = await response.text();
        return JSON.stringify({
          query: searchQuery,
          found: text.includes(searchQuery),
          contentPreview: text.substring(0, 3000),
          note: 'Basic Telegram search — use browse_website for deeper analysis',
        });
      }

      return JSON.stringify({
        query: searchQuery,
        error: 'Telegram search endpoint unavailable',
      });
    } catch (err: any) {
      log.error(`Error searching Telegram for ${searchQuery}`, { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  },
};
