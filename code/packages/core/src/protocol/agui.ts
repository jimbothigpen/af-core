import { createSseResponse, resolvePublicAgentError } from '../agent/sse.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError, type ErrorLogger } from '../ops/errors.js';
import { json } from '../ops/response.js';
import { protocolHandler, type ProtocolContext, type ProtocolOptions } from './common.js';

export interface AgUiOptions extends ProtocolOptions {
  modes?: readonly string[];
  aliases?: Readonly<Record<string, string>>;
  capabilities: (request: Request, context: ProtocolContext) => unknown | Promise<unknown>;
  run: (input: Record<string, unknown>, context: ProtocolContext) => AsyncIterable<Record<string, unknown>> | Promise<AsyncIterable<Record<string, unknown>>>;
}

export function createAgUiHandler(options: AgUiOptions): (request: Request) => Promise<Response> {
  return protocolHandler(options, ['GET', 'POST'], async (request, context) => {
    const path = new URL(request.url).pathname.replace(/\/$/, '');
    const match = /^\/api\/ag-ui(?:\/([^/]+))?$/.exec(path);
    if (!match) return apiError(404, 'not_found', 'Not found');
    if (match[1]) {
      const raw = decodeURIComponent(match[1]);
      const normalized = raw.toLowerCase();
      const mode = options.aliases?.[normalized] ?? normalized;
      if (!options.modes?.includes(mode)) {
        return apiError(404, 'not_found', `Unknown AG-UI preset mode "${raw}". Valid modes: ${(options.modes ?? []).join(', ')}`);
      }
      context.mode = mode;
    }
    if (request.method === 'GET') {
      const presentedKey = request.headers.has('authorization') || request.headers.has('x-api-key');
      return json(await options.capabilities(request, context), { headers: { 'Cache-Control': presentedKey ? 'no-store' : 'public, max-age=60' } });
    }
    const input = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return apiError(400, 'invalid_request', 'Request body must be a JSON object.');
    }
    const events = await options.run(input as Record<string, unknown>, context);
    const logger: ErrorLogger = { error: (...args) => { context.failed = true; options.logger?.error(...args); } };
    return createSseResponse((async function* () {
      try {
        for await (const event of events) {
          if (request.signal.aborted) return;
          yield JSON.stringify(event);
        }
      } catch (err) {
        context.failed = true;
        const { message } = resolvePublicAgentError(err, { logger: options.logger });
        yield JSON.stringify({ type: 'RUN_ERROR', message });
      }
    })(), { signal: request.signal, logger, heartbeatMs: 0 });
  }, true);
}
