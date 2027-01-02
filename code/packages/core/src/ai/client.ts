/**
 * Provider-agnostic OpenAI-compatible client for `@agent-fabric/core/ai`.
 *
 * The suite never hard-codes a single gateway: any OpenAI-compatible endpoint
 * (a local vLLM/LiteLLM gateway, a hosted provider, …) is configured through
 * `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_CUSTOM_HEADERS`. API keys may
 * be stored encrypted (`enc:v1:…`) and are transparently decrypted with the
 * `@agent-fabric/core/config` AES-256-GCM helpers.
 *
 * The rest of `@agent-fabric/core/ai` and `@agent-fabric/core/agent` depend only on the small
 * {@link ChatModel} / {@link EmbeddingModel} interfaces declared here, so tests
 * (and callers) can substitute in-memory fakes with zero network access.
 */

import OpenAI from 'openai';
import { Stream } from 'openai/core/streaming';
import { decryptSecret, isEncryptedSecret } from '../config/crypto.js';
import { getOpenAiTimeoutMs } from '../config/coreEnv.js';
import { getEnvOrFile } from '../config/env.js';

/** Default request timeout for non-streaming completions. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export type TokenUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
};

/** A tool call requested by the model. */
export interface ChatToolCall {
  id: string;
  name: string;
  /** Raw JSON-encoded arguments string as produced by the model. */
  arguments: string;
}

/** A tool the model may call, described by a JSON Schema `parameters` object. */
export interface ChatToolDefinition {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

/** Provider-agnostic chat message. */
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: ChatToolCall[] }
  | { role: 'tool'; content: string; toolCallId: string; name?: string };

/** A normalized chat completion request. */
export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  toolChoice?: 'auto' | 'none' | 'required' | { name: string } | { type: 'function'; function: { name: string } };
  responseFormat?:
    | { type: 'text' | 'json_object' }
    | { type: 'json_schema'; name: string; schema: Record<string, unknown>; strict?: boolean };
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** A normalized chat completion result. */
export interface ChatCompletionResult {
  /** Model that produced the completion (as reported by the provider). */
  model: string;
  content: string | null;
  toolCalls: ChatToolCall[];
  finishReason: string | null;
  usage?: TokenUsage;
  servedBy?: { target: string; model?: string };
  raw?: unknown;
}

/** A single streamed delta. */
export interface ChatStreamChunk {
  contentDelta?: string;
  toolCallDeltas?: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }>;
  finishReason?: string;
  usage?: TokenUsage;
  servedBy?: { target: string; model?: string };
}

/**
 * Minimal provider contract used across `@agent-fabric/core/ai` and `@agent-fabric/core/agent`.
 *
 * Implementations are synchronous-looking (async) and may optionally stream.
 */
export interface ChatModel {
  readonly model: string;
  complete(request: ChatRequest): Promise<ChatCompletionResult>;
  stream?(request: ChatRequest): AsyncIterable<ChatStreamChunk>;
}

/** A normalized embeddings request. */
export interface EmbeddingRequest {
  input: string[];
  signal?: AbortSignal;
}

/** A normalized embeddings result. */
export interface EmbeddingResult {
  model: string;
  embeddings: number[][];
  usage?: { promptTokens: number; totalTokens: number };
}

/** Minimal embeddings provider contract. */
export interface EmbeddingModel {
  readonly model: string;
  embed(request: EmbeddingRequest): Promise<EmbeddingResult>;
}

/** A provider discovered via `/models`. */
export interface ModelInfo {
  id: string;
  created?: number;
  ownedBy?: string;
}

