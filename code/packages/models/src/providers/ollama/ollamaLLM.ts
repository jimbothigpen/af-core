import crypto from 'node:crypto';
import { Ollama, type Message as OllamaMessage, type Tool as OllamaTool } from 'ollama';
import { parse } from 'partial-json';
import { repairJson } from '@toolsycc/json-repair';
import z from 'zod';
import BaseLLM from '../../base/llm.js';
import type {
  FetchLike,
  GenerateObjectInput,
  GenerateOptions,
  GenerateTextInput,
  GenerateTextOutput,
  Message,
  StreamTextOutput,
  Tool,
} from '../../types.js';

export type OllamaGenerateOptions = GenerateOptions & {
  numCtx?: number;
};

export type OllamaLLMConfig = {
  baseURL: string;
  model: string;
  options?: OllamaGenerateOptions;
  numCtx?: number;
  fetchImpl?: FetchLike;
};

export function toOllamaTools(tools?: Tool[]): OllamaTool[] {
  if (!tools || tools.length === 0) {
    return [];
  }

  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters:
        tool.schema instanceof z.ZodType ||
        typeof (tool.schema as { safeParse?: unknown })?.safeParse === 'function'
          ? (z.toJSONSchema(tool.schema as z.ZodTypeAny) as any)
          : (tool.schema as any),
    },
  }));
}

const reasoningModels = [
  'gpt-oss',
  'deepseek-r1',
  'qwen3',
  'deepseek-v3.1',
  'magistral',
  'nemotron-3',
  'nemotron-cascade-2',
  'glm-4.7-flash',
];

type OllamaTokenUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
};

