import type { AgentTool } from '../../types.js';
import { chromium, type Browser, type Page } from 'playwright';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('tool:browser');

let _browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  if (!_browser || !_browser.isConnected()) {
    _browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    log.info('Browser launched');
  }
  return _browser;
}

export async function closeBrowser(): Promise<void> {
  if (_browser) {
    await _browser.close();
    _browser = null;
    log.info('Browser closed');
  }
}

async function scrapeWithTimeout(url: string, timeoutMs = 15000): Promise<string> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });

  const page = await context.newPage();

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    // Wait a bit for JS rendering
    await page.waitForTimeout(3000);

    // Extract text content, removing scripts and styles
    const content = await page.evaluate(`
      (function() {
        var elements = document.querySelectorAll('script, style, noscript, svg');
        elements.forEach(function(el) { el.remove(); });
        var body = document.body;
        if (!body) return '';
        return body.innerText.substring(0, 10000);
      })()
    `) as string;

    return content;
  } finally {
    await page.close();
    await context.close();
  }
}

export const browseWebsite: AgentTool = {
  name: 'browse_website',
  description:
    'Open a URL in a headless browser and extract its text content. Use this to visit token websites, DexTools, BubbleMaps, RugCheck, or any other analysis site. Returns the text content of the page (up to 10K characters).',
  parameters: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'The URL to visit and extract content from',
      },
    },
    required: ['url'],
  },
  execute: async (args) => {
    const url = args.url as string;
    log.info(`Browsing: ${url}`);

    try {
      const content = await scrapeWithTimeout(url);

      if (!content.trim()) {
        return JSON.stringify({
          url,
          content: '',
          note: 'Page loaded but no text content was extracted. The site may be heavily JavaScript-dependent or blocking scrapers.',
        });
      }

      return JSON.stringify({
        url,
        contentLength: content.length,
        content: content.trim(),
      });
    } catch (err: any) {
      log.error(`Error browsing ${url}`, { error: err.message });
      return JSON.stringify({ url, error: err.message });
    }
  },
};

export const checkRugPull: AgentTool = {
  name: 'check_rug_pull',
  description:
    'Check a Solana token on RugCheck.xyz for honeypot detection, contract safety analysis, and risk assessment.',
  parameters: {
    type: 'object',
    properties: {
      contract_address: {
        type: 'string',
        description: 'The Solana token contract address to check',
      },
    },
    required: ['contract_address'],
  },
  execute: async (args) => {
    const ca = args.contract_address as string;
    log.info(`Checking rug risk for ${ca}`);

    try {
      // Try RugCheck API first
      const response = await fetch(`https://api.rugcheck.xyz/v1/tokens/${ca}/report/summary`);

      if (response.ok) {
        const data = await response.json() as Record<string, any>;
        return JSON.stringify({
          source: 'rugcheck_api',
          ...data,
        });
      }

      // Fallback to scraping
      const content = await scrapeWithTimeout(
        `https://rugcheck.xyz/tokens/${ca}`,
        20000
      );
      return JSON.stringify({
        source: 'rugcheck_scrape',
        content: content.substring(0, 5000),
      });
    } catch (err: any) {
      log.error(`Error checking rug for ${ca}`, { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  },
};