export interface ProviderConfig {
  /** Human-readable provider label used in logs/audit. */
  name?: string;
  /** Base URL of the OpenAI-compatible API (without a trailing slash). */
  baseUrl?: string;
  /** API key (plaintext or `enc:v1:` encrypted). */
  apiKey?: string;
  /** Extra headers sent with every request (e.g. routing hints). */
  headers?: Record<string, string>;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Organisation / project identifiers understood by some providers. */
  organization?: string;
  project?: string;
  /** Default chat model id for this provider, if configured. */
  defaultModel?: string;
  /** Default embedding model id for this provider, if configured. */
  defaultEmbeddingModel?: string;
}

/** Parses `OPENAI_CUSTOM_HEADERS` (a JSON object of string values). */
export function parseCustomHeaders(raw: string | undefined): Record<string, string> {
  if (raw === undefined || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('OPENAI_CUSTOM_HEADERS must be a JSON object of string values');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('OPENAI_CUSTOM_HEADERS must be a JSON object of string values');
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      throw new Error(`OPENAI_CUSTOM_HEADERS value for ${JSON.stringify(key)} must be a string`);
    }
    headers[key] = value;
  }
  return headers;
}

/** Decrypts an `enc:v1:` provider key, leaving plaintext keys untouched. */
export function resolveProviderKey(apiKey: string | undefined): string | undefined {
  if (apiKey === undefined || apiKey === '') return undefined;
  return isEncryptedSecret(apiKey) ? decryptSecret(apiKey) : apiKey;
}

/** Resolves provider configuration from the normalized env contract. */
export function resolveProviderConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  const baseUrl = overrides.baseUrl ?? getEnvOrFile('OPENAI_BASE_URL', env);
  const rawKey = overrides.apiKey ?? getEnvOrFile('OPENAI_API_KEY', env);
  const headerSource =
    overrides.headers !== undefined ? overrides.headers : parseCustomHeaders(getEnvOrFile('OPENAI_CUSTOM_HEADERS', env));
  const timeoutMs = overrides.timeoutMs ?? getOpenAiTimeoutMs(env, DEFAULT_REQUEST_TIMEOUT_MS);

  return {
    ...(overrides.name !== undefined ? { name: overrides.name } : {}),
    ...(baseUrl !== undefined && baseUrl !== '' ? { baseUrl: baseUrl.replace(/\/+$/, '') } : {}),
    ...(resolveProviderKey(rawKey) !== undefined ? { apiKey: resolveProviderKey(rawKey) } : {}),
    headers: { ...headerSource },
    timeoutMs,
    ...(overrides.organization !== undefined ? { organization: overrides.organization } : {}),
    ...(overrides.project !== undefined ? { project: overrides.project } : {}),
    ...(overrides.defaultModel !== undefined ? { defaultModel: overrides.defaultModel } : {}),
    ...(overrides.defaultEmbeddingModel !== undefined ? { defaultEmbeddingModel: overrides.defaultEmbeddingModel } : {}),
  };
}

export interface CreateOpenAiClientOptions extends Partial<ProviderConfig> {
  /** Override the environment used for discovery. */
  env?: NodeJS.ProcessEnv;
  /** Custom `fetch` (used by tests to avoid real network calls). */
  fetch?: typeof fetch;
  /** Maximum retries performed by the SDK itself. Defaults to `0` (we retry). */
  maxRetries?: number;
}

/**
 * Builds an `OpenAI` SDK client from env/overrides.
 *
 * The SDK's own retry loop is disabled by default so `FallbackLLM` owns
 * `Retry-After` backoff and cooldown accounting.
 */
export function createOpenAiClient(options: CreateOpenAiClientOptions = {}): OpenAI {
  const { env = process.env, fetch: fetchImpl, maxRetries = 0, ...overrides } = options;
  const config = resolveProviderConfig(env, overrides);
  return new OpenAI({
    apiKey: config.apiKey ?? 'not-required',
    ...(config.baseUrl !== undefined ? { baseURL: config.baseUrl } : {}),
    ...(config.organization !== undefined ? { organization: config.organization } : {}),
    ...(config.project !== undefined ? { project: config.project } : {}),
    defaultHeaders: config.headers ?? {},
    timeout: config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    maxRetries,
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
  });
}

