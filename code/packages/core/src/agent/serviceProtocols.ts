/**
 * The protocol and A2A addresses of `createServiceAgents`. Each message goes
 * through the Assistant's chat with the caller's own rights, so a delete or a
 * settings change comes back pending. None of these addresses can confirm it.
 */

import { randomUUID } from 'node:crypto';
import { createAgentCardHandler } from '../a2a/card.js';
import { createA2aHandler } from '../a2a/handler.js';
import { A2A_JSONRPC_ERROR_CODES, A2aError, type A2aHandler } from '../a2a/types.js';
import { createActor, normalizeTenantId, type Actor } from '../auth/actor.js';
import { checkCsrf, type CsrfConfig } from '../auth/csrf.js';
import { isPlainObject } from '../auth/util.js';
import { getEnvOrFile } from '../config/env.js';
import { mayConfigureService } from '../contract/rights.js';
import { resolveVersion } from '../ops/version.js';
import { PublicError } from '../ops/errors.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { createAgUiHandler, type AgUiEvent } from '../protocol/agui.js';
import { createChatCompletionsHandler } from '../protocol/chat.js';
import { createModelsHandler } from '../protocol/models.js';
import type { ProtocolHandler } from '../protocol/shared.js';
import { DATA_AGENT_DEFINITION, DATA_AGENT_VERSION, actorCoversRight } from './dataAgent.js';
import { serviceA2a, type ServiceA2aOptions } from './serviceA2a.js';
import { parseSse } from './sse.js';
import type { ChatMessage } from './types.js';
import { createUsageMeter } from './usageMeter.js';

export interface ServiceProtocolsOptions {
  /** Short service name. */
  service: string;
  authorize: (request: Request) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;
  csrf?: CsrfConfig | false;
  publicUrl?: string;
  /** Version in the agent card. */
  version?: string;
  /** The service's own skills and methods beside the Assistant skill. */
  a2a?: ServiceA2aOptions;
  env: NodeJS.ProcessEnv;
  /** The Assistant's chat for an actor who is already authorised. */
  chat: (
    actor: Actor,
    request: Request,
    history: readonly ChatMessage[],
    /** The message is already counted against the limit. */
    counted: boolean,
    /** Counts the turn's model calls. */
    meter?: ReturnType<typeof createUsageMeter>,
  ) => Promise<Response>;
  /** Throws when the actor may not send another message now. */
  beforeModelCall?: (actor: Actor) => Promise<void>;
  onError?: (error: unknown, context: { step: 'chat' }) => void;
}

/** A delete or settings change that the same person has to confirm at the Assistant. */
interface Pending {
  id: string;
  expiresAt: string;
  /** Address that runs it (`POST`). */
  confirm: string;
  tool?: string;
  args?: unknown;
  diffs?: unknown;
}

type Piece = { text: string } | { pending: Pending };

interface Turn {
  input: string;
  history: readonly ChatMessage[];
}

const notice = ({ confirm, tool, args, diffs }: Pending): string =>
  `\n\nWaiting for your confirmation, nothing has been changed yet: ${
    tool ? `${tool} ${JSON.stringify(args)}` : `settings ${JSON.stringify(diffs)}`
  }. Confirm with POST ${confirm}.`;

/** The events of the Assistant's stream that matter here. */
type AssistantFrame =
  | { type: 'text_delta'; text: string }
  | { type: 'error'; error: string }
  | ({ type: 'pending_action' } & Pending)
  // A settings proposal has no `type`.
  | ({ type?: undefined } & Pending);

async function* pieces(body: ReadableStream<Uint8Array>): AsyncIterable<Piece> {
  for await (const event of parseSse(body)) {
    const frame = event as unknown as AssistantFrame;
    if (frame.type === 'error') throw new PublicError(502, 'agent_error', frame.error);
    if (frame.type === 'text_delta') {
      yield { text: frame.text };
    } else if (frame.type === 'pending_action') {
      const { id, expiresAt, tool, args } = frame;
      yield { pending: { id, expiresAt, tool, args, confirm: `/api/assistant/actions/${id}/confirm` } };
    } else if (frame.type === undefined && frame.diffs) {
      const { id, expiresAt, diffs } = frame;
      yield { pending: { id, expiresAt, diffs, confirm: `/api/assistant/proposals/${id}/apply` } };
    }
  }
}

