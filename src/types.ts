/**
 * Shared types for the Soya system.
 */

export interface TokenSignal {
  contractAddress: string;
  source: string;          // e.g. 'telegram:@channel_name'
  sourceContext?: string;  // original message or context
  detectedAt: Date;
}

export interface TokenProfile {
  ca: string;
  name?: string;
  symbol?: string;
  source: string;
  sourceContext?: string;
  metadata: Record<string, any>;
}

export interface TokenAnalysis {
  contractAddress: string;
  score: number;           // 1-10
  confidence: number;      // 0-1
  reasoning: string;
  signals: AnalysisSignal[];
  recommendation: 'alert' | 'observe' | 'skip';
  suggestedObservationDays: number;
  rawData: Record<string, any>;
  modelUsed: string;
  costUsd: number;
}

export interface AnalysisSignal {
  type: 'positive' | 'negative' | 'neutral';
  category: string;  // e.g. 'liquidity', 'social', 'smart_money', 'contract'
  detail: string;
}

export interface ObservationSnapshot {
  tokenCa: string;
  priceUsd: number | null;
  volume24h: number | null;
  marketCap: number | null;
  liquidity: number | null;
  holderCount: number | null;
  observedAt: Date;
}

export type OutcomeLabel = 'gem' | 'neutral' | 'rug' | 'unknown';

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  tool_calls?: LLMToolCall[];
}

export interface LLMToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface LLMToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, any>;
  };
}

export interface LLMResponse {
  content: string | null;
  toolCalls: LLMToolCall[];
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
  execute: (args: Record<string, any>) => Promise<string>;
}
