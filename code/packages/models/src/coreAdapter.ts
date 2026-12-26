import type {
  ChatCompletionResult,
  ChatMessage as CoreChatMessage,
  ChatModel,
  ChatRequest,
  ChatStreamChunk,
  ChatToolCall,
  ChatToolDefinition,
  EmbeddingModel,
  EmbeddingRequest,
  EmbeddingResult,
  TokenUsage,
} from '@agent-fabric/core/ai';
import type BaseEmbedding from './base/embedding.js';
import type BaseLLM from './base/llm.js';
import type BaseModelProvider from './base/provider.js';
import type { ActiveModelProvider } from './registry.js';
import type {
  GenerateOptions,
  GenerateTextInput,
  GenerateTextOutput,
  Message,
  Tool,
} from './types.js';

/** Optional per-adapter defaults for timeout and cancellation. */
export interface CoreAdapterOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function unwrapProvider(
  provider: BaseModelProvider<any> | ActiveModelProvider,
): BaseModelProvider<any> {
  if (
    'loadChatModel' in provider &&
    typeof provider.loadChatModel === 'function'
  ) {
    return provider;
  }
  return (provider as ActiveModelProvider).provider;
}

function toAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function composeSignal(
  options?: CoreAdapterOptions,
  requestSignal?: AbortSignal,
  requestTimeoutMs?: number,
): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (options?.signal) signals.push(options.signal);
  if (requestSignal) signals.push(requestSignal);
  const timeoutMs = requestTimeoutMs ?? options?.timeoutMs;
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

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(toAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(toAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function parseToolArgsForProvider(raw: string): Record<string, any> {
  const trimmed = raw.trim();
  if (trimmed === '') return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, any>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}

function toModelsMessages(messages: CoreChatMessage[]): Message[] {
  return messages.map((msg): Message => {
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        id: msg.toolCallId,
        name: msg.name ?? '',
        content: msg.content,
      };
    }
    if (msg.role === 'assistant') {
      return {
        role: 'assistant',
        content: msg.content ?? '',
        ...(msg.toolCalls && msg.toolCalls.length > 0
          ? {
              tool_calls: msg.toolCalls.map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments: parseToolArgsForProvider(tc.arguments),
              })),
            }
          : {}),
      };
    }
    return {
      role: msg.role,
      content: msg.content,
    };
  });
}

function toModelsTools(
  tools: ChatToolDefinition[] | undefined,
): Tool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    schema: tool.parameters,
  }));
}