/** The answer as text, each pending change spelled out in it. */
async function* textOf(source: AsyncIterable<Piece>): AsyncIterable<string> {
  for await (const piece of source) yield 'text' in piece ? piece.text : notice(piece.pending);
}

/** The service's version as its health address knows it; `1.0.0` when there is none. */
function ownVersion(env: NodeJS.ProcessEnv): string {
  const { version } = resolveVersion({ env });
  return version === 'unknown' ? `${DATA_AGENT_VERSION}.0.0` : version;
}

/** The last user message of a `RunAgentInput` and the turns before it. */
function agUiTurn(input: unknown): Turn & { threadId: string; runId: string } {
  const body = isPlainObject(input) ? input : {};
  const turns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!isPlainObject(message) || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const content = (
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((part) => (isPlainObject(part) && typeof part.text === 'string' ? part.text : '')).join('\n')
          : ''
    ).trim();
    if (content) turns.push({ role: message.role, content });
  }
  const last = turns.map((turn) => turn.role).lastIndexOf('user');
  if (last < 0) throw new PublicError(400, 'invalid_request', 'user message required');
  return {
    input: turns[last]!.content,
    history: turns.slice(0, last),
    threadId: typeof body.threadId === 'string' ? body.threadId : randomUUID(),
    runId: typeof body.runId === 'string' ? body.runId : randomUUID(),
  };
}

