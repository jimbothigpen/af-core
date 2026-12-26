import { createServer } from 'node:http';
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
import OllamaLLM from '../src/providers/ollama/ollamaLLM.js';
import OpenAILLM from '../src/providers/openai/openaiLLM.js';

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
    expect(runResult.audit.totalTokens).toBeUndefined();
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
      { contentDelta: 'lo' },
      {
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

  it('tracks stable index, emits id/name once, and emits incremental argumentsDelta for two streamed tool calls', async () => {
    const llm = new FakeLLM({
      stream: async function* () {
        yield {
          contentChunk: '',
          toolCallChunk: [
            { index: 0, id: 'tc-1', name: 'search', arguments: {}, argumentsDelta: '{"q":' },
          ],
        };
        yield {
          contentChunk: '',
          toolCallChunk: [
            { index: 1, id: 'tc-2', name: 'fetch', arguments: {}, argumentsDelta: '{"url":' },
          ],
        };
        yield {
          contentChunk: '',
          toolCallChunk: [
            { index: 0, id: 'tc-1', name: 'search', arguments: { q: 'hello' }, argumentsDelta: '"hello"}' },
            { index: 1, id: 'tc-2', name: 'fetch', arguments: { url: 'https://a' }, argumentsDelta: '"https://a"}' },
          ],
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
      {
        toolCallDeltas: [{ index: 0, id: 'tc-1', name: 'search', argumentsDelta: '{"q":' }],
      },
      {
        toolCallDeltas: [{ index: 1, id: 'tc-2', name: 'fetch', argumentsDelta: '{"url":' }],
      },
      {
        toolCallDeltas: [
          { index: 0, argumentsDelta: '"hello"}' },
          { index: 1, argumentsDelta: '"https://a"}' },
        ],
        finishReason: 'tool_calls',
      },
    ]);

    const joined = new Map<number, string>();
    for (const c of chunks) {
      for (const d of c.toolCallDeltas ?? []) {
        joined.set(d.index, (joined.get(d.index) ?? '') + (d.argumentsDelta ?? ''));
      }
    }
    expect(joined.get(0)).toBe('{"q":"hello"}');
    expect(joined.get(1)).toBe('{"url":"https://a"}');
  });

  it('aborts stream() immediately when aborted before first chunk or between chunks', async () => {
    const neverStream = new FakeLLM({
      stream: async function* () {
        await new Promise(() => {});
        yield { contentChunk: 'never', toolCallChunk: [] };
      },
    });
    const chatModel1 = toChatModel(new FakeProvider(neverStream), 'fake-chat');
    const ctrl1 = new AbortController();
    setTimeout(() => ctrl1.abort(new Error('abort-before-first')), 20);
    await expect(async () => {
      for await (const _chunk of chatModel1.stream!({
        messages: [{ role: 'user', content: 'hi' }],
        signal: ctrl1.signal,
      })) {
        // no-op
      }
    }).rejects.toThrow('abort-before-first');

    const betweenStream = new FakeLLM({
      stream: async function* () {
        yield { contentChunk: 'first', toolCallChunk: [] };
        await new Promise(() => {});
      },
    });
    const chatModel2 = toChatModel(new FakeProvider(betweenStream), 'fake-chat');
    const ctrl2 = new AbortController();
    const seen: string[] = [];
    setTimeout(() => ctrl2.abort(new Error('abort-between-chunks')), 20);
    await expect(async () => {
      for await (const chunk of chatModel2.stream!({
        messages: [{ role: 'user', content: 'hi' }],
        signal: ctrl2.signal,
      })) {
        if (chunk.contentDelta) seen.push(chunk.contentDelta);
      }
    }).rejects.toThrow('abort-between-chunks');
    expect(seen).toEqual(['first']);
  }, 1500);

  it('forwards signal to provider and closes underlying HTTP connection on OllamaLLM abort', async () => {
    let sawRequest = false;
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const server = createServer((req, _res) => {
      sawRequest = true;
      req.on('close', () => resolveClosed());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const ollama = new OllamaLLM({
        baseURL: `http://127.0.0.1:${port}`,
        model: 'llama3.2',
      });
      const chatModel = toChatModel(new FakeProvider(ollama), 'llama3.2', { timeoutMs: 5000 });
      const ctrl = new AbortController();
      const pending = chatModel.complete({
        messages: [{ role: 'user', content: 'hi' }],
        signal: ctrl.signal,
      });

      while (!sawRequest) {
        await new Promise((r) => setTimeout(r, 10));
      }
      ctrl.abort(new Error('client-cancelled'));

      await expect(pending).rejects.toThrow('client-cancelled');
      await closedPromise;
    } finally {
      server.close();
    }
  }, 3000);

  it('forwards toolChoice, responseFormat, timeoutMs, and model, and throws on unsupported provider options', async () => {
    const fakeLlm = new FakeLLM();
    const chatModel = toChatModel(new FakeProvider(fakeLlm), 'base-model');
    await chatModel.complete({
      model: 'override-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'fn', description: 'Fn', parameters: { type: 'object' } }],
      toolChoice: 'required',
      responseFormat: {
        type: 'json_schema',
        name: 'MySchema',
        schema: { type: 'object', properties: { a: { type: 'string' } } },
        strict: true,
      },
      timeoutMs: 4321,
      signal: new AbortController().signal,
    });

    expect(fakeLlm.generateInputs).toHaveLength(1);
    const input = fakeLlm.generateInputs[0]!;
    expect(input.signal).toBeInstanceOf(AbortSignal);
    expect(input.options).toMatchObject({
      model: 'override-model',
      toolChoice: 'required',
      responseFormat: {
        type: 'json_schema',
        name: 'MySchema',
        schema: { type: 'object', properties: { a: { type: 'string' } } },
        strict: true,
      },
      timeoutMs: 4321,
    });

    const capturedBodies: Array<Record<string, unknown>> = [];
    const openaiLlm = new OpenAILLM({
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(
          JSON.stringify({
            id: 'c1',
            object: 'chat.completion',
            created: 1,
            model: 'override-model',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"a":"x"}' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });
    const openaiChat = toChatModel(new FakeProvider(openaiLlm), 'gpt-4o-mini');
    await openaiChat.complete({
      model: 'override-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'fn', description: 'Fn', parameters: { type: 'object' } }],
      toolChoice: 'required',
      responseFormat: {
        type: 'json_schema',
        name: 'MySchema',
        schema: { type: 'object', properties: { a: { type: 'string' } } },
        strict: true,
      },
      timeoutMs: 4321,
    });
    expect(capturedBodies[0]).toMatchObject({
      model: 'override-model',
      tool_choice: 'required',
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'MySchema',
          schema: { type: 'object', properties: { a: { type: 'string' } } },
          strict: true,
        },
      },
    });

    const ollamaLlm = new OllamaLLM({
      baseURL: 'http://127.0.0.1:11434',
      model: 'llama3.2',
    });
    const ollamaChat = toChatModel(new FakeProvider(ollamaLlm), 'llama3.2');
    await expect(
      ollamaChat.complete({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'fn', description: 'Fn', parameters: { type: 'object' } }],
        toolChoice: 'required',
      }),
    ).rejects.toThrow(/toolChoice/i);
  });

  it('streams OpenAI split-number and interleaved tool calls from a local HTTP server', async () => {
    const sseChunks = [
      {
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'calc', arguments: '{"x":1' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: '2,"y":' },
                },
                {
                  index: 1,
                  id: 'call_2',
                  type: 'function',
                  function: { name: 'lookup', arguments: '{"q":"he' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: '"ok"}' },
                },
                {
                  index: 1,
                  function: { arguments: 'llo"}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: 'tool_calls',
          },
        ],
      },
    ];

    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      for (const chunk of sseChunks) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const openaiLlm = new OpenAILLM({
        apiKey: 'test-key',
        model: 'gpt-4o-mini',
        baseURL: `http://127.0.0.1:${port}/v1`,
      });
      const chatModel = toChatModel(new FakeProvider(openaiLlm), 'gpt-4o-mini');

      const chunks = [];
      for await (const chunk of chatModel.stream!({
        messages: [{ role: 'user', content: 'run tools' }],
        tools: [
          {
            name: 'calc',
            description: 'Calculate',
            parameters: { type: 'object' },
          },
          {
            name: 'lookup',
            description: 'Lookup',
            parameters: { type: 'object' },
          },
        ],
      })) {
        chunks.push(chunk);
      }

      const joinedArgs = new Map<number, string>();
      const ids = new Map<number, string>();
      const names = new Map<number, string>();
      let finishReason: string | undefined;

      for (const chunk of chunks) {
        if (chunk.finishReason !== undefined) {
          finishReason = chunk.finishReason;
        }
        for (const delta of chunk.toolCallDeltas ?? []) {
          if (delta.id !== undefined) ids.set(delta.index, delta.id);
          if (delta.name !== undefined) names.set(delta.index, delta.name);
          if (delta.argumentsDelta !== undefined) {
            joinedArgs.set(
              delta.index,
              (joinedArgs.get(delta.index) ?? '') + delta.argumentsDelta,
            );
          }
        }
      }

      expect(finishReason).toBe('tool_calls');
      expect(ids.get(0)).toBe('call_1');
      expect(names.get(0)).toBe('calc');
      expect(ids.get(1)).toBe('call_2');
      expect(names.get(1)).toBe('lookup');
      expect(JSON.parse(joinedArgs.get(0)!)).toEqual({ x: 12, y: 'ok' });
      expect(JSON.parse(joinedArgs.get(1)!)).toEqual({ q: 'hello' });
    } finally {
      server.close();
    }
  });

  it('streams and completes Ollama same-tool calls, usage, and finishReason from a local HTTP server', async () => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as {
          stream?: boolean;
          messages?: Array<{ content?: string }>;
        };
        const omitUsage = parsed.messages?.some((m) => m.content === 'no-usage');

        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          res.write(
            `${JSON.stringify({
              model: 'llama3.2',
              created_at: '2026-01-01T00:00:00Z',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  { function: { name: 'search', arguments: { q: 'first' } } },
                ],
              },
              done: false,
            })}\n`,
          );
          res.write(
            `${JSON.stringify({
              model: 'llama3.2',
              created_at: '2026-01-01T00:00:00Z',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  { function: { name: 'search', arguments: { q: 'second' } } },
                ],
              },
              done: false,
            })}\n`,
          );
          res.write(
            `${JSON.stringify({
              model: 'llama3.2',
              created_at: '2026-01-01T00:00:00Z',
              message: { role: 'assistant', content: '' },
              done: true,
              done_reason: 'stop',
              ...(omitUsage
                ? {}
                : { prompt_eval_count: 18, eval_count: 7 }),
            })}\n`,
          );
          res.end();
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'llama3.2',
            created_at: '2026-01-01T00:00:00Z',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { function: { name: 'search', arguments: { q: 'first' } } },
                { function: { name: 'search', arguments: { q: 'second' } } },
              ],
            },
            done: true,
            done_reason: 'stop',
            ...(omitUsage ? {} : { prompt_eval_count: 18, eval_count: 7 }),
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const ollamaLlm = new OllamaLLM({
        baseURL: `http://127.0.0.1:${port}`,
        model: 'llama3.2',
      });
      const chatModel = toChatModel(new FakeProvider(ollamaLlm), 'llama3.2');

      // 1. Streaming with usage & finishReason
      const chunks = [];
      for await (const chunk of chatModel.stream!({
        messages: [{ role: 'user', content: 'run twice' }],
        tools: [
          {
            name: 'search',
            description: 'Search',
            parameters: { type: 'object' },
          },
        ],
      })) {
        chunks.push(chunk);
      }

      const joinedArgs = new Map<number, string>();
      const ids = new Map<number, string>();
      const names = new Map<number, string>();
      let finishReason: string | undefined;
      let usage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | undefined;

      for (const chunk of chunks) {
        if (chunk.finishReason !== undefined) finishReason = chunk.finishReason;
        if (chunk.usage !== undefined) usage = chunk.usage;
        for (const delta of chunk.toolCallDeltas ?? []) {
          if (delta.id !== undefined) ids.set(delta.index, delta.id);
          if (delta.name !== undefined) names.set(delta.index, delta.name);
          if (delta.argumentsDelta !== undefined) {
            joinedArgs.set(
              delta.index,
              (joinedArgs.get(delta.index) ?? '') + delta.argumentsDelta,
            );
          }
        }
      }

      expect(ids.get(0)).toBeTruthy();
      expect(ids.get(1)).toBeTruthy();
      expect(ids.get(0)).not.toBe(ids.get(1));
      expect(names.get(0)).toBe('search');
      expect(names.get(1)).toBe('search');
      expect(JSON.parse(joinedArgs.get(0)!)).toEqual({ q: 'first' });
      expect(JSON.parse(joinedArgs.get(1)!)).toEqual({ q: 'second' });
      expect(finishReason).toBe('stop');
      expect(usage).toEqual({
        promptTokens: 18,
        completionTokens: 7,
        totalTokens: 25,
      });

      // 2. Non-streaming complete() with usage & finishReason
      const completed = await chatModel.complete({
        messages: [{ role: 'user', content: 'run twice' }],
      });
      expect(completed.toolCalls).toHaveLength(2);
      expect(completed.toolCalls[0]?.id).not.toBe(completed.toolCalls[1]?.id);
      expect(completed.finishReason).toBe('stop');
      expect(completed.usage).toEqual({
        promptTokens: 18,
        completionTokens: 7,
        totalTokens: 25,
      });

      // 3. Missing usage stays undefined (never 0)
      const noUsageCompleted = await chatModel.complete({
        messages: [{ role: 'user', content: 'no-usage' }],
      });
      expect(noUsageCompleted.usage).toBeUndefined();
    } finally {
      server.close();
    }
  });
});
