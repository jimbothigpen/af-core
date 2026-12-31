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

/** An AG-UI event; sent as it is. */
export type AgUiEvent = object;

export interface AgUiDiscoveryContext {
  /** Preset of `/api/ag-ui/{mode}`, aliases resolved. */
  mode?: string;
}

export interface AgUiRunContext<A extends ProtocolActor = ProtocolActor> extends ProtocolContext<A> {
  mode?: string;
}

export interface AgUiHandlerOptions<A extends ProtocolActor = ProtocolActor> extends ProtocolHandlerOptions<A> {
  /** Presets of `/api/ag-ui/{mode}`; another one is answered `404`. */
  modes?: readonly string[];
  /** Other spellings of presets, e.g. `{ speed: 'fast' }`. */
  aliases?: Readonly<Record<string, string>>;
  /** `AgentCapabilities` of the `GET` discovery; public without a credential. */
  capabilities: (request: Request, context: AgUiDiscoveryContext) => object | Promise<object>;
  /**
   * Runs the agent on the parsed `RunAgentInput`, which the service validates.
   * Refuse with a `PublicError` before returning the iterable to answer with an
   * HTTP status (a promise of the iterable allows that).
   */
  run: (input: unknown, context: AgUiRunContext<A>) => AsyncIterable<AgUiEvent> | Promise<AsyncIterable<AgUiEvent>>;
}

/** The preset the address names; `null` when it names one the service lacks. */
function presetOf(
  request: Request,
  modes: readonly string[],
  aliases: Readonly<Record<string, string>>,
): { mode?: string } | { unknown: string } {
  // `/ag-ui`, `/ag-ui/`, `/ag-ui/{mode}`; a deeper path is no preset.
  const raw = /\/ag-ui(?:\/(.*?))?\/?$/.exec(new URL(request.url).pathname)?.[1];
  if (!raw) return {};
  const name = raw.toLowerCase();
  const mode = Object.hasOwn(aliases, name) ? aliases[name]! : name;
  return modes.includes(mode) ? { mode } : { unknown: raw };
}

/** `GET` and `POST` of `/api/ag-ui` and `/api/ag-ui/{mode}`; export it for both. */
export function createAgUiHandler<A extends ProtocolActor = ProtocolActor>(
  options: AgUiHandlerOptions<A>,
): ProtocolHandler {
  const modes = options.modes ?? [];
  const aliases = options.aliases ?? {};
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed('GET, POST');
    const preset = presetOf(request, modes, aliases);
    if ('unknown' in preset) {
      return apiError(404, 'not_found', `Unknown AG-UI preset mode "${preset.unknown}". Valid modes: ${modes.join(', ')}`);
    }
    const { mode } = preset;

    if (request.method === 'GET') {
      // A presented key is checked, so that "test connection" fails for a bad one; rights are not.
      const presented = request.headers.has('authorization') || request.headers.has('x-api-key');
      const call = startCall('agui.discover', request, { ...options, requiredScopes: undefined });
      if (presented) {
        const actor = await call.admit();
        if (actor instanceof Response) return actor;
      }
      try {
        const body = await options.capabilities(request, { mode });
        if (presented) await call.finish(true, 200);
        return json(body, { headers: { 'cache-control': presented ? 'no-store' : 'public, max-age=60' } });
      } catch (error) {
        return call.fail(error);
      }
    }

    const call = startCall('agui.run', request, options);
    const actor = await call.admit();
    if (actor instanceof Response) return actor;
    const abort = followSignal(request.signal);
    try {
      const input = await call.readJson();
      const events = await options.run(input, { actor, request, signal: abort.signal, mode });
      return createSseResponse(sseData(events, call, abort, {
        map: (event) => [JSON.stringify(event)],
        end: () => [],
        onError: ({ message, code }) => [JSON.stringify({ type: 'RUN_ERROR', timestamp: Date.now(), message, code })],
      }), { signal: request.signal });
    } catch (error) {
      return call.fail(error);
    }
  };
}