/** Discovers available models from the provider's `/models` endpoint. */
export async function discoverModels(client: OpenAI): Promise<ModelInfo[]> {
  const page = await client.models.list();
  return page.data.map((model) => ({
    id: model.id,
    ...(typeof model.created === 'number' ? { created: model.created } : {}),
    ...(typeof model.owned_by === 'string' ? { ownedBy: model.owned_by } : {}),
  }));
}

function toSdkMessages(messages: ChatMessage[]): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        content: message.content,
        tool_call_id: message.toolCallId,
        ...(message.name !== undefined ? { name: message.name } : {}),
      } satisfies OpenAI.Chat.Completions.ChatCompletionToolMessageParam;
    }
    if (message.role === 'assistant') {
      return {
        role: 'assistant',
        content: message.content,
        ...(message.toolCalls && message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function' as const,
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
      } satisfies OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam;
    }
    return { role: message.role, content: message.content } satisfies
      | OpenAI.Chat.Completions.ChatCompletionSystemMessageParam
      | OpenAI.Chat.Completions.ChatCompletionUserMessageParam;
  });
}

function toSdkTools(tools: ChatToolDefinition[] | undefined): OpenAI.Chat.Completions.ChatCompletionTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      parameters: tool.parameters,
    },
  }));
}

function toSdkToolChoice(
  choice: ChatRequest['toolChoice'],
): OpenAI.Chat.Completions.ChatCompletionToolChoiceOption | undefined {
  if (choice === undefined || choice === 'auto' || choice === 'none' || choice === 'required') {
    return choice;
  }
  if ('name' in choice) {
    return { type: 'function', function: { name: choice.name } };
  }
  return choice;
}

function toSdkResponseFormat(
  responseFormat: ChatRequest['responseFormat'],
): OpenAI.Chat.Completions.ChatCompletionCreateParams['response_format'] | undefined {
  if (!responseFormat) return undefined;
  if (responseFormat.type === 'json_schema') {
    return {
      type: 'json_schema',
      json_schema: {
        name: responseFormat.name,
        schema: responseFormat.schema,
        ...(responseFormat.strict !== undefined ? { strict: responseFormat.strict } : {}),
      },
    };
  }
  return { type: responseFormat.type };
}

function composeRequestSignal(request: Pick<ChatRequest, 'signal' | 'timeoutMs'>): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (request.signal) signals.push(request.signal);
  if (request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0) {
    signals.push(AbortSignal.timeout(request.timeoutMs));
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

function normalizeUsage(usage: OpenAI.CompletionUsage | null | undefined): TokenUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const promptTokens =
    typeof usage.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens)
      ? usage.prompt_tokens
      : undefined;
  const completionTokens =
    typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)
      ? usage.completion_tokens
      : undefined;
  const totalTokens =
    typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)
      ? usage.total_tokens
      : undefined;
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/** Error thrown when an SSE stream ends without a finish reason or `[DONE]` sentinel. */
export class StreamIncompleteError extends Error {
  readonly code = 'stream_incomplete';

  constructor(message = 'Stream ended without finish reason or [DONE]') {
    super(message);
    this.name = 'StreamIncompleteError';
  }
}

/** Passes an SSE body on unchanged and calls `onDone` at its `[DONE]` line, which the SDK does not report. */
export function watchForDone(response: Response, onDone: () => void): Response {
  const decoder = new TextDecoder();
  let tail = '';
  const watcher = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      tail += decoder.decode(chunk, { stream: true });
      if (/(^|[\r\n])data: ?\[DONE\]/.test(tail)) onDone();
      tail = tail.slice(-16);
      controller.enqueue(chunk);
    },
  });
  return new Response(response.body?.pipeThrough(watcher), response);
}

type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

