import OpenAI from 'openai';
import type { LLMProvider } from './provider.js';
import type { LLMMessage, LLMResponse, LLMToolDef, LLMToolCall } from '../../types.js';
import { getConfig } from '../../utils/config.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('openai');

export class OpenAIProvider implements LLMProvider {
  name = 'openai';
  private client: OpenAI;
  private model: string;

  constructor() {
    const cfg = getConfig();
    this.client = new OpenAI({ apiKey: cfg.OPENAI_API_KEY });
    this.model = cfg.OPENAI_MODEL;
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
    const openaiMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] =
      messages.map(m => {
        if (m.role === 'tool') {
          return {
            role: 'tool' as const,
            content: m.content || '',
            tool_call_id: m.tool_call_id || '',
          };
        }
        if (m.role === 'assistant' && m.tool_calls) {
          return {
            role: 'assistant' as const,
            content: m.content,
            tool_calls: m.tool_calls.map(tc => ({
              id: tc.id,
              type: 'function' as const,
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments,
              },
            })),
          };
        }
        return {
          role: m.role as 'system' | 'user' | 'assistant',
          content: m.content || '',
        };
      });

    const requestOpts: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
      model: this.model,
      messages: openaiMessages,
      temperature: options?.temperature ?? 0.3,
      max_tokens: options?.maxTokens ?? 2048,
    };

    if (options?.jsonMode) {
      requestOpts.response_format = { type: 'json_object' };
    }

    if (options?.tools && options.tools.length > 0) {
      requestOpts.tools = options.tools.map(t => ({
        type: 'function' as const,
        function: t.function,
      }));
    }

    const response = await this.client.chat.completions.create(requestOpts);
    const choice = response.choices[0];

    const toolCalls: LLMToolCall[] = [];
    if (choice.message.tool_calls) {
      for (const tc of choice.message.tool_calls) {
        toolCalls.push({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.function.name,
            arguments: tc.function.arguments,
          },
        });
      }
    }

    return {
      content: choice.message.content,
      toolCalls,
      model: this.model,
      inputTokens: response.usage?.prompt_tokens || 0,
      outputTokens: response.usage?.completion_tokens || 0,
    };
  }

  async embed(text: string): Promise<number[]> {
    const response = await this.client.embeddings.create({
      model: 'text-embedding-3-small',
      input: text,
    });
    return response.data[0].embedding;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const cfg = getConfig();
      return !!cfg.OPENAI_API_KEY;
    } catch {
      return false;
    }
  }
}
