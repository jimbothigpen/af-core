/**
 * af-task f0242874: an MCP authenticator can reject with a non-401 status so an
 * unavailable introspector yields 503 + Retry-After instead of 401 (which MCP
 * clients treat as "needs auth" and never retry).
 */
import { describe, expect, it } from 'vitest';
import { createLazyMcpGatewayHandler, createMcpHandler, type McpAuthenticate } from '../../src/mcp/server.js';

const ENDPOINT = 'http://localhost/api/mcp';

function ping(): Request {
  return new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer x' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
}

function handlers(authenticate: McpAuthenticate) {
  return {
    direct: createMcpHandler({ name: 'af-test', version: '1.0.0', authenticate, tools: [] }),
    lazy: createLazyMcpGatewayHandler({
      name: 'af-test',
      version: '1.0.0',
      authenticate,
      catalog: () => [],
      dispatch: () => null,
    }),
  };
}

describe('MCP authenticator rejections (f0242874)', () => {
  for (const kind of ['direct', 'lazy'] as const) {
    it(`${kind}: answers 503 + Retry-After without a Bearer challenge when introspection is unavailable`, async () => {
      const handler = handlers(() => ({
        reject: { status: 503, code: 'introspection_unavailable', message: 'API key introspection is temporarily unavailable', retryAfter: 5 },
      }))[kind];
      const response = await handler(ping());
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('5');
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({
        error: 'introspection_unavailable',
        message: 'API key introspection is temporarily unavailable',
      });
    });

    it(`${kind}: answers 429 + Retry-After for a throttled rejection`, async () => {
      const handler = handlers(() => ({ reject: { status: 429, code: 'rate_limited', message: 'slow down', retryAfter: 9 } }))[kind];
      const response = await handler(ping());
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('9');
    });

    it(`${kind}: sends a default Retry-After of 1 for 429 and 503 rejections without retryAfter`, async () => {
      for (const status of [429, 503]) {
        const handler = handlers(() => ({ reject: { status } }))[kind];
        const response = await handler(ping());
        expect(response.status).toBe(status);
        expect(response.headers.get('retry-after')).toBe('1');
      }
    });

    it(`${kind}: answers 403 for a kill-switch rejection`, async () => {
      const handler = handlers(() => ({ reject: { status: 403, code: 'kill_switch', message: 'disabled' } }))[kind];
      const response = await handler(ping());
      expect(response.status).toBe(403);
      expect(response.headers.get('www-authenticate')).toBeNull();
    });

    it(`${kind}: keeps the standard 401 Bearer challenge for a 401 rejection`, async () => {
      const handler = handlers(() => ({ reject: { status: 401, code: 'revoked', message: 'revoked' } }))[kind];
      const response = await handler(ping());
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      await expect(response.json()).resolves.toMatchObject({ error: 'unauthorized' });
    });

    it(`${kind}: treats an out-of-range rejection status as 401 (fail closed)`, async () => {
      const handler = handlers(() => ({ reject: { status: 200 } }))[kind];
      const response = await handler(ping());
      expect(response.status).toBe(401);
    });
  }
});
