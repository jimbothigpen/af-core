import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildCapabilitiesPayload,
  createCapabilitiesHandler,
  createOpenApiDocument,
  createOpenApiHandler,
  zodToOpenApi,
} from '../../src/ops/index.js';
import type { McpToolDefinition } from '../../src/mcp/index.js';

describe('zodToOpenApi', () => {
  it('converts Zod schemas to Draft 2020-12 JSON Schema without top-level $schema', () => {
    const schema = z.object({
      id: z.string().min(1),
      mode: z.enum(['fast', 'deep']).optional(),
      tags: z.array(z.string()).default([]),
    }).strict();

    const converted = zodToOpenApi(schema);
    expect(converted.$schema).toBeUndefined();
    expect(converted.type).toBe('object');
    expect(converted.additionalProperties).toBe(false);
    expect(converted.required).toEqual(['id']);
    expect(converted.properties).toMatchObject({
      id: { type: 'string', minLength: 1 },
      mode: { type: 'string', enum: ['fast', 'deep'] },
      tags: { type: 'array', items: { type: 'string' }, default: [] },
    });
  });
});

describe('buildCapabilitiesPayload & createCapabilitiesHandler', () => {
  it('derives runtimeFlags.uiEnabled from env when omitted and formats config + mcpTools', async () => {
    const configSchema = z.object({
      serviceMode: z.enum(['local', 'cluster']),
      maxRetries: z.number().int().min(0).default(3),
      apiKey: z.string().optional(),
    });

    const tool: McpToolDefinition = {
      name: 'search_docs',
      description: 'Search indexed documents',
      inputSchema: z.object({ query: z.string() }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false },
      scopes: ['docs:read'],
      handler: () => ({ hits: [] }),
    };

    const payload = buildCapabilitiesPayload({
      service: 'af-rsch',
      version: '1.2.3',
      env: { UI_ENABLED: 'false', OIDC_ENABLED: 'true' },
      runtimeFlags: { localLoginEnabled: false },
      scopes: ['docs:read', { name: 'docs:write', description: 'Mutate documents' }],
      mcpTools: [tool],
      config: {
        schema: configSchema,
        uiHints: {
          apiKey: { label: 'API Key', widget: 'secret', secret: true, sensitive: true },
          maxRetries: { label: 'Max Retries', widget: 'number', group: 'Execution' },
        },
      },
    });

    expect(payload).toEqual({
      service: 'af-rsch',
      version: '1.2.3',
      runtimeFlags: {
        uiEnabled: false,
        oidcEnabled: true,
        mcpEnabled: true,
        localLoginEnabled: false,
      },
      scopes: ['docs:read', { name: 'docs:write', description: 'Mutate documents' }],
      mcpTools: [
        {
          name: 'search_docs',
          description: 'Search indexed documents',
          scopes: ['docs:read'],
          annotations: { readOnlyHint: true, destructiveHint: false },
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
            additionalProperties: false,
          },
        },
      ],
      config: {
        schema: {
          type: 'object',
          properties: {
            serviceMode: { type: 'string', enum: ['local', 'cluster'] },
            maxRetries: { type: 'integer', minimum: 0, maximum: 9007199254740991, default: 3 },
            apiKey: { type: 'string' },
          },
          required: ['serviceMode'],
        },
        uiHints: {
          apiKey: { label: 'API Key', widget: 'secret', secret: true, sensitive: true },
          maxRetries: { label: 'Max Retries', widget: 'number', group: 'Execution' },
        },
      },
    });
    expect(JSON.stringify(payload)).not.toContain('handler');
  });

  it('serves 200 JSON with cache-control: no-store and dynamic UI_ENABLED state', async () => {
    const env: NodeJS.ProcessEnv = { UI_ENABLED: 'true' };
    const handler = createCapabilitiesHandler({ service: 'af-wiki', version: '0.5.0', env });

    const res1 = handler();
    expect(res1.status).toBe(200);
    expect(res1.headers.get('content-type')).toContain('application/json');
    expect(res1.headers.get('cache-control')).toBe('no-store');
    await expect(res1.json()).resolves.toMatchObject({
      service: 'af-wiki',
      version: '0.5.0',
      runtimeFlags: { uiEnabled: true, oidcEnabled: false, mcpEnabled: true },
      scopes: [],
      mcpTools: [],
      config: { schema: { type: 'object', properties: {} }, uiHints: {} },
    });

    env.UI_ENABLED = 'false';
    const res2 = handler();
    await expect(res2.json()).resolves.toMatchObject({
      runtimeFlags: { uiEnabled: false },
    });
  });
});

