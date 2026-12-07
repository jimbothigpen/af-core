import type {
  ChatCompletionResult,
  ChatModel,
  ChatRequest,
  ChatStreamChunk,
  EmbeddingModel,
  EmbeddingRequest,
  EmbeddingResult,
} from '../../src/ai/client.js';

/** A scriptable in-memory chat model with zero network access. */
export class FakeChatModel implements ChatModel {
  readonly model: string;
  readonly requests: ChatRequest[] = [];
  private readonly queue: Array<ChatCompletionResult | Error>;
  streamChunks: ChatStreamChunk[] = [];

  constructor(model = 'fake-model', responses: Array<ChatCompletionResult | Error> = []) {
    this.model = model;
    this.queue = [...responses];
  }

  push(...responses: Array<ChatCompletionResult | Error>): this {
    this.queue.push(...responses);
    return this;
  }

  async complete(request: ChatRequest): Promise<ChatCompletionResult> {
    this.requests.push(request);
    const next = this.queue.shift();
    if (next === undefined) throw new Error('FakeChatModel has no scripted response left');
    if (next instanceof Error) throw next;
    return next;
  }

  async *stream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
    this.requests.push(request);
    const next = this.queue[0];
    if (next instanceof Error) {
      this.queue.shift();
      throw next;
    }
    for (const chunk of this.streamChunks) yield chunk;
  }
}

/** A scriptable in-memory embedding model. */
export class FakeEmbeddingModel implements EmbeddingModel {
  readonly model: string;
  readonly calls: EmbeddingRequest[] = [];
  private readonly behaviors: Array<((input: string[]) => EmbeddingResult) | Error>;

  constructor(model = 'fake-embedding', behaviors: Array<((input: string[]) => EmbeddingResult) | Error> = []) {
    this.model = model;
    this.behaviors = [...behaviors];
  }

  push(...behaviors: Array<((input: string[]) => EmbeddingResult) | Error>): this {
    this.behaviors.push(...behaviors);
    return this;
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResult> {
    this.calls.push(request);
    const next = this.behaviors.shift();
    if (next === undefined) {
      return { model: this.model, embeddings: request.input.map(() => [0, 0, 0]) };
    }
    if (next instanceof Error) throw next;
    return next(request.input);
  }
}

export function completion(partial: Partial<ChatCompletionResult> = {}): ChatCompletionResult {
  return {
    model: partial.model ?? 'fake-model',
    content: partial.content === undefined ? 'hello' : partial.content,
    toolCalls: partial.toolCalls ?? [],
    finishReason: partial.finishReason ?? 'stop',
    usage: partial.usage ?? { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    ...(partial.raw !== undefined ? { raw: partial.raw } : {}),
  };
}

/** Builds an OpenAI-SDK-shaped error with a status and optional headers. */
export function apiError(status: number, headers: Record<string, string> = {}, message = `status ${status}`): Error {
  return Object.assign(new Error(message), {
    status,
    headers,
    response: { status, headers: new Headers(headers) },
  });
}
