import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createOpenApiDocument, createRouteTable, defineRoute, PublicError } from '../../src/ops/index.js';

const url = (path: string) => `http://service.test${path}`;
const post = (path: string, body: string, contentType = 'application/json') =>
  new Request(url(path), { method: 'POST', headers: { 'content-type': contentType }, body });

const table = createRouteTable([
  defineRoute({
    method: 'get',
    path: '/items/{id}',
    operationId: 'getItem',
    handler: ({ params }) => Response.json({ route: 'byId', id: params.id }),
  }),
  defineRoute({
    method: 'get',
    path: '/items/latest',
    handler: () => Response.json({ route: 'latest' }),
  }),
  defineRoute({
    method: 'GET',
    path: '/items',
    query: z.object({ limit: z.coerce.number().int().max(100).default(10), tag: z.array(z.string()).optional() }),
    handler: ({ query }) => Response.json(query),
  }),
  defineRoute({
    method: 'post',
    path: '/items',
    body: z.object({ name: z.string().min(1) }),
    responses: { 201: z.object({ name: z.string() }) },
    handler: ({ body }) => Response.json(body, { status: 201 }),
  }),
  defineRoute({
    method: 'delete',
    path: '/orgs/{org}/items/{id}',
    params: z.object({ id: z.coerce.number().int() }),
    handler: ({ params }) => Response.json(params),
  }),
  defineRoute({
    method: 'get',
    path: '/fail/{kind}',
    handler: ({ params }) => {
      if (params.kind === 'public') throw new PublicError(409, 'conflict', 'Already there');
      throw new Error('secret detail');
    },
  }),
]);

const call = async (request: Request) => {
  const response = await table.handle(request);
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, response };
};
const get = (path: string) => call(new Request(url(path)));

describe('createRouteTable routing', () => {
  it('matches a path parameter and percent-decodes it', async () => {
    expect((await get('/items/a%20b%2Fc')).body).toEqual({ route: 'byId', id: 'a b/c' });
  });

  it('prefers a literal segment over a parameter, whatever the order', async () => {
    expect((await get('/items/latest')).body).toEqual({ route: 'latest' });
  });

  it('answers 404 for an unknown path, a trailing slash and an empty parameter', async () => {
    for (const path of ['/nope', '/items/', '/items/1/extra', '/orgs//items/1']) {
      const result = await get(path);
      expect(result.status, path).toBe(404);
      expect(result.body.error, path).toBe('not_found');
    }
  });

  it('answers 405 with Allow when the path exists under other methods', async () => {
    const result = await call(new Request(url('/items'), { method: 'PUT' }));
    expect(result.status).toBe(405);
    expect(result.body.error).toBe('method_not_allowed');
    expect(result.response.headers.get('allow')).toBe('GET, POST');
  });

  it('answers 400 for a malformed percent escape', async () => {
    const result = await get('/items/%E0%A4%A');
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_request');
  });

  it('passes public errors through and hides other errors', async () => {
    expect(await get('/fail/public')).toMatchObject({ status: 409, body: { error: 'conflict' } });
    const hidden = await get('/fail/other');
    expect(hidden.status).toBe(500);
    expect(JSON.stringify(hidden.body)).not.toContain('secret detail');
  });

  it('rejects duplicate routes and partial parameter segments', () => {
    const handler = () => new Response();
    expect(() =>
      createRouteTable([
        defineRoute({ method: 'get', path: '/a/{x}', handler }),
        defineRoute({ method: 'GET', path: '/a/{y}', handler }),
      ]),
    ).toThrow(/Duplicate/);
    expect(() => createRouteTable([defineRoute({ method: 'get', path: '/a/{x}.json', handler })])).toThrow(/segment/);
  });
});

describe('createRouteTable validation', () => {
  it('hands parsed query values to the handler, with arrays for array fields', async () => {
    expect((await get('/items?limit=5&tag=a')).body).toEqual({ limit: 5, tag: ['a'] });
    expect((await get('/items?tag=a&tag=b')).body).toEqual({ limit: 10, tag: ['a', 'b'] });
  });

  it('answers 400 naming the invalid query field', async () => {
    const result = await get('/items?limit=500');
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: 'invalid_request', message: 'Invalid query parameters: limit' });
  });

  it('answers 400 for a repeated scalar query field', async () => {
    expect((await get('/items?limit=1&limit=2')).status).toBe(400);
  });

  it('parses a valid body', async () => {
    expect(await call(post('/items', '{"name":"x"}'))).toMatchObject({ status: 201, body: { name: 'x' } });
  });

  it('answers 400 for an invalid or unparsable body and 415 for another content type', async () => {
    expect(await call(post('/items', '{"name":""}'))).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    expect(await call(post('/items', '{'))).toMatchObject({ status: 400, body: { error: 'invalid_json' } });
    expect((await call(post('/items', 'name=x', 'text/plain'))).status).toBe(415);
  });

  it('validates path parameters and keeps those outside the schema', async () => {
    const ok = await call(new Request(url('/orgs/acme/items/7'), { method: 'DELETE' }));
    expect(ok.body).toEqual({ org: 'acme', id: 7 });
    const bad = await call(new Request(url('/orgs/acme/items/x'), { method: 'DELETE' }));
    expect(bad).toMatchObject({ status: 400, body: { message: 'Invalid path parameters: id' } });
  });
});

describe('createRouteTable openApiRoutes', () => {
  it('builds an OpenAPI document from the same table', () => {
    const document = createOpenApiDocument({ routes: table.openApiRoutes });
    expect(document.paths['/items/{id}']!.get!.operationId).toBe('getItem');
    expect(document.paths['/items/{id}']!.get!.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
    ]);
    expect(document.paths['/items']!.get!.parameters!.map((p) => [p.name, p.in])).toEqual([
      ['limit', 'query'],
      ['tag', 'query'],
    ]);
    expect(document.paths['/items']!.post!.requestBody!.content['application/json']!.schema).toMatchObject({
      required: ['name'],
    });
    expect(Object.keys(document.paths['/items']!.post!.responses)).toEqual(['201']);
    expect(
      document.paths['/orgs/{org}/items/{id}']!.delete!.parameters!.map((p) => p.name).sort(),
    ).toEqual(['id', 'org']);
  });

  it('leaves no handler or body keys on the OpenAPI routes', () => {
    for (const route of table.openApiRoutes) {
      expect(route).not.toHaveProperty('handler');
      expect(route).not.toHaveProperty('body');
    }
  });
});
