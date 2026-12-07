import { describe, expect, it } from 'vitest';
import { DELETE, GET, PATCH, PUT } from '../src/app/api/mcp/route';

describe('/api/mcp method handlers', () => {
  for (const [method, handler] of [
    ['GET', GET],
    ['DELETE', DELETE],
    ['PUT', PUT],
    ['PATCH', PATCH],
  ] as const) {
    it(`${method} answers 405 with Allow: POST`, async () => {
      const response = handler();
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
      expect(await response.json()).toEqual({ error: 'method_not_allowed' });
    });
  }
});