function buildReasoningExtraParams(level?: ThinkingLevel): Record<string, unknown> {
  if (!level) return {};
  if (level === 'off') {
    return {
      reasoning_effort: 'none',
      chat_template_kwargs: { enable_thinking: false },
    };
  }
  return { reasoning_effort: level };
}

function isUnsupportedReasoningParamError(err: unknown): boolean {
  const status = (err as { status?: unknown; statusCode?: unknown } | null)?.status ??
    (err as { statusCode?: unknown } | null)?.statusCode;
  if (status !== 400 && status !== 422) return false;
  const msg = String((err as { message?: unknown } | null)?.message ?? '').toLowerCase();
  return msg.includes('reasoning') || msg.includes('chat_template_kwargs');
}

/** Adapts an `OpenAI` SDK client to the {@link ChatModel} contract. */
export class OpenAiChatModel implements ChatModel {
  readonly model: string;
  private readonly client: OpenAI;
  private readonly thinkingLevel?: ThinkingLevel;

  constructor(client: OpenAI, model: string, options?: { thinkingLevel?: ThinkingLevel }) {
    this.client = client;
    this.model = model;
    this.thinkingLevel = options?.thinkingLevel;
  }

  async complete(request: ChatRequest): Promise<ChatCompletionResult> {
    const tools = toSdkTools(request.tools);
    const signal = composeRequestSignal(request);
    const basePayload: OpenAI.ChatCompletionCreateParamsNonStreaming = {
      model: request.model ?? this.model,
      messages: toSdkMessages(request.messages),
      ...(tools ? { tools } : {}),
      ...(request.toolChoice !== undefined ? { tool_choice: toSdkToolChoice(request.toolChoice) } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.responseFormat !== undefined
        ? { response_format: toSdkResponseFormat(request.responseFormat) }
        : {}),
    };
    const requestOptions = {
      ...(signal ? { signal } : {}),
      ...(request.timeoutMs !== undefined ? { timeout: request.timeoutMs } : {}),
    };
    const extraParams = buildReasoningExtraParams(this.thinkingLevel);
    let completion: OpenAI.ChatCompletion;
    try {
      completion = await this.client.chat.completions.create(
        { ...basePayload, ...extraParams } as OpenAI.ChatCompletionCreateParamsNonStreaming,
        requestOptions,
      );
    } catch (err) {
      if (Object.keys(extraParams).length > 0 && isUnsupportedReasoningParamError(err)) {
        completion = await this.client.chat.completions.create(basePayload, requestOptions);
      } else {
        throw err;
      }
    }

    const choice = completion.choices[0];
    const message = choice?.message;
    const toolCalls: ChatToolCall[] = [];
    for (const call of message?.tool_calls ?? []) {
      if (call.type !== 'function') continue;
      toolCalls.push({ id: call.id, name: call.function.name, arguments: call.function.arguments ?? '' });
    }
    const usage = normalizeUsage(completion.usage);

    return {
      model: completion.model ?? request.model ?? this.model,
      content: message?.content ?? null,
      toolCalls,
      finishReason: choice?.finish_reason ?? null,
      ...(usage !== undefined ? { usage } : {}),
      raw: completion,
    };
  }

