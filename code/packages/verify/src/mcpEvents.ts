/**
 * MCP Events contract check (`mcp-events`) for `af-verify`.
 *
 * Verifies a running service's MCP events contract:
 * - `POST /api/mcp` answers `server/discover` and still answers legacy `initialize`.
 * - `GET /api/capabilities` and `events/list` agree on the event list and descriptions.
 * - Each event has a `description`, a `payloadSchema`, and a `name` of the form `thing.happened`.
 * - A service without events passes.
 */

import type { CheckFn, CheckResult } from './exec.js';

export interface McpEventsCheckOptions {
  baseUrl: string;
  /** Optional bearer token to exercise authenticated MCP endpoints. */
  mcpToken?: string;
  /** Per-request timeout. Default 10s. */
  timeoutMs?: number;
}

const EVENT_NAME_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/;

async function fetchJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let body: unknown = text;
  try {
    if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
      // Streamable HTTP may answer as an event stream; the answer is the message without a method.
      body = text.split(/\r?\n\r?\n/)
        .map((block) => block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n'))
        .filter((data) => data !== '')
        .map((data) => JSON.parse(data) as unknown)
        .find((message) => isRecord(message) && message.method === undefined);
    } else {
      body = text ? JSON.parse(text) : undefined;
    }
  } catch {
    /* keep raw text */
  }
  return { status: response.status, body };
}

const MODERN_PROTOCOL_VERSION = '2026-07-28';

/** Headers and body of a request in protocol 2026-07-28, which names version and client in every request. */
function modernRequest(id: number, method: string, headers: Record<string, string>, params: Record<string, unknown> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { ...headers, 'mcp-protocol-version': MODERN_PROTOCOL_VERSION, 'mcp-method': method },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientInfo': { name: 'af-verify', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } },
        },
      },
    }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcResult(body: unknown): Record<string, unknown> | undefined {
  return isRecord(body) && !('error' in body) && isRecord(body.result) ? body.result : undefined;
}

interface Failure {
  check: string;
  message: string;
}

interface EventSummary {
  name: string;
  description?: string;
}

