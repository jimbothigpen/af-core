import { describe, expect, it } from 'vitest';
import { createCatchAllRoute } from '../../src/auth/index.js';

describe('createCatchAllRoute', () => {
  it('serves every HTTP method a Next.js catch-all route exports with one handler', async () => {
    const route = createCatchAllRoute(async (request) => new Response(request.method));
    expect(Object.keys(route).sort()).toEqual(['DELETE', 'GET', 'PATCH', 'POST', 'PUT']);
    for (const [method, handler] of Object.entries(route)) {
      const response = await handler(new Request('http://localhost/x', { method }));
      expect(await response.text()).toBe(method);
    }
  });

  it('passes only the request, so the Next.js route context cannot fill a second parameter', async () => {
    const seen: unknown[][] = [];
    const route = createCatchAllRoute(async (...args: unknown[]) => {
      seen.push(args);
      return new Response(null, { status: 204 });
    });
    const request = new Request('http://localhost/x');
    await (route.GET as (...args: unknown[]) => Promise<Response>)(request, { params: {} });
    expect(seen).toEqual([[request]]);
  });
});
