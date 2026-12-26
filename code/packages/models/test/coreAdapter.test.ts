import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgentRunner, type AgentTool } from '@agent-fabric/core/agent';
import {
  BaseEmbedding,
  BaseLLM,
  BaseModelProvider,
  toChatModel,
  toEmbedder,
  type ActiveModelProvider,
  type GenerateObjectInput,
  type GenerateTextInput,
  type GenerateTextOutput,
  type ModelList,
  type StreamTextOutput,
} from '../src/index.js';

class FakeLLM extends BaseLLM<Record<string, any>> {
  public readonly generateInputs: GenerateTextInput[] = [];
  public readonly streamInputs: GenerateTextInput[] = [];

  constructor(
    private readonly handlers: {
      generate?: (input: GenerateTextInput) => Promise<GenerateTextOutput>;
      stream?: (input: GenerateTextInput) => AsyncGenerator<StreamTextOutput>;
    } = {},
  ) {
    super({});
  }

  async generateText(input: GenerateTextInput): Promise<GenerateTextOutput> {
    this.generateInputs.push(input);
    if (this.handlers.generate) {
      return this.handlers.generate(input);
    }
    return {
      content: 'ok',
      toolCalls: [],
      additionalInfo: { finishReason: 'stop' },
    };
  }

  async *streamText(input: GenerateTextInput): AsyncGenerator<StreamTextOutput> {
    this.streamInputs.push(input);
    if (this.handlers.stream) {
      yield* this.handlers.stream(input);
      return;
    }
    yield {
      contentChunk: 'ok',
      toolCallChunk: [],
      done: true,
      additionalInfo: { finishReason: 'stop' },
    };
  }

  async generateObject<T>(_input: GenerateObjectInput): Promise<T> {
    throw new Error('not implemented');
  }

  async *streamObject<T>(
    _input: GenerateObjectInput,
  ): AsyncGenerator<Partial<T>> {
    throw new Error('not implemented');
  }
}

class FakeEmbedding extends BaseEmbedding<Record<string, any>> {
  public readonly calls: string[][] = [];

  constructor(
    private readonly handler?: (texts: string[]) => Promise<number[][]>,
  ) {
    super({});
  }

  async embedText(texts: string[]): Promise<number[][]> {
    this.calls.push(texts);
    if (this.handler) {
      return this.handler(texts);
    }
    return texts.map((_, i) => [i + 0.1, i + 0.2]);
  }

  async embedChunks(chunks: Array<{ content: string }>): Promise<number[][]> {
    return this.embedText(chunks.map((c) => c.content));
  }
}

class FakeProvider extends BaseModelProvider<Record<string, any>> {
  constructor(
    private readonly llm: BaseLLM<any>,
    private readonly embedding: BaseEmbedding<any> = new FakeEmbedding(),
  ) {
    super('fake-provider', 'Fake Provider', {});
  }

  async getDefaultModels(): Promise<ModelList> {
    return {
      chat: [{ key: 'fake-chat', name: 'Fake Chat' }],
      embedding: [{ key: 'fake-embed', name: 'Fake Embed' }],
    };
  }

  async getModelList(): Promise<ModelList> {
    return this.getDefaultModels();
  }

  async loadChatModel(_modelName: string): Promise<BaseLLM<any>> {
    return this.llm;
  }

  async loadEmbeddingModel(_modelName: string): Promise<BaseEmbedding<any>> {
    return this.embedding;
  }
}

