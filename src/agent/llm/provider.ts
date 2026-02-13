import type { LLMMessage, LLMResponse, LLMToolDef } from '../../types.js';

/**
 * Abstract LLM provider interface.
 * Supports both local (Ollama) and cloud (OpenAI) providers.
 */
export interface LLMProvider {
  name: string;

  /**
   * Send a chat completion request.
   */
  chat(
    messages: LLMMessage[],
    options?: {
      tools?: LLMToolDef[];
      temperature?: number;
      maxTokens?: number;
      jsonMode?: boolean;
    }
  ): Promise<LLMResponse>;

  /**
   * Generate embeddings for text.
   */
  embed(text: string): Promise<number[]>;

  /**
   * Check if the provider is available.
   */
  isAvailable(): Promise<boolean>;
}