  async *stream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
    const tools = toSdkTools(request.tools);
    const signal = composeRequestSignal(request);
    const stop = new AbortController();
    const basePayload: OpenAI.ChatCompletionCreateParamsStreaming = {
      model: request.model ?? this.model,
      messages: toSdkMessages(request.messages),
      stream: true,
      stream_options: { include_usage: true },
      ...(tools ? { tools } : {}),
      ...(request.toolChoice !== undefined ? { tool_choice: toSdkToolChoice(request.toolChoice) } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.responseFormat !== undefined
        ? { response_format: toSdkResponseFormat(request.responseFormat) }
        : {}),
    };
    const callOptions = {
      signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
      ...(request.timeoutMs !== undefined ? { timeout: request.timeoutMs } : {}),
    };
    const extraParams = buildReasoningExtraParams(this.thinkingLevel);
    let rawResponse: Response;
    try {
      rawResponse = await this.client.chat.completions
        .create(
          { ...basePayload, ...extraParams } as OpenAI.ChatCompletionCreateParamsStreaming,
          callOptions,
        )
        .asResponse();
    } catch (err) {
      if (Object.keys(extraParams).length > 0 && isUnsupportedReasoningParamError(err)) {
        rawResponse = await this.client.chat.completions.create(basePayload, callOptions).asResponse();
      } else {
        throw err;
      }
    }
    let complete = false;
    const response = watchForDone(rawResponse, () => { complete = true; });
    const stream = Stream.fromSSEResponse<OpenAI.ChatCompletionChunk>(response, stop, this.client);

    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      if (choice?.finish_reason) complete = true;
      const deltas: ChatStreamChunk['toolCallDeltas'] = [];
      for (const call of choice?.delta?.tool_calls ?? []) {
        deltas.push({
          index: call.index ?? 0,
          ...(call.id !== undefined ? { id: call.id } : {}),
          ...(call.function?.name !== undefined ? { name: call.function.name } : {}),
          ...(call.function?.arguments !== undefined ? { argumentsDelta: call.function.arguments } : {}),
        });
      }
      const usage = normalizeUsage(chunk.usage);
      yield {
        ...(choice?.delta?.content ? { contentDelta: choice.delta.content } : {}),
        ...(deltas.length > 0 ? { toolCallDeltas: deltas } : {}),
        ...(choice?.finish_reason ? { finishReason: choice.finish_reason } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    signal?.throwIfAborted();
    if (!complete) throw new StreamIncompleteError();
  }
}

/** Adapts an `OpenAI` SDK client to the {@link EmbeddingModel} contract. */
export class OpenAiEmbeddingModel implements EmbeddingModel {
  readonly model: string;
  private readonly client: OpenAI;

  constructor(client: OpenAI, model: string) {
    this.client = client;
    this.model = model;
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResult> {
    const response = await this.client.embeddings.create(
      { model: this.model, input: request.input, encoding_format: 'float' },
      { ...(request.signal ? { signal: request.signal } : {}) },
    );
    const embeddings = [...response.data]
      .sort((a, b) => a.index - b.index)
      .map((item) => item.embedding as number[]);
    return {
      model: response.model ?? this.model,
      embeddings,
      ...(response.usage
        ? { usage: { promptTokens: response.usage.prompt_tokens, totalTokens: response.usage.total_tokens } }
        : {}),
    };
  }
}

export interface AiClientOptions extends CreateOpenAiClientOptions {
  /** Default chat model id used when a caller does not specify one. */
  chatModel?: string;
  /** Default embedding model id used when a caller does not specify one. */
  embeddingModel?: string;
}

/** Convenience bundle: the raw SDK client plus chat/embedding adapters. */
export interface AiClient {
  readonly provider: ProviderConfig;
  readonly client: OpenAI;
  chat(model?: string): ChatModel;
  embedding(model?: string): EmbeddingModel;
  listModels(): Promise<ModelInfo[]>;
}

/** Creates the OpenAI SDK client and role-agnostic adapters. */
export function createAiClient(options: AiClientOptions = {}): AiClient {
  const { env = process.env, chatModel, embeddingModel, ...clientOptions } = options;
  const provider = resolveProviderConfig(env, clientOptions);
  const client = createOpenAiClient({ ...clientOptions, env });

  return {
    provider,
    client,
    chat: (model = chatModel ?? provider.defaultModel ?? '') => new OpenAiChatModel(client, model),
    embedding: (model = embeddingModel ?? provider.defaultEmbeddingModel ?? '') =>
      new OpenAiEmbeddingModel(client, model),
    listModels: () => discoverModels(client),
  };
}