describe('coreAdapter', () => {
  it('adapts tools and works end-to-end with core createAgentRunner', async () => {
    let turn = 0;
    const llm = new FakeLLM({
      generate: async (input) => {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'call-1',
                name: 'add',
                arguments: { a: 2, b: 3 },
              },
            ],
            additionalInfo: {
              finishReason: 'tool_calls',
              usage: {
                promptTokens: 10,
                completionTokens: 5,
                totalTokens: 15,
              },
            },
          };
        }
        const toolMsg = input.messages.find((m) => m.role === 'tool');
        return {
          content: `sum=${toolMsg?.content ?? ''}`,
          toolCalls: [],
          additionalInfo: {
            finishReason: 'stop',
            usage: {
              promptTokens: 20,
              completionTokens: 4,
              totalTokens: 24,
            },
          },
        };
      },
    });

    const addTool: AgentTool = {
      name: 'add',
      description: 'Add two numbers',
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      execute: async (input) => {
        const { a, b } = input as { a: number; b: number };
        return String(a + b);
      },
    };

    const provider = new FakeProvider(llm);
    const chatModel = toChatModel(provider, 'fake-chat');
    expect(chatModel.model).toBe('fake-chat');

    const runner = createAgentRunner({
      modelRole: 'writer',
      resolveModel: () => chatModel,
      tools: [addTool],
    });

    const result = await runner.run('What is 2 + 3?');
    expect(result.text).toBe('sum=5');
    expect(result.finishReason).toBe('stop');
    expect(result.audit.toolCalls).toBe(1);
    expect(result.audit.promptTokens).toBe(30);
    expect(result.audit.completionTokens).toBe(9);
    expect(result.audit.totalTokens).toBe(39);

    expect(llm.generateInputs).toHaveLength(2);
    expect(llm.generateInputs[0]?.tools?.[0]).toMatchObject({
      name: 'add',
      description: 'Add two numbers',
      schema: {
        type: 'object',
        properties: expect.objectContaining({
          a: expect.objectContaining({ type: 'number' }),
          b: expect.objectContaining({ type: 'number' }),
        }),
      },
    });
  });

  it('keeps missing usage undefined instead of fabricating zeros', async () => {
    const llm = new FakeLLM({
      generate: async () => ({
        content: 'hello',
        toolCalls: [],
        additionalInfo: { finishReason: 'stop' },
      }),
    });
    const chatModel = toChatModel(new FakeProvider(llm), 'fake-chat');
    const res = await chatModel.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.content).toBe('hello');
    expect(res.usage).toBeUndefined();

    // Also works inside createAgentRunner without throwing on undefined usage.
    const runner = createAgentRunner({
      modelRole: 'writer',
      resolveModel: () => chatModel,
    });
    const runResult = await runner.run('hi');
    expect(runResult.text).toBe('hello');
    expect(runResult.audit.totalTokens).toBe(0);
  });

  it('reports usage when provided and leaves missing fields undefined', async () => {
    const llm = new FakeLLM({
      generate: async () => ({
        content: 'hi',
        toolCalls: [],
        additionalInfo: {
          finishReason: 'stop',
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        },
      }),
    });
    const chatModel = toChatModel(new FakeProvider(llm), 'fake-chat');
    const res = await chatModel.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(res.usage).toEqual({
      promptTokens: 7,
      completionTokens: 3,
      totalTokens: 10,
    });
  });

  it('streams content deltas, tool call deltas, usage, and keeps missing usage undefined', async () => {
    const llm = new FakeLLM({
      stream: async function* () {
        yield {
          contentChunk: 'Hel',
          toolCallChunk: [],
        };
        yield {
          contentChunk: 'lo',
          toolCallChunk: [{ id: 'tc-1', name: 'lookup', arguments: { q: 'x' } }],
        };
        yield {
          contentChunk: '',
          toolCallChunk: [],
          done: true,
          additionalInfo: { finishReason: 'tool_calls' },
        };
      },
    });

    const chatModel = toChatModel(new FakeProvider(llm), 'fake-chat');
    const chunks = [];
    for await (const chunk of chatModel.stream!({
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([
      { contentDelta: 'Hel' },
      {
        contentDelta: 'lo',
        toolCallDeltas: [
          {
            index: 0,
            id: 'tc-1',
            name: 'lookup',
            argumentsDelta: '{"q":"x"}',
          },
        ],
      },
      { finishReason: 'tool_calls' },
    ]);
    for (const chunk of chunks) {
      expect(chunk.usage).toBeUndefined();
    }
  });

  it('cancels complete(), stream(), and embed() on AbortSignal', async () => {
    const neverSettles = new Promise<GenerateTextOutput>(() => {});
    const llm = new FakeLLM({
      generate: () => neverSettles,
      stream: async function* () {
        yield { contentChunk: 'first', toolCallChunk: [] };
        await new Promise(() => {});
      },
    });
    const embedding = new FakeEmbedding(() => new Promise(() => {}));
    const provider = new FakeProvider(llm, embedding);

    // 1. Pre-aborted complete() makes no provider call.
    const preAborted = new AbortController();
    preAborted.abort(new Error('cancelled-before'));
    const chatModel = toChatModel(provider, 'fake-chat');
    await expect(
      chatModel.complete({
        messages: [{ role: 'user', content: 'hi' }],
        signal: preAborted.signal,
      }),
    ).rejects.toThrow('cancelled-before');
    expect(llm.generateInputs).toHaveLength(0);

    // 2. In-flight complete() aborts promptly.
    const inflight = new AbortController();
    const pendingComplete = chatModel.complete({
      messages: [{ role: 'user', content: 'hi' }],
      signal: inflight.signal,
    });
    inflight.abort(new Error('cancelled-mid'));
    await expect(pendingComplete).rejects.toThrow('cancelled-mid');

    // 3. In-flight stream() aborts promptly after first chunk.
    const streamCtrl = new AbortController();
    const received: string[] = [];
    await expect(async () => {
      for await (const chunk of chatModel.stream!({
        messages: [{ role: 'user', content: 'hi' }],
        signal: streamCtrl.signal,
      })) {
        if (chunk.contentDelta) received.push(chunk.contentDelta);
        streamCtrl.abort(new Error('stream-aborted'));
      }
    }).rejects.toThrow('stream-aborted');
    expect(received).toEqual(['first']);

    // 4. In-flight embed() aborts promptly.
    const embedCtrl = new AbortController();
    const embedder = toEmbedder(provider, 'fake-embed');
    expect(embedder.model).toBe('fake-embed');
    const pendingEmbed = embedder.embed({
      input: ['hello'],
      signal: embedCtrl.signal,
    });
    embedCtrl.abort(new Error('embed-aborted'));
    await expect(pendingEmbed).rejects.toThrow('embed-aborted');
  });

  it('adapts ActiveModelProvider and embeds texts with missing usage undefined', async () => {
    const provider = new FakeProvider(new FakeLLM());
    const activeProvider: ActiveModelProvider = {
      id: 'p1',
      name: 'Provider 1',
      type: 'openai',
      chatModels: [],
      embeddingModels: [],
      config: {},
      provider,
    };

    const embedder = toEmbedder(activeProvider, 'fake-embed');
    const res = await embedder.embed({ input: ['a', 'b'] });
    expect(res.model).toBe('fake-embed');
    expect(res.embeddings).toEqual([
      [0.1, 0.2],
      [1.1, 1.2],
    ]);
    expect(res.usage).toBeUndefined();
  });
});
