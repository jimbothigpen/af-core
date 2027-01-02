import { randomUUID } from 'node:crypto';
import { createSseResponse } from '../agent/sse.js';
import { apiError } from '../ops/errors.js';
import { json } from '../ops/response.js';
import {
  followSignal,
  methodNotAllowed,
  sseData,
  startCall,
  type ProtocolActor,
  type ProtocolContext,
  type ProtocolHandler,
  type ProtocolHandlerOptions,
} from './shared.js';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatSource {
  title: string;
  url: string;
}

/** A validated `POST /api/v1/chat/completions` request. */
export interface ChatCompletionInput {
  model: string;
  stream: boolean;
  format?: 'brief' | 'full';
  /** The `sources` extension; `undefined` when absent or empty. */
  sources?: unknown[];
  /** Text of all system messages, separated by blank lines. */
  systemInstructions: string;
  /** The last user message. */
  followUp: string;
  /** User and assistant turns before it; later turns are dropped. */
  history: ChatTurn[];
  /** The request body as sent. */
  body: Record<string, unknown>;
}

export interface ChatCompletionResult {
  /** The whole answer, as the client shall receive it. */
  text: string;
  sources?: readonly ChatSource[];
  /** The model's tokens for this turn; without it `usage` is estimated from the request's messages and `text`. */
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

/** A piece of a streamed answer. */
export type ChatDelta = string | { content: string };

export interface ChatCompletionsHandlerOptions<A extends ProtocolActor = ProtocolActor> extends ProtocolHandlerOptions<A> {
  /** Model of a request that names none. */
  defaultModel?: string;
  complete: (input: ChatCompletionInput, context: ProtocolContext<A>) => ChatCompletionResult | Promise<ChatCompletionResult>;
  /**
   * Streams the answer; without it a `stream: true` request gets `complete`'s text
   * as one piece. Refuse with a `PublicError` before returning the iterable to
   * answer with an HTTP status (a promise of the iterable allows that).
   */
  stream?: (input: ChatCompletionInput, context: ProtocolContext<A>) => AsyncIterable<ChatDelta> | Promise<AsyncIterable<ChatDelta>>;
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part: { type?: unknown; text?: unknown } | null) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: { text: string }) => part.text)
    .join('\n');
}

function parseInput(raw: unknown, defaultModel: string): ChatCompletionInput | string {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) return 'messages required';
  const { format } = body;
  if (format !== undefined && format !== 'brief' && format !== 'full') return "format must be 'brief' or 'full'";
  if (body.stream && format === 'brief') return "format 'brief' is not supported with stream: true";

  const system: string[] = [];
  const turns: ChatTurn[] = [];
  for (const message of messages as ({ role?: unknown; content?: unknown } | null)[]) {
    const content = messageText(message?.content).trim();
    if (!content) continue;
    if (message!.role === 'system') system.push(content);
    else if (message!.role === 'user' || message!.role === 'assistant') turns.push({ role: message!.role, content });
  }
  const last = turns.map((turn) => turn.role).lastIndexOf('user');
  if (last < 0) return 'user message required';

  return {
    model: (typeof body.model === 'string' && body.model.trim()) || defaultModel,
    stream: Boolean(body.stream),
    ...(format !== undefined ? { format } : {}),
    sources: Array.isArray(body.sources) && body.sources.length > 0 ? body.sources : undefined,
    systemInstructions: system.join('\n\n'),
    followUp: turns[last]!.content,
    history: turns.slice(0, last),
    body,
  };
}

const tokens = (length: number): number => Math.ceil(length / 4);

function estimateUsage(input: ChatCompletionInput, text: string): NonNullable<ChatCompletionResult['usage']> {
  const sent = input.history.reduce((sum, turn) => sum + turn.content.length,
    input.systemInstructions.length + input.followUp.length);
  const promptTokens = tokens(sent);
  const completionTokens = tokens(text.length);
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

/** `POST /api/v1/chat/completions` (OpenAI-compatible, with `sources` and `format`). */
export function createChatCompletionsHandler<A extends ProtocolActor = ProtocolActor>(
  options: ChatCompletionsHandlerOptions<A>,
): ProtocolHandler {
  return async (request) => {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const call = startCall('chat.completions', request, options);
    const actor = await call.admit();
    if (actor instanceof Response) return actor;
    const abort = followSignal(request.signal);
    try {
      const input = parseInput(await call.readJson(), options.defaultModel ?? 'default');
      if (typeof input === 'string') return await call.refuse(apiError(400, 'invalid_request', input));

      const context: ProtocolContext<A> = { actor, request, signal: abort.signal };
      const id = `chatcmpl-${randomUUID().replaceAll('-', '').slice(0, 24)}`;
      const created = Math.floor(Date.now() / 1000);
      const { model } = input;

      if (!input.stream) {
        const result = await options.complete(input, context);
        const usage = result.usage ?? estimateUsage(input, result.text);
        await call.finish(true, 200);
        return json({
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.totalTokens,
          },
          sources: (result.sources ?? []).map(({ title, url }) => ({ title, url })),
        });
      }

      const { complete, stream } = options;
      const source = stream
        ? await stream(input, context)
        : (async function* () {
          yield (await complete(input, context)).text;
        })();
      const chunk = (delta: Record<string, unknown>, finishReason: 'stop' | null = null) => JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
      let sentRole = false;
      return createSseResponse(sseData(source, call, abort, {
        map: (delta) => {
          const content = typeof delta === 'string' ? delta : delta.content;
          if (!content) return [];
          const first = !sentRole;
          sentRole = true;
          return [chunk(first ? { role: 'assistant', content } : { content })];
        },
        end: () => [chunk({}, 'stop'), '[DONE]'],
        onError: ({ message }) => [chunk({ content: `\n[Error: ${message}]` }, 'stop'), '[DONE]'],
      }), { signal: request.signal });
    } catch (error) {
      return call.fail(error);
    }
  };
}