export function createServiceProtocols(options: ServiceProtocolsOptions): {
  chatCompletions: ProtocolHandler;
  models: ProtocolHandler;
  agui: ProtocolHandler;
  a2a: A2aHandler;
  agentCard: A2aHandler;
} {
  const { service, csrf, env, onError } = options;
  const model = `${service}-assistant`;
  const right = `${service}:data:read`;
  const mayUse = (actor: Actor): boolean =>
    actorCoversRight(service, actor, right) || mayConfigureService(actor, service);

  const authenticate = async (request: Request): Promise<Actor | Response | null> => {
    const result = await options.authorize(request);
    if (result instanceof Response) return result;
    if (!result) return null;
    return result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result;
  };

  /** Sends one message to the Assistant; throws the Assistant's refusal. */
  const ask = async (
    actor: Actor,
    request: Request,
    turn: Turn,
    signal: AbortSignal,
    counted = false,
    meter?: ReturnType<typeof createUsageMeter>,
  ): Promise<AsyncIterable<Piece>> => {
    const headers = new Headers(request.headers);
    headers.delete('content-length');
    headers.set('content-type', 'application/json');
    const inner = new Request(new URL('/api/assistant/chat', request.url), {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: turn.input }),
      signal,
    });
    let response: Response;
    try {
      response = await options.chat(actor, inner, turn.history, counted, meter);
    } catch (error) {
      if (isPublicError(error)) throw error;
      onError?.(error, { step: 'chat' });
      throw new PublicError(503, 'service_unavailable', 'Assistant service unavailable');
    }
    if (!response.ok) {
      let code = 'service_unavailable';
      let message = `Assistant request failed (${response.status})`;
      try {
        const body = (await response.json()) as unknown;
        if (isPlainObject(body) && typeof body.error === 'string' && body.error.trim()) {
          code = body.error;
          message = typeof body.message === 'string' && body.message.trim() ? body.message : body.error;
        }
      } catch {
        // Non-JSON or empty error body: fall back to a plain status failure without upstream body text.
      }
      const retryAfter = Number(response.headers.get('retry-after') ?? undefined);
      throw new PublicError(response.status, code, message, {
        ...(retryAfter > 0 ? { retryAfter } : {}),
      });
    }
    return pieces(response.body!);
  };

  const chatCompletions = createChatCompletionsHandler<Actor>({
    authenticate,
    defaultModel: model,
    complete: async (input, { actor, request, signal }) => {
      let text = '';
      const turn = { input: input.followUp, history: input.history };
      const meter = createUsageMeter();
      for await (const part of textOf(await ask(actor, request, turn, signal, false, meter))) text += part;
      return { text, usage: meter.total() };
    },
    stream: async (input, { actor, request, signal }) =>
      textOf(await ask(actor, request, { input: input.followUp, history: input.history }, signal)),
  });

  const models = createModelsHandler<Actor>({
    authenticate,
    listModels: ({ actor }) => {
      if (!mayUse(actor)) throw new PublicError(403, 'forbidden', `Right ${right} required`);
      return [{ id: model, owned_by: `af-${service}` }];
    },
  });

  const agui = createAgUiHandler<Actor>({
    authenticate,
    capabilities: () => ({
      identity: { name: model, description: DATA_AGENT_DEFINITION.description },
      transport: { streaming: true },
    }),
    run: async (input, { actor, request, signal }) => {
      const turn = agUiTurn(input);
      const source = await ask(actor, request, turn, signal);
      return (async function* (): AsyncIterable<AgUiEvent> {
        const { threadId, runId } = turn;
        const messageId = randomUUID();
        let open = false;
        yield { type: 'RUN_STARTED', threadId, runId };
        for await (const piece of source) {
          const delta = 'text' in piece ? piece.text : notice(piece.pending);
          if (!open) yield { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' };
          open = true;
          yield { type: 'TEXT_MESSAGE_CONTENT', messageId, delta };
          if ('pending' in piece) yield { type: 'CUSTOM', name: 'pending_action', value: piece.pending };
        }
        if (open) yield { type: 'TEXT_MESSAGE_END', messageId };
        yield { type: 'RUN_FINISHED', threadId, runId };
      })();
    },
  });

  const skill = {
    id: 'assistant',
    name: 'Assistant',
    description: DATA_AGENT_DEFINITION.description,
    tags: ['assistant', service],
  };

  const own = serviceA2a(service, skill, options.a2a ?? {}, (error) => onError?.(error, { step: 'chat' }));

  // `authorize` and the `Response` it may answer with, per request.
  const refused = new WeakMap<Request, Response>();
  const handleA2a = createA2aHandler({
    skills: [
      {
        ...skill,
        handler: async ({ text }, { auth, signal }) => {
          const { actor, request } = auth.metadata as { actor: Actor; request: Request };
          if (!text.trim()) throw new A2aError(A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS, 'A text part is required');
          let answer = '';
          const pending: Pending[] = [];
          try {
            for await (const piece of await ask(actor, request, { input: text, history: [] }, signal, true)) {
              if ('text' in piece) answer += piece.text;
              else {
                pending.push(piece.pending);
                answer += notice(piece.pending);
              }
            }
          } catch (error) {
            if (!isPublicError(error)) throw error;
            const { status, code, message } = error as PublicError;
            throw new A2aError(
              status < 500 ? A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION : A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR,
              message,
              { error: code, status },
            );
          }
          return {
            parts: [{ text: answer }, ...(pending.length ? [{ data: { pendingActions: pending } }] : [])],
          };
        },
      },
      ...own.skills,
    ],
    methods: own.methods,
    // A message that names no skill is for the Assistant.
    defaultSkillId: skill.id,
    authorize: async (request, { method, skillId }) => {
      const actor = await authenticate(request);
      if (!actor) return null;
      const refusal = actor instanceof Response
        ? actor
        : csrf === false ? null : checkCsrf(request, csrf ?? {});
      if (refusal) {
        refused.set(request, refusal);
        return { allow: false };
      }
      const caller = actor as Actor;
      const target = own.target(method, skillId);
      const allowed = target ? actorCoversRight(service, caller, target.right) : mayUse(caller);
      if (!allowed) return { allow: false, status: 403, message: `Right ${target?.right ?? right} required` };
      // Counted here: a stream has answered `200` before a model is asked.
      const callsModel = target ? target.usesModel : method === 'SendMessage' || method === 'SendStreamingMessage';
      if (callsModel) await options.beforeModelCall?.(caller);
      return {
        ...(caller.subject ? { subject: caller.subject } : {}),
        tenantId: normalizeTenantId(caller.tenantId),
        metadata: { actor: caller, request },
      };
    },
  });

  return {
    chatCompletions,
    models,
    agui,
    a2a: async (request) => {
      const response = await handleA2a(request);
      return refused.get(request) ?? response;
    },
    agentCard: async (request) => {
      const configured = options.publicUrl ?? getEnvOrFile('PUBLIC_URL', env);
      const base = (configured || new URL(request.url).origin).replace(/\/+$/, '');
      return createAgentCardHandler({
        name: `af-${service}`,
        description: DATA_AGENT_DEFINITION.description,
        version: options.version?.trim() || ownVersion(env),
        url: `${base}/api/a2a`,
        skills: [skill, ...own.cards],
        // A URL taken from the request must not be cached for others.
        ...(configured ? {} : { cacheControl: 'no-store' }),
      })(request);
    },
  };
}