function normalizeOllamaUsage(
  promptEvalCount: unknown,
  evalCount: unknown,
): OllamaTokenUsage | undefined {
  const promptTokens =
    typeof promptEvalCount === 'number' && Number.isFinite(promptEvalCount)
      ? promptEvalCount
      : undefined;
  const completionTokens =
    typeof evalCount === 'number' && Number.isFinite(evalCount)
      ? evalCount
      : undefined;
  const totalTokens =
    promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined;

  if (promptTokens === undefined && completionTokens === undefined) {
    return undefined;
  }

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function normalizeOllamaFinishReason(doneReason: unknown): string | undefined {
  return typeof doneReason === 'string' && doneReason.length > 0
    ? doneReason
    : undefined;
}

class OllamaLLM extends BaseLLM<OllamaLLMConfig> {
  ollamaClient: Ollama;

  constructor(protected override config: OllamaLLMConfig) {
    super(config);

    this.ollamaClient = new Ollama({
      host: this.config.baseURL || 'http://localhost:11434',
      ...(this.config.fetchImpl && { fetch: this.config.fetchImpl }),
    });
  }

  convertToOllamaMessages(messages: Message[]): OllamaMessage[] {
    return messages.map((msg) => {
      if (msg.role === 'tool') {
        return {
          role: 'tool',
          tool_name: msg.name,
          content: msg.content,
        } as OllamaMessage;
      } else if (msg.role === 'assistant') {
        return {
          role: 'assistant',
          content: msg.content,
          tool_calls:
            msg.tool_calls?.map((tc, i) => ({
              function: {
                index: i,
                name: tc.name,
                arguments: tc.arguments,
              },
            })) || [],
        };
      }

      return msg;
    });
  }

  private buildChatOptions(inputOptions?: GenerateOptions) {
    const numCtx =
      (inputOptions as OllamaGenerateOptions | undefined)?.numCtx ??
      this.config.options?.numCtx ??
      this.config.numCtx ??
      32000;

    return {
      top_p: inputOptions?.topP ?? this.config.options?.topP,
      temperature:
        inputOptions?.temperature ?? this.config.options?.temperature ?? 0.7,
      num_predict: inputOptions?.maxTokens ?? this.config.options?.maxTokens,
      num_ctx: numCtx,
      frequency_penalty:
        inputOptions?.frequencyPenalty ??
        this.config.options?.frequencyPenalty,
      presence_penalty:
        inputOptions?.presencePenalty ?? this.config.options?.presencePenalty,
      stop: inputOptions?.stopSequences ?? this.config.options?.stopSequences,
    };
  }

  private resolveSignal(input: GenerateTextInput): AbortSignal | undefined {
    const baseSignal =
      input.signal ?? input.options?.signal ?? this.config.options?.signal;
    const timeoutMs =
      input.options?.timeoutMs ?? this.config.options?.timeoutMs;
    const signals: AbortSignal[] = [];
    if (baseSignal) signals.push(baseSignal);
    if (
      timeoutMs !== undefined &&
      Number.isFinite(timeoutMs) &&
      timeoutMs > 0
    ) {
      signals.push(AbortSignal.timeout(timeoutMs));
    }
    if (signals.length === 0) return undefined;
    if (signals.length === 1) return signals[0];
    return AbortSignal.any(signals);
  }

  private getClient(signal?: AbortSignal): Ollama {
    if (!signal) return this.ollamaClient;
    const baseFetch = this.config.fetchImpl ?? globalThis.fetch;
    const callFetch: FetchLike = (url, init) => {
      const combined = init?.signal
        ? AbortSignal.any([init.signal, signal])
        : signal;
      return baseFetch(url, { ...init, signal: combined });
    };
    return new Ollama({
      host: this.config.baseURL || 'http://localhost:11434',
      fetch: callFetch,
    });
  }

  private resolveModelAndFormat(input: GenerateTextInput): {
    model: string;
    format?: string | Record<string, unknown>;
  } {
    const toolChoice =
      input.options?.toolChoice ?? this.config.options?.toolChoice;
    if (toolChoice !== undefined && toolChoice !== 'auto') {
      throw new Error(
        `OllamaLLM does not support toolChoice: ${JSON.stringify(toolChoice)}`,
      );
    }

    const responseFormat =
      input.options?.responseFormat ?? this.config.options?.responseFormat;
    let format: string | Record<string, unknown> | undefined;
    if (responseFormat) {
      if (responseFormat.type === 'json_object') {
        format = 'json';
      } else if (responseFormat.type === 'json_schema') {
        format = responseFormat.schema;
      }
    }

    return {
      model: input.options?.model ?? this.config.model,
      ...(format !== undefined ? { format } : {}),
    };
  }

  async generateText(input: GenerateTextInput): Promise<GenerateTextOutput> {
    const signal = this.resolveSignal(input);
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const { model, format } = this.resolveModelAndFormat(input);
    const ollamaTools = toOllamaTools(input.tools);

    const res = await this.getClient(signal).chat({
      model,
      messages: this.convertToOllamaMessages(input.messages),
      tools: ollamaTools.length > 0 ? ollamaTools : undefined,
      ...(format !== undefined ? { format } : {}),
      ...(reasoningModels.find((m) => model.includes(m))
        ? { think: false }
        : {}),
      options: this.buildChatOptions(input.options),
    });

    const usage = normalizeOllamaUsage(res.prompt_eval_count, res.eval_count);
    const finishReason = normalizeOllamaFinishReason(res.done_reason);

    return {
      content: res.message.content,
      toolCalls:
        res.message.tool_calls?.map((tc) => ({
          id: crypto.randomUUID(),
          name: tc.function.name,
          arguments: tc.function.arguments,
        })) || [],
      additionalInfo: {
        reasoning: res.message.thinking,
        ...(finishReason !== undefined ? { finishReason } : {}),
        ...(usage !== undefined ? { usage } : {}),
      },
    };
  }

  async *streamText(
    input: GenerateTextInput,
  ): AsyncGenerator<StreamTextOutput> {
    const signal = this.resolveSignal(input);
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const { model, format } = this.resolveModelAndFormat(input);
    const ollamaTools = toOllamaTools(input.tools);

    const stream = await this.getClient(signal).chat({
      model,
      messages: this.convertToOllamaMessages(input.messages),
      stream: true,
      ...(format !== undefined ? { format } : {}),
      ...(reasoningModels.find((m) => model.includes(m))
        ? { think: false }
        : {}),
      tools: ollamaTools.length > 0 ? ollamaTools : undefined,
      options: this.buildChatOptions(input.options),
    });

    const onAbort = (): void => {
      stream.abort();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let nextToolCallIndex = 0;

    try {
      for await (const chunk of stream) {
        if (signal?.aborted) {
          throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const usage = normalizeOllamaUsage(
          chunk.prompt_eval_count,
          chunk.eval_count,
        );
        const finishReason = normalizeOllamaFinishReason(chunk.done_reason);
        yield {
          contentChunk: chunk.message.content,
          toolCallChunk:
            chunk.message.tool_calls?.map((tc) => ({
              id: crypto.randomUUID(),
              name: tc.function.name,
              arguments: tc.function.arguments,
              index: nextToolCallIndex++,
              argumentsDelta: JSON.stringify(tc.function.arguments ?? {}),
            })) || [],
          done: chunk.done,
          additionalInfo: {
            reasoning: chunk.message.thinking,
            ...(finishReason !== undefined ? { finishReason } : {}),
            ...(usage !== undefined ? { usage } : {}),
          },
        };
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async generateObject<T>(input: GenerateObjectInput): Promise<T> {
    const response = await this.ollamaClient.chat({
      model: this.config.model,
      messages: this.convertToOllamaMessages(input.messages),
      format: z.toJSONSchema(input.schema),
      ...(reasoningModels.find((m) => this.config.model.includes(m))
        ? { think: false }
        : {}),
      options: {
        top_p: input.options?.topP ?? this.config.options?.topP,
        temperature:
          input.options?.temperature ?? this.config.options?.temperature ?? 0.7,
        num_predict: input.options?.maxTokens ?? this.config.options?.maxTokens,
        frequency_penalty:
          input.options?.frequencyPenalty ??
          this.config.options?.frequencyPenalty,
        presence_penalty:
          input.options?.presencePenalty ??
          this.config.options?.presencePenalty,
        stop:
          input.options?.stopSequences ?? this.config.options?.stopSequences,
      },
    });

    try {
      return input.schema.parse(
        JSON.parse(
          repairJson(response.message.content, {
            extractJson: true,
          }) as string,
        ),
      ) as T;
    } catch (err) {
      throw new Error(`Error parsing response from Ollama: ${err}`);
    }
  }

  async *streamObject<T>(input: GenerateObjectInput): AsyncGenerator<T> {
    let recievedObj = '';

    const stream = await this.ollamaClient.chat({
      model: this.config.model,
      messages: this.convertToOllamaMessages(input.messages),
      format: z.toJSONSchema(input.schema),
      stream: true,
      ...(reasoningModels.find((m) => this.config.model.includes(m))
        ? { think: false }
        : {}),
      options: {
        top_p: input.options?.topP ?? this.config.options?.topP,
        temperature:
          input.options?.temperature ?? this.config.options?.temperature ?? 0.7,
        num_predict: input.options?.maxTokens ?? this.config.options?.maxTokens,
        frequency_penalty:
          input.options?.frequencyPenalty ??
          this.config.options?.frequencyPenalty,
        presence_penalty:
          input.options?.presencePenalty ??
          this.config.options?.presencePenalty,
        stop:
          input.options?.stopSequences ?? this.config.options?.stopSequences,
      },
    });

    for await (const chunk of stream) {
      recievedObj += chunk.message.content;

      try {
        yield parse(recievedObj) as T;
      } catch (err) {
        console.log('Error parsing partial object from Ollama:', err);
        yield {} as T;
      }
    }
  }
}

export default OllamaLLM;