describe('createOpenApiDocument & createOpenApiHandler', () => {
  it('builds OpenAPI 3.1.0 docs with Zod and raw JSON Schema routes and auto-fills path params', () => {
    const doc = createOpenApiDocument({
      title: 'af-task API',
      version: '0.4.0',
      description: 'Self-describing task API',
      servers: [{ url: 'https://tasks.example.test' }],
      routes: [
        {
          method: 'GET',
          path: '/api/projects/{projectId}/tasks/{taskId}',
          operationId: 'getTask',
          summary: 'Fetch one task',
          tags: ['tasks'],
          params: z.object({
            projectId: z.string().describe('Project UUID'),
            taskId: z.string().describe('Task UUID'),
          }),
          query: z.object({
            includeEvents: z.boolean().optional(),
            limit: z.number().int().min(1),
          }),
          responses: {
            200: {
              description: 'Task details',
              schema: z.object({ id: z.string(), title: z.string() }),
            },
            404: {
              description: 'Missing task',
              schema: {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                type: 'object',
                properties: { error: { type: 'string' } },
              },
            },
          },
        },
        {
          method: 'POST',
          path: '/api/projects/{projectId}/tasks',
          parameters: [
            {
              name: 'projectId',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          requestBody: z.object({ title: z.string().min(1) }),
          responses: {
            201: z.object({ id: z.string() }),
          },
        },
      ],
    });

    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info).toEqual({
      title: 'af-task API',
      version: '0.4.0',
      description: 'Self-describing task API',
    });

    const getOp = doc.paths['/api/projects/{projectId}/tasks/{taskId}']?.get;
    expect(getOp).toBeDefined();
    expect(getOp?.parameters).toEqual([
      {
        name: 'projectId',
        in: 'path',
        required: true,
        description: 'Project UUID',
        schema: { type: 'string', description: 'Project UUID' },
      },
      {
        name: 'taskId',
        in: 'path',
        required: true,
        description: 'Task UUID',
        schema: { type: 'string', description: 'Task UUID' },
      },
      {
        name: 'includeEvents',
        in: 'query',
        required: false,
        schema: { type: 'boolean' },
      },
      {
        name: 'limit',
        in: 'query',
        required: true,
        schema: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
      },
    ]);
    expect(getOp?.responses['200']).toEqual({
      description: 'Task details',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: { id: { type: 'string' }, title: { type: 'string' } },
            required: ['id', 'title'],
          },
        },
      },
    });
    expect(getOp?.responses['404']?.content?.['application/json']?.schema.$schema).toBeUndefined();

    const postOp = doc.paths['/api/projects/{projectId}/tasks']?.post;
    expect(postOp?.requestBody).toEqual({
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: { title: { type: 'string', minLength: 1 } },
            required: ['title'],
          },
        },
      },
    });
  });

  it('throws when a {param} template has no matching required path parameter', () => {
    expect(() =>
      createOpenApiDocument({
        service: 'af-test',
        version: '1.0.0',
        routes: [
          {
            method: 'GET',
            path: '/api/items/{itemId}',
          },
        ],
      }),
    ).toThrow(/itemId/);

    expect(() =>
      createOpenApiDocument({
        service: 'af-test',
        version: '1.0.0',
        routes: [
          {
            method: 'GET',
            path: '/api/projects/{projectId}/items/{itemId}',
            params: z.object({ projectId: z.string() }),
          },
        ],
      }),
    ).toThrow(/itemId/);

    expect(() =>
      createOpenApiDocument({
        service: 'af-test',
        version: '1.0.0',
        routes: [
          {
            method: 'GET',
            path: '/api/items/{itemId}',
            parameters: [{ name: 'itemId', in: 'path', required: false, schema: { type: 'string' } }],
          },
        ],
      }),
    ).toThrow(/required: true/);
  });

  it('throws on duplicate routes or malformed path templates', () => {
    expect(() =>
      createOpenApiDocument({
        service: 'af-test',
        version: '1.0.0',
        routes: [
          { method: 'GET', path: '/api/health' },
          { method: 'get', path: '/api/health' },
        ],
      }),
    ).toThrow(/Duplicate OpenAPI route/);

    expect(() =>
      createOpenApiDocument({
        service: 'af-test',
        version: '1.0.0',
        routes: [{ method: 'GET', path: '/api/items/{}' }],
      }),
    ).toThrow(/empty parameter/);
  });

  it('serves /api/openapi.json over HTTP with 200 and cache-control: no-store', async () => {
    const openapiHandler = createOpenApiHandler({
      service: 'af-mmry',
      version: '0.2.0',
      routes: [
        {
          method: 'GET',
          path: '/api/memories/{id}',
          params: z.object({ id: z.string() }),
          responses: { 200: z.object({ id: z.string(), content: z.string() }) },
        },
      ],
    });
    const capabilitiesHandler = createCapabilitiesHandler({
      service: 'af-mmry',
      version: '0.2.0',
      env: { UI_ENABLED: 'false' },
    });

    const server = http.createServer(async (req, res) => {
      const pathname = new URL(`http://127.0.0.1${req.url ?? '/'}`).pathname;
      const response =
        pathname === '/api/openapi.json'
          ? openapiHandler()
          : pathname === '/api/capabilities'
            ? capabilitiesHandler()
            : new Response('Not Found', { status: 404 });
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

      const specRes = await fetch(`${base}/api/openapi.json`);
      expect(specRes.status).toBe(200);
      expect(specRes.headers.get('cache-control')).toBe('no-store');
      expect(specRes.headers.get('content-type')).toContain('application/json');
      const spec = (await specRes.json()) as { openapi: string; paths: Record<string, unknown> };
      expect(spec.openapi).toBe('3.1.0');
      expect(spec.paths['/api/memories/{id}']).toBeDefined();

      const capRes = await fetch(`${base}/api/capabilities`);
      expect(capRes.status).toBe(200);
      expect(capRes.headers.get('cache-control')).toBe('no-store');
      const caps = (await capRes.json()) as { runtimeFlags: { uiEnabled: boolean } };
      expect(caps.runtimeFlags.uiEnabled).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