function toGenerateTextInput(
  request: ChatRequest,
  adapterOptions?: CoreAdapterOptions,
  signal?: AbortSignal,
): GenerateTextInput {
  const tools = toModelsTools(request.tools);
  const timeoutMs = request.timeoutMs ?? adapterOptions?.timeoutMs;
  const options: GenerateOptions = {
    ...(request.model !== undefined ? { model: request.model } : {}),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(request.toolChoice !== undefined
      ? { toolChoice: request.toolChoice }
      : {}),
    ...(request.responseFormat !== undefined
      ? { responseFormat: request.responseFormat }
      : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  const hasOptions = Object.keys(options).length > 0;

  return {
    messages: toModelsMessages(request.messages),
    ...(tools ? { tools } : {}),
    ...(hasOptions ? { options } : {}),
    ...(signal ? { signal } : {}),
  };
}

function pickFiniteNumber(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

function extractUsage(
  additionalInfo: Record<string, any> | undefined,
): TokenUsage | undefined {
  const raw = additionalInfo?.usage;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const promptTokens = pickFiniteNumber(rec, [
    'promptTokens',
    'prompt_tokens',
    'input_tokens',
  ]);
  const completionTokens = pickFiniteNumber(rec, [
    'completionTokens',
    'completion_tokens',
    'output_tokens',
  ]);
  const totalTokens = pickFiniteNumber(rec, ['totalTokens', 'total_tokens']);

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function serializeToolArguments(args: unknown): string {
  if (typeof args === 'string') return args;
  return JSON.stringify(args ?? {});
}

function toChatCompletionResult(
  modelId: string,
  output: GenerateTextOutput,
): ChatCompletionResult {
  const toolCalls: ChatToolCall[] = (output.toolCalls ?? []).map((tc) => ({
    id: tc.id,
    name: tc.name,
    arguments: serializeToolArguments(tc.arguments),
  }));

  const usage = extractUsage(output.additionalInfo);
  const finishReason =
    typeof output.additionalInfo?.finishReason === 'string'
      ? output.additionalInfo.finishReason
      : null;
  const reportedModel =
    typeof output.additionalInfo?.model === 'string'
      ? output.additionalInfo.model
      : modelId;

  return {
    model: reportedModel,
    content:
      output.content === '' && toolCalls.length > 0
        ? null
        : (output.content ?? null),
    toolCalls,
    finishReason,
    ...(usage !== undefined ? { usage } : {}),
    raw: output,
  };
}

/**
 * Adapts a `@agent-fabric/models` provider + model ID to `@agent-fabric/core/ai`'s
 * {@link ChatModel} contract.
 */
export function toChatModel(
  provider: BaseModelProvider<any> | ActiveModelProvider,
  modelId: string,
  options?: CoreAdapterOptions,
): ChatModel {
  const resolvedProvider = unwrapProvider(provider);
  let cachedLlm: BaseLLM<any> | undefined;

  const getLlm = async (signal?: AbortSignal): Promise<BaseLLM<any>> => {
    if (cachedLlm) return cachedLlm;
    const loaded = await raceAbort(
      resolvedProvider.loadChatModel(modelId),
      signal,
    );
    cachedLlm = loaded;
    return loaded;
  };

  return {
    model: modelId,

    async complete(request: ChatRequest): Promise<ChatCompletionResult> {
      const signal = composeSignal(options, request.signal, request.timeoutMs);
      if (signal?.aborted) {
        throw toAbortError(signal);
      }
      const llm = await getLlm(signal);
      const output = await raceAbort(
        llm.generateText(toGenerateTextInput(request, options, signal)),
        signal,
      );
      return toChatCompletionResult(request.model ?? modelId, output);
    },

    async *stream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
      const signal = composeSignal(options, request.signal, request.timeoutMs);
      if (signal?.aborted) {
        throw toAbortError(signal);
      }
      const llm = await getLlm(signal);
      const iterator = llm
        .streamText(toGenerateTextInput(request, options, signal))
        [Symbol.asyncIterator]();

      const seenCalls = new Map<
        string,
        {
          index: number;
          emittedId: boolean;
          emittedName: boolean;
        }
      >();
      const bufferedCalls = new Map<
        string,
        {
          index: number;
          id?: string;
          name?: string;
          arguments: unknown;
        }
      >();
      let nextIndex = 0;

      const flushBufferedCalls = (): ChatStreamChunk | undefined => {
        if (bufferedCalls.size === 0) return undefined;
        const deltas: NonNullable<ChatStreamChunk['toolCallDeltas']> = [];
        for (const entry of bufferedCalls.values()) {
          deltas.push({
            index: entry.index,
            ...(entry.id !== undefined ? { id: entry.id } : {}),
            ...(entry.name !== undefined ? { name: entry.name } : {}),
            argumentsDelta: serializeToolArguments(entry.arguments),
          });
        }
        bufferedCalls.clear();
        return deltas.length > 0 ? { toolCallDeltas: deltas } : undefined;
      };

      try {
        for (;;) {
          if (signal?.aborted) {
            throw toAbortError(signal);
          }
          const step = await raceAbort(iterator.next(), signal);
          if (step.done) break;

          const chunk = step.value;
          const mappedDeltas: NonNullable<ChatStreamChunk['toolCallDeltas']> =
            [];
          if (chunk.toolCallChunk && chunk.toolCallChunk.length > 0) {
            for (let pos = 0; pos < chunk.toolCallChunk.length; pos += 1) {
              const tc = chunk.toolCallChunk[pos]!;
              const hasStreamingDelta =
                tc.index !== undefined || tc.argumentsDelta !== undefined;

              if (hasStreamingDelta) {
                const key =
                  tc.index !== undefined
                    ? `idx:${tc.index}`
                    : tc.id
                      ? `id:${tc.id}`
                      : tc.name
                        ? `name:${tc.name}:${pos}`
                        : `pos:${pos}`;
                let state = seenCalls.get(key);
                if (!state) {
                  const assignedIndex =
                    tc.index !== undefined ? tc.index : nextIndex++;
                  nextIndex = Math.max(nextIndex, assignedIndex + 1);
                  state = {
                    index: assignedIndex,
                    emittedId: false,
                    emittedName: false,
                  };
                  seenCalls.set(key, state);
                }

                const id = !state.emittedId && tc.id ? tc.id : undefined;
                if (id !== undefined) state.emittedId = true;
                const name =
                  !state.emittedName && tc.name ? tc.name : undefined;
                if (name !== undefined) state.emittedName = true;

                const argumentsDelta =
                  tc.argumentsDelta !== undefined &&
                  tc.argumentsDelta.length > 0
                    ? tc.argumentsDelta
                    : undefined;

                if (
                  id !== undefined ||
                  name !== undefined ||
                  argumentsDelta !== undefined
                ) {
                  mappedDeltas.push({
                    index: state.index,
                    ...(id !== undefined ? { id } : {}),
                    ...(name !== undefined ? { name } : {}),
                    ...(argumentsDelta !== undefined ? { argumentsDelta } : {}),
                  });
                }
              } else {
                const key = tc.id
                  ? `id:${tc.id}`
                  : tc.name
                    ? `name:${tc.name}:${pos}`
                    : `pos:${pos}`;
                let entry = bufferedCalls.get(key);
                if (!entry) {
                  entry = {
                    index: nextIndex++,
                    ...(tc.id ? { id: tc.id } : {}),
                    ...(tc.name ? { name: tc.name } : {}),
                    arguments: tc.arguments ?? {},
                  };
                  bufferedCalls.set(key, entry);
                } else {
                  if (tc.id && !entry.id) entry.id = tc.id;
                  if (tc.name && !entry.name) entry.name = tc.name;
                  if (tc.arguments !== undefined) {
                    entry.arguments = tc.arguments;
                  }
                }
              }
            }
          }
          const toolCallDeltas =
            mappedDeltas.length > 0 ? mappedDeltas : undefined;

          const finishReason =
            typeof chunk.additionalInfo?.finishReason === 'string'
              ? chunk.additionalInfo.finishReason
              : undefined;
          const usage = extractUsage(chunk.additionalInfo);

          if (finishReason !== undefined) {
            const flushed = flushBufferedCalls();
            if (flushed) {
              yield flushed;
            }
          }

          const out: ChatStreamChunk = {
            ...(chunk.contentChunk ? { contentDelta: chunk.contentChunk } : {}),
            ...(toolCallDeltas ? { toolCallDeltas } : {}),
            ...(finishReason !== undefined ? { finishReason } : {}),
            ...(usage !== undefined ? { usage } : {}),
          };

          if (
            out.contentDelta !== undefined ||
            out.toolCallDeltas !== undefined ||
            out.finishReason !== undefined ||
            out.usage !== undefined
          ) {
            yield out;
          }
        }

        const flushed = flushBufferedCalls();
        if (flushed) {
          yield flushed;
        }
      } finally {
        void iterator.return?.(undefined).catch(() => {});
      }
    },
  };
}

/**
 * Adapts a `@agent-fabric/models` provider + model ID to `@agent-fabric/core/ai`'s
 * {@link EmbeddingModel} contract.
 */
export function toEmbedder(
  provider: BaseModelProvider<any> | ActiveModelProvider,
  modelId: string,
  options?: CoreAdapterOptions,
): EmbeddingModel {
  const resolvedProvider = unwrapProvider(provider);
  let cachedEmbedding: BaseEmbedding<any> | undefined;

  const getEmbedding = async (
    signal?: AbortSignal,
  ): Promise<BaseEmbedding<any>> => {
    if (cachedEmbedding) return cachedEmbedding;
    const loaded = await raceAbort(
      resolvedProvider.loadEmbeddingModel(modelId),
      signal,
    );
    cachedEmbedding = loaded;
    return loaded;
  };

  return {
    model: modelId,

    async embed(request: EmbeddingRequest): Promise<EmbeddingResult> {
      const signal = composeSignal(options, request.signal);
      if (signal?.aborted) {
        throw toAbortError(signal);
      }
      const embeddingModel = await getEmbedding(signal);
      const embeddings = await raceAbort(
        embeddingModel.embedText(request.input),
        signal,
      );
      return {
        model: modelId,
        embeddings,
      };
    },
  };
}
