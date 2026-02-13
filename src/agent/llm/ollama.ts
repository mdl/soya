import { Ollama, type ChatResponse } from 'ollama';
import type { LLMProvider } from './provider.js';
import type { LLMMessage, LLMResponse, LLMToolDef, LLMToolCall } from '../../types.js';
import { getConfig } from '../../utils/config.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('ollama');

export class OllamaProvider implements LLMProvider {
  name = 'ollama';
  private client: Ollama;
  private model: string;
  private embedModel: string;

  constructor() {
    const cfg = getConfig();
    this.client = new Ollama({ host: cfg.OLLAMA_URL });
    this.model = cfg.OLLAMA_MODEL;
    this.embedModel = cfg.OLLAMA_EMBED_MODEL;
  }

  async chat(
    messages: LLMMessage[],
    options?: {
      tools?: LLMToolDef[];
      temperature?: number;
      maxTokens?: number;
      jsonMode?: boolean;
    }
  ): Promise<LLMResponse> {
    const ollamaMessages = messages.map(m => ({
      role: m.role as 'system' | 'user' | 'assistant' | 'tool',
      content: m.content || '',
    }));

    const requestOpts: Record<string, any> = {
      model: this.model,
      messages: ollamaMessages,
      stream: false,
      options: {
        temperature: options?.temperature ?? 0.3,
        num_predict: options?.maxTokens ?? 2048,
      },
    };

    if (options?.jsonMode) {
      requestOpts.format = 'json';
    }

    if (options?.tools && options.tools.length > 0) {
      requestOpts.tools = options.tools.map(t => ({
        type: 'function',
        function: t.function,
      }));
    }

    // Cast needed because requestOpts is dynamic — stream:false guarantees ChatResponse at runtime
    const response = await this.client.chat(requestOpts as any) as unknown as ChatResponse;

    const toolCalls: LLMToolCall[] = [];
    if (response.message.tool_calls) {
      for (const tc of response.message.tool_calls) {
        toolCalls.push({
          id: `ollama_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          type: 'function',
          function: {
            name: tc.function.name,
            arguments: JSON.stringify(tc.function.arguments),
          },
        });
      }
    }

    return {
      content: response.message.content || null,
      toolCalls,
      model: this.model,
      inputTokens: response.prompt_eval_count || 0,
      outputTokens: response.eval_count || 0,
    };
  }

  async embed(text: string): Promise<number[]> {
    const response = await this.client.embed({
      model: this.embedModel,
      input: text,
    });
    return response.embeddings[0];
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.client.list();
      return true;
    } catch {
      log.warn('Ollama is not available');
      return false;
    }
  }
}
