/**
 * HTTP/MCP contract checks for `af-verify` (docs/ARCHITECTURE.md §3).
 *
 * Verifies a running service exposes the normalized contract:
 * - `GET /api/health` → `200` with `status: "ok"`.
 * - `GET /api/ready`  → `200` with `status: "ready"`.
 * - `POST /api/mcp` without a token → `401` + `WWW-Authenticate: Bearer`.
 * - `GET /api/mcp` → `405` with `Allow: POST`.
 * - `skill://index.json` via MCP when a bearer token is supplied.
 */

import type { CheckFn, CheckResult } from './exec.js';

export interface HttpCheckOptions {
  baseUrl: string;
  /** Optional bearer token to exercise the authenticated MCP path. */
  mcpToken?: string;
  /** Per-request timeout. Default 10s. */
  timeoutMs?: number;
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; headers: Headers; body: unknown }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    /* keep raw text */
  }
  return { status: response.status, headers: response.headers, body };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcResult(body: unknown): Record<string, unknown> | undefined {
  return isRecord(body) && !('error' in body) && isRecord(body.result) ? body.result : undefined;
}

interface Failure {
  check: string;
  message: string;
}

/** Runs the contract checks and returns a single `af-verify` check result. */
export function httpCheck(options: HttpCheckOptions): CheckFn {
  return async () => {
    const started = Date.now();
    const base = options.baseUrl.replace(/\/+$/, '');
    const timeoutMs = options.timeoutMs ?? 10_000;
    const failures: Failure[] = [];
    const notes: string[] = [];

    const expect = (check: string, condition: boolean, message: string): void => {
      if (condition) notes.push(`ok   ${check}`);
      else failures.push({ check, message });
    };

    try {
      const health = await fetchJson(`${base}/api/health`, { method: 'GET' }, timeoutMs);
      expect('health.status', health.status === 200, `expected 200, got ${health.status}`);
      expect(
        'health.body',
        typeof health.body === 'object' && health.body !== null && (health.body as { status?: string }).status === 'ok',
        'expected { status: "ok" }',
      );

      const ready = await fetchJson(`${base}/api/ready`, { method: 'GET' }, timeoutMs);
      expect('ready.status', ready.status === 200, `expected 200, got ${ready.status}`);
      expect(
        'ready.body',
        typeof ready.body === 'object' && ready.body !== null && (ready.body as { status?: string }).status === 'ready',
        'expected { status: "ready" }',
      );

      const mcpGet = await fetchJson(`${base}/api/mcp`, { method: 'GET' }, timeoutMs);
      expect('mcp.get', mcpGet.status === 405, `expected 405, got ${mcpGet.status}`);
      expect('mcp.allow', (mcpGet.headers.get('allow') ?? '').toUpperCase() === 'POST', 'expected Allow: POST');

      const initializeBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'af-verify', version: '1.0.0' },
        },
      });
      const mcpUnauth = await fetchJson(
        `${base}/api/mcp`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: initializeBody },
        timeoutMs,
      );
      expect('mcp.401', mcpUnauth.status === 401, `expected 401 without token, got ${mcpUnauth.status}`);
      expect(
        'mcp.www-authenticate',
        (mcpUnauth.headers.get('www-authenticate') ?? '').toLowerCase().includes('bearer'),
        'expected WWW-Authenticate: Bearer',
      );

      if (options.mcpToken) {
        const auth = { authorization: `Bearer ${options.mcpToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
        const init = await fetchJson(`${base}/api/mcp`, { method: 'POST', headers: auth, body: initializeBody }, timeoutMs);
        expect('mcp.auth.initialize', init.status === 200, `expected 200, got ${init.status}`);
        const initialized = rpcResult(init.body);
        expect('mcp.auth.initialize.result', initialized !== undefined, 'expected JSON-RPC result without error');
        const list = await fetchJson(
          `${base}/api/mcp`,
          { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) },
          timeoutMs,
        );
        expect('mcp.auth.tools', list.status === 200, `expected 200, got ${list.status}`);
        const tools = rpcResult(list.body);
        expect('mcp.auth.tools.result', tools !== undefined && Array.isArray(tools.tools), 'expected JSON-RPC result with tools array and no error');

        const capabilities = initialized?.capabilities;
        const extensions = isRecord(capabilities) ? capabilities.extensions : undefined;
        if (isRecord(extensions) && 'io.modelcontextprotocol/skills' in extensions) {
          const index = await fetchJson(
            `${base}/api/mcp`,
            { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'skill://index.json' } }) },
            timeoutMs,
          );
          expect('mcp.auth.skills', index.status === 200, `expected 200, got ${index.status}`);
          const contents = rpcResult(index.body)?.contents;
          expect(
            'mcp.auth.skills.result',
            Array.isArray(contents) && contents.some((content: unknown) => isRecord(content) && content.uri === 'skill://index.json' && typeof content.text === 'string'),
            'expected JSON-RPC result with readable skill://index.json contents and no error',
          );
        }
      }
    } catch (error) {
      failures.push({ check: 'http', message: error instanceof Error ? error.message : String(error) });
    }

    const ok = failures.length === 0;
    return {
      name: 'http',
      ok,
      detail: ok ? undefined : `${failures.length} failure(s)`,
      output: [...notes, ...failures.map((failure) => `FAIL ${failure.check}: ${failure.message}`)].join('\n'),
      durationMs: Date.now() - started,
    } satisfies CheckResult;
  };
}
