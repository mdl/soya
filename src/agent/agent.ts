import type {
  AgentTool,
  LLMMessage,
  LLMToolDef,
  LLMToolCall,
  TokenAnalysis,
  TokenSignal,
} from '../types.js';
import type { LLMProvider } from './llm/provider.js';
import { getAnalysisSystemPrompt } from './prompts/system.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('agent');

const MAX_ITERATIONS = 15; // Safety limit on tool-call loops

export class AnalysisAgent {
  private tools: Map<string, AgentTool>;
  private localLlm: LLMProvider;
  private cloudLlm: LLMProvider | null;

  constructor(
    localLlm: LLMProvider,
    cloudLlm: LLMProvider | null,
    tools: AgentTool[]
  ) {
    this.localLlm = localLlm;
    this.cloudLlm = cloudLlm;
    this.tools = new Map(tools.map(t => [t.name, t]));
  }

  /**
   * Analyse a token signal using the ReAct-style agent loop.
   * The agent decides which tools to call and in what order.
   */
  async analyse(
    signal: TokenSignal,
    performanceStats?: string
  ): Promise<TokenAnalysis> {
    const startTime = Date.now();
    log.info(`Starting analysis for ${signal.contractAddress}`, {
      source: signal.source,
    });

    const toolDefs = this.getToolDefinitions();
    const systemPrompt = getAnalysisSystemPrompt(performanceStats);

    const messages: LLMMessage[] = [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: `Analyse this new Solana token:

Contract Address: ${signal.contractAddress}
Source: ${signal.source}
${signal.sourceContext ? `Context from source: "${signal.sourceContext}"` : ''}
Detected at: ${signal.detectedAt.toISOString()}

Use the available tools to gather data and provide your analysis. Start by fetching token metadata and DEX data.`,
      },
    ];

    let iterations = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let modelUsed = this.localLlm.name;

    // ReAct loop — the agent calls tools, observes results, thinks, repeats
    while (iterations < MAX_ITERATIONS) {
      iterations++;

      // Choose provider: use local for tool routing, cloud for final analysis
      const provider = this.selectProvider(iterations, messages);
      if (provider.name !== modelUsed) modelUsed += ` + ${provider.name}`;

      log.info(`Agent iteration ${iterations}, using ${provider.name}`);

      const response = await provider.chat(messages, {
        tools: toolDefs,
        temperature: 0.3,
        maxTokens: 4096,
      });

      totalInputTokens += response.inputTokens;
      totalOutputTokens += response.outputTokens;

      // If no tool calls, we got a final response
      if (response.toolCalls.length === 0) {
        log.info(`Agent completed in ${iterations} iterations`);
        return this.parseAnalysisResponse(
          response.content || '',
          signal.contractAddress,
          modelUsed,
          totalInputTokens,
          totalOutputTokens,
          startTime
        );
      }

      // Add assistant message with tool calls
      messages.push({
        role: 'assistant',
        content: response.content ?? '',
        tool_calls: response.toolCalls,
      });

      // Execute tool calls and add results
      for (const toolCall of response.toolCalls) {
        const result = await this.executeTool(toolCall);
        messages.push({
          role: 'tool',
          content: result,
          tool_call_id: toolCall.id,
        });
      }
    }

    // Safety: if we hit max iterations, ask for final answer without tools
    log.warn(`Agent hit max iterations (${MAX_ITERATIONS}), forcing conclusion`);
    messages.push({
      role: 'user',
      content:
        'You have reached the maximum number of tool calls. Please provide your final analysis now based on the data gathered so far. Output the JSON analysis object.',
    });

    const provider = this.cloudLlm || this.localLlm;
    const finalResponse = await provider.chat(messages, {
      temperature: 0.3,
      maxTokens: 2048,
      jsonMode: true,
    });

    return this.parseAnalysisResponse(
      finalResponse.content || '',
      signal.contractAddress,
      modelUsed,
      totalInputTokens + finalResponse.inputTokens,
      totalOutputTokens + finalResponse.outputTokens,
      startTime
    );
  }

  /**
   * Select which LLM provider to use for this iteration.
   * Strategy: local for initial tool routing, cloud for complex reasoning.
   */
  private selectProvider(iteration: number, messages: LLMMessage[]): LLMProvider {
    // Use cloud for later iterations when deep reasoning is needed
    // or when we have a lot of gathered data to synthesize
    if (this.cloudLlm && iteration >= 4) {
      const totalContent = messages
        .filter(m => m.role === 'tool')
        .reduce((sum, m) => sum + (m.content?.length || 0), 0);

      // If we've gathered substantial data, use cloud for synthesis
      if (totalContent > 3000) {
        return this.cloudLlm;
      }
    }

    return this.localLlm;
  }

  private getToolDefinitions(): LLMToolDef[] {
    return Array.from(this.tools.values()).map(tool => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  }

  private async executeTool(toolCall: LLMToolCall): Promise<string> {
    const tool = this.tools.get(toolCall.function.name);
    if (!tool) {
      log.warn(`Unknown tool called: ${toolCall.function.name}`);
      return JSON.stringify({ error: `Unknown tool: ${toolCall.function.name}` });
    }

    try {
      const args = JSON.parse(toolCall.function.arguments);
      log.info(`Executing tool: ${toolCall.function.name}`, { args });
      const result = await tool.execute(args);
      log.info(`Tool ${toolCall.function.name} completed`, {
        resultLength: result.length,
      });
      return result;
    } catch (err: any) {
      log.error(`Tool ${toolCall.function.name} failed`, { error: err.message });
      return JSON.stringify({ error: err.message });
    }
  }

  private parseAnalysisResponse(
    content: string,
    contractAddress: string,
    modelUsed: string,
    inputTokens: number,
    outputTokens: number,
    startTime: number
  ): TokenAnalysis {
    // Try to extract JSON from the response
    let parsed: any;
    try {
      // Look for JSON block in response
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        parsed = JSON.parse(jsonMatch[0]);
      } else {
        throw new Error('No JSON found in response');
      }
    } catch (err) {
      log.warn('Failed to parse agent response as JSON, creating default', {
        error: err,
        contentPreview: content.substring(0, 200),
      });
      parsed = {
        score: 5,
        confidence: 0.3,
        reasoning: content || 'Analysis could not be parsed',
        recommendation: 'observe',
        suggestedObservationDays: 7,
        signals: [],
      };
    }

    // Estimate cost (rough: GPT-4o-mini pricing)
    const costUsd =
      modelUsed.includes('openai')
        ? (inputTokens * 0.00000015 + outputTokens * 0.0000006)
        : 0;

    const durationMs = Date.now() - startTime;
    log.info(
      `Analysis complete for ${contractAddress}: score=${parsed.score}, recommendation=${parsed.recommendation}, took ${durationMs}ms`
    );

    return {
      contractAddress,
      score: parsed.score ?? 5,
      confidence: parsed.confidence ?? 0.5,
      reasoning: parsed.reasoning ?? '',
      signals: parsed.signals ?? [],
      recommendation: parsed.recommendation ?? 'observe',
      suggestedObservationDays: parsed.suggestedObservationDays ?? 7,
      rawData: parsed,
      modelUsed,
      costUsd,
    };
  }
}
