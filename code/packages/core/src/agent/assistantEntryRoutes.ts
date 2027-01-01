/**
 * The one "Assistant" entry (`@agent-fabric/core/agent`): a single chat address in
 * front of the settings agent and the data agent.
 *
 * The agent is chosen once per message, before any model runs, from the person's
 * own `input` only. A request about settings goes to the settings agent when the
 * person may configure the service; everything else goes to the data agent.
 * Nothing an agent reads or a tool returns is looked at again, so it cannot
 * switch the agent.
 */

import { createActor } from '../auth/actor.js';
import { isPlainObject } from '../auth/util.js';
import { mayConfigureService } from '../contract/rights.js';
import { DEFAULT_MAX_JSON_BYTES, readBodyWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { createAssistantHandlers, type AssistantRoutesOptions } from './assistantRoutes.js';
import { createDataAgentHandlers, handleDataAgentChat, type DataAgentRoutesOptions } from './dataAgentRoutes.js';
import type { ChatMessage } from './types.js';

const DEFAULT_BASE_PATH = '/api/assistant';
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const SETTINGS_WORDS = /\b(settings?|config|configure[ds]?|configuring|configurations?)\b/i;

export interface AssistantEntryRoutesOptions {
  /** As for `createAssistantRoutes`; its `basePath` is not used. */
  settings: AssistantRoutesOptions;
  /** As for `createDataAgentRoutes`; its `basePath` is not used. */
  data: DataAgentRoutesOptions;
  /** Defaults to `/api/assistant`. */
  basePath?: string;
}

/** Whether the message names settings or configuration, or a setting by its full key. */
function isSettingsRequest(input: string, keys: readonly string[]): boolean {
  if (SETTINGS_WORDS.test(input)) return true;
  // A key counts only as a whole word; a full stop that ends a sentence is no part of it.
  const words = new Set(input.toLowerCase().split(/[^a-z0-9_.-]+/).map((word) => word.replace(/\.+$/, '')));
  return keys.some((key) => words.has(key.toLowerCase()));
}

function readInput(bytes: Uint8Array): string | null {
  try {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    return isPlainObject(body) && typeof body.input === 'string' ? body.input : null;
  } catch {
    // The data agent's handler answers a body it cannot read.
    return null;
  }
}

async function mayReachSettings(request: Request, options: AssistantRoutesOptions): Promise<boolean> {
  const result = await options.authorize(request, 'chat');
  if (result instanceof Response || !result) return false;
  const actor = result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result;
  return mayConfigureService(actor, options.service);
}

/**
 * The chat of the one Assistant. `history` holds earlier turns for the data agent;
 * the agent is chosen from the request's `input` alone.
 */
export function createAssistantEntryChat(
  options: AssistantEntryRoutesOptions,
): (request: Request, history?: readonly ChatMessage[]) => Promise<Response> {
  const settings = createAssistantHandlers(options.settings);
  const maxBytes = Math.max(
    options.settings.maxBodyBytes ?? DEFAULT_MAX_JSON_BYTES,
    options.data.maxBodyBytes ?? DEFAULT_MAX_JSON_BYTES,
  );

  return async (request, history) => {
    try {
      // The body can be read once, so the chosen handler gets a copy of the request.
      const bytes = await readBodyWithLimit(request, { maxBytes });
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      const copy = (): Request =>
        new Request(request.url, { method: 'POST', headers, body: new Uint8Array(bytes), signal: request.signal });
      const input = readInput(bytes);
      const toSettings =
        input !== null &&
        isSettingsRequest(input, options.settings.schema.keys) &&
        (await mayReachSettings(copy(), options.settings));
      return toSettings ? await settings.chat(copy()) : await handleDataAgentChat(copy(), options.data, history);
    } catch (error) {
      if (isPublicError(error)) {
        return apiError(error.status, error.code, error.message, { headers: NO_STORE_HEADERS });
      }
      options.data.onError?.(error, { step: 'chat' });
      return apiError(503, 'service_unavailable', 'Assistant service unavailable', { headers: NO_STORE_HEADERS });
    }
  };
}

/**
 * Web-Standard router for the one Assistant: `POST {basePath}/chat`, settings
 * proposals under `/proposals/{id}/apply|reject` and data actions under
 * `/actions/{id}/confirm|reject`. Each agent keeps its own authorisation, CSRF
 * check and rights.
 */
export function createAssistantEntryRoutes(
  options: AssistantEntryRoutesOptions,
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const settings = createAssistantHandlers(options.settings);
  const data = createDataAgentHandlers(options.data);
  const chat = createAssistantEntryChat(options);
  const decisions = {
    proposals: { apply: settings.applyProposal, reject: settings.rejectProposal },
    actions: { confirm: data.confirmAction, reject: data.rejectAction },
  } as Record<string, Record<string, (request: Request, id: string) => Promise<Response>>>;

  return async (request) => {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    const rest = pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length + 1) : '';
    const match = /^(proposals|actions)\/([^/]+)\/(apply|confirm|reject)$/.exec(rest);
    const decide = match ? decisions[match[1]!]![match[3]!] : undefined;
    if (rest !== 'chat' && !decide) {
      return apiError(404, 'not_found', 'Not found', { headers: NO_STORE_HEADERS });
    }
    if (request.method !== 'POST') {
      return apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow: 'POST' } });
    }
    return decide ? decide(request, decodeURIComponent(match![2]!)) : chat(request);
  };
}