/** Runs the `mcp-events` contract checks and returns a single `af-verify` check result. */
export function mcpEventsCheck(options: McpEventsCheckOptions): CheckFn {
  return async () => {
    const started = Date.now();
    const base = options.baseUrl.replace(/\/+$/, '');
    const timeoutMs = options.timeoutMs ?? 10_000;
    const failures: Failure[] = [];
    const notes: string[] = [];

    const expect = (check: string, condition: boolean, message: string): boolean => {
      if (condition) {
        notes.push(`ok   ${check}`);
        return true;
      }
      failures.push({ check, message });
      return false;
    };

    try {
      const capResponse = await fetchJson(`${base}/api/capabilities`, { method: 'GET' }, timeoutMs);
      const capOk = expect(
        'capabilities.status',
        capResponse.status === 200,
        `expected 200, got ${capResponse.status}`,
      );
      const capBody = capOk && isRecord(capResponse.body) ? capResponse.body : undefined;
      expect('capabilities.body', capBody !== undefined, 'expected JSON object from /api/capabilities');

      const rawCapEvents = capBody?.events;
      const capEventsValid = rawCapEvents === undefined || Array.isArray(rawCapEvents);
      expect('capabilities.events', capEventsValid, 'expected capabilities.events to be an array when present');

      const capMap = new Map<string, EventSummary>();
      if (Array.isArray(rawCapEvents)) {
        for (let i = 0; i < rawCapEvents.length; i += 1) {
          const item = rawCapEvents[i];
          if (!isRecord(item) || typeof item.name !== 'string') {
            failures.push({ check: 'capabilities.event', message: `capabilities.events[${i}] must be an object with a string name` });
            continue;
          }
          const name = item.name;
          if (!EVENT_NAME_PATTERN.test(name)) {
            failures.push({ check: 'capabilities.event.name', message: `event name ${JSON.stringify(name)} must be of the form thing.happened` });
          }
          if (capMap.has(name)) {
            failures.push({ check: 'capabilities.event.duplicate', message: `duplicate event ${name} in capabilities` });
          }
          const description = typeof item.description === 'string' && item.description.trim().length > 0
            ? item.description
            : undefined;
          if (!description) {
            failures.push({ check: 'capabilities.event.description', message: `event ${name} in capabilities must have a non-empty description` });
          }
          capMap.set(name, { name, description });
        }
      }

      if (!options.mcpToken) {
        notes.push('skip mcp (no AF_VERIFY_MCP_TOKEN)');
      } else {
        const authHeaders = {
          authorization: `Bearer ${options.mcpToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        };

        const discoverResponse = await fetchJson(
          `${base}/api/mcp`,
          modernRequest(1, 'server/discover', authHeaders),
          timeoutMs,
        );
        const discoverResult = discoverResponse.status === 200 ? rpcResult(discoverResponse.body) : undefined;
        expect(
          'mcp.discover',
          discoverResult !== undefined &&
            Array.isArray(discoverResult.supportedVersions) &&
            discoverResult.supportedVersions.length > 0 &&
            isRecord(discoverResult.capabilities),
          `expected 200 JSON-RPC result with supportedVersions and capabilities, got status ${discoverResponse.status}`,
        );

        const initResponse = await fetchJson(
          `${base}/api/mcp`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'initialize',
              params: {
                protocolVersion: '2025-03-26',
                capabilities: {},
                clientInfo: { name: 'af-verify', version: '1.0.0' },
              },
            }),
          },
          timeoutMs,
        );
        const initResult = initResponse.status === 200 ? rpcResult(initResponse.body) : undefined;
        expect(
          'mcp.initialize',
          initResult !== undefined,
          `expected 200 JSON-RPC result for legacy initialize, got status ${initResponse.status}`,
        );

        const discoverCaps = discoverResult && isRecord(discoverResult.capabilities) ? discoverResult.capabilities : undefined;
        const extensions = discoverCaps && isRecord(discoverCaps.extensions) ? discoverCaps.extensions : undefined;
        const hasEventsExtension = extensions !== undefined && 'io.modelcontextprotocol/events' in extensions;

        if (!hasEventsExtension && capMap.size === 0) {
          notes.push('ok   mcp.events (service has no events)');
        } else if (!hasEventsExtension && capMap.size > 0) {
          failures.push({
            check: 'mcp.events.list',
            message: 'capabilities declares events, but server/discover does not advertise io.modelcontextprotocol/events',
          });
        } else {
          const mcpMap = new Map<string, EventSummary>();
          const seenCursors = new Set<string>();
          let cursor: string | undefined;
          let requestId = 3;

          while (true) {
            const listResponse = await fetchJson(
              `${base}/api/mcp`,
              modernRequest(requestId, 'events/list', authHeaders, cursor !== undefined ? { cursor } : {}),
              timeoutMs,
            );
            requestId += 1;
            const listResult = listResponse.status === 200 ? rpcResult(listResponse.body) : undefined;
            const hasEventsArray = listResult !== undefined && Array.isArray(listResult.events);
            if (!expect('mcp.events.list', hasEventsArray, `expected 200 JSON-RPC result with events array, got status ${listResponse.status}`)) {
              break;
            }

            for (let i = 0; i < (listResult!.events as unknown[]).length; i += 1) {
              const ev = (listResult!.events as unknown[])[i];
              if (!isRecord(ev) || typeof ev.name !== 'string') {
                failures.push({ check: 'mcp.events.item', message: `events/list[${i}] must be an object with a string name` });
                continue;
              }
              const name = ev.name;
              if (!EVENT_NAME_PATTERN.test(name)) {
                failures.push({ check: 'mcp.events.name', message: `event name ${JSON.stringify(name)} must be of the form thing.happened` });
              }
              if (mcpMap.has(name)) {
                failures.push({ check: 'mcp.events.duplicate', message: `duplicate event ${name} in events/list` });
              }
              const description = typeof ev.description === 'string' && ev.description.trim().length > 0
                ? ev.description
                : undefined;
              if (!description) {
                failures.push({ check: 'mcp.events.description', message: `event ${name} in events/list must have a non-empty description` });
              }
              if (!isRecord(ev.payloadSchema) || Object.keys(ev.payloadSchema).length === 0) {
                failures.push({ check: 'mcp.events.payloadSchema', message: `event ${name} in events/list must have a non-empty payloadSchema` });
              }
              mcpMap.set(name, { name, description });
            }

            const nextCursor = typeof listResult!.nextCursor === 'string' && listResult!.nextCursor.length > 0
              ? listResult!.nextCursor
              : undefined;
            if (!nextCursor || seenCursors.has(nextCursor)) break;
            seenCursors.add(nextCursor);
            cursor = nextCursor;
          }

          for (const [name, capEvent] of capMap) {
            const mcpEvent = mcpMap.get(name);
            if (!mcpEvent) {
              failures.push({ check: 'mcp.events.sync', message: `event ${name} is in capabilities but missing from events/list (or the key lacks its scopes)` });
              continue;
            }
            if (capEvent.description && mcpEvent.description && capEvent.description !== mcpEvent.description) {
              failures.push({
                check: 'mcp.events.description.sync',
                message: `event ${name} description differs between capabilities and events/list`,
              });
            }
          }
          for (const name of mcpMap.keys()) {
            if (!capMap.has(name)) {
              failures.push({ check: 'mcp.events.sync', message: `event ${name} is in events/list but missing from capabilities` });
            }
          }
        }
      }
    } catch (error) {
      failures.push({ check: 'mcp-events', message: error instanceof Error ? error.message : String(error) });
    }

    const ok = failures.length === 0;
    return {
      name: 'mcp-events',
      ok,
      detail: ok ? undefined : `${failures.length} failure(s)`,
      output: [...notes, ...failures.map((failure) => `FAIL ${failure.check}: ${failure.message}`)].join('\n'),
      durationMs: Date.now() - started,
    } satisfies CheckResult;
  };
}
