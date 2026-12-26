import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type ConfigUiHint,
  buildCapabilitiesPayload,
  coreErrorSchema,
  coreRoutes,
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
          apiKey: { label: 'API Key', widgetHint: 'secret', secret: true, sensitive: true },
          maxRetries: { label: 'Max Retries', widgetHint: 'number', section: 'Execution' },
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
          apiKey: { label: 'API Key', widgetHint: 'secret', secret: true, sensitive: true },
          maxRetries: { label: 'Max Retries', widgetHint: 'number', section: 'Execution' },
        },
      },
    });
    expect(JSON.stringify(payload)).not.toContain('handler');
  });

  it('supports suite-standard ConfigUiHint fields (section, widgetHint, secret, options, restartRequired)', () => {
    const hint: ConfigUiHint = {
      section: 'Inference',
      widgetHint: 'select',
      secret: false,
      options: ['fast', 'accurate'],
      restartRequired: true,
    };
    const payload = buildCapabilitiesPayload({
      service: 'af-test',
      version: '1.0.0',
      config: {
        schema: z.object({ mode: z.enum(['fast', 'accurate']) }),
        uiHints: { mode: hint },
      },
    });
    expect(payload.config.uiHints.mode).toEqual(hint);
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

  it('hoists recursive Zod $defs and self-refs into components.schemas with valid internal refs', () => {
    const Node: z.ZodTypeAny = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    const Comment: z.ZodTypeAny = z.object({
      body: z.string(),
      get replies() {
        return z.array(Comment);
      },
    });

    interface MutualA {
      a: string;
      b?: MutualB;
    }
    interface MutualB {
      b: number;
      a?: MutualA;
    }
    const MutualA: z.ZodType<MutualA> = z.lazy(() =>
      z.object({
        a: z.string(),
        b: MutualB.optional(),
      }),
    );
    const MutualB: z.ZodType<MutualB> = z.lazy(() =>
      z.object({
        b: z.number(),
        a: MutualA.optional(),
      }),
    );

    const doc = createOpenApiDocument({
      title: 'Recursive API',
      version: '1.0.0',
      components: {
        schemas: {
          ExplicitNode: Node,
          LegacyDraft: {
            type: 'object',
            properties: {
              leaf: { $ref: '#/definitions/LeafValue' },
              $defs: { type: 'string' },
            },
            definitions: {
              LeafValue: { type: 'string', minLength: 1 },
            },
          },
        },
      },
      routes: [
        {
          method: 'get',
          path: '/api/tree',
          responses: {
            200: z.object({ tree: Node }),
          },
        },
        {
          method: 'post',
          path: '/api/tree/direct',
          requestBody: Node,
          responses: {
            200: z.object({ tree: Node }),
          },
        },
        {
          method: 'post',
          path: '/api/comments',
          requestBody: z.object({ comment: Comment }),
          responses: {
            200: z.object({ root: MutualA }),
          },
        },
      ],
    });

    const componentSchemas = doc.components?.schemas ?? {};
    expect(Object.keys(componentSchemas).length).toBeGreaterThanOrEqual(4);
    expect(componentSchemas.ExplicitNode).toBeDefined();
    expect(componentSchemas.LeafValue).toEqual({ type: 'string', minLength: 1 });
    expect((componentSchemas.LegacyDraft?.properties as Record<string, unknown>)?.$defs).toEqual({ type: 'string' });
    expect(componentSchemas.LegacyDraft?.definitions).toBeUndefined();

    // Every $ref anywhere in the document must resolve in #/components/schemas/<name>
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"([^"]*)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith('#/components/schemas/')).toBe(true);
      expect(ref).not.toContain('#/$defs/');
      expect(ref).not.toContain('#/definitions/');
      const targetName = ref.slice('#/components/schemas/'.length).split('/')[0]!;
      expect(componentSchemas[targetName]).toBeDefined();
    }

    // Inline schemas must not contain leftover $defs or definitions keywords (only property named $defs in LegacyDraft)
    expect(doc.paths['/api/tree']?.get?.responses['200']?.content?.['application/json']?.schema.$defs).toBeUndefined();
    expect(doc.paths['/api/comments']?.post?.requestBody?.content?.['application/json']?.schema.$defs).toBeUndefined();

    // Distinct recursive schemas (Node vs Comment) must not overwrite each other
    const treeSchemaRef = (
      doc.paths['/api/tree']?.get?.responses['200']?.content?.['application/json']?.schema.properties as Record<
        string,
        { $ref?: string }
      >
    ).tree?.$ref;
    const commentSchemaRef = (
      doc.paths['/api/comments']?.post?.requestBody?.content?.['application/json']?.schema.properties as Record<
        string,
        { $ref?: string }
      >
    ).comment?.$ref;
    expect(treeSchemaRef).toBeDefined();
    expect(commentSchemaRef).toBeDefined();
    expect(treeSchemaRef).not.toBe(commentSchemaRef);
  });

  it('includes coreRoutes once with the service cookie name and real HTTP methods', async () => {
    expect(coreRoutes.length).toBeGreaterThanOrEqual(17);
    expect(zodToOpenApi(coreErrorSchema)).toMatchObject({
      type: 'object',
      properties: {
        error: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['error'],
    });

    const handler = createOpenApiHandler({
      service: 'af-task',
      version: '1.2.3',
      includeCoreRoutes: true,
      routes: [
        {
          method: 'GET',
          path: '/api/tasks',
          responses: { 200: z.object({ items: z.array(z.string()) }) },
        },
      ],
    });

    const res = handler();
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      openapi: string;
      paths: Record<string, Record<string, { parameters?: unknown[]; responses?: Record<string, unknown> }>>;
      components?: { securitySchemes?: Record<string, { type?: string; in?: string; name?: string }> };
    };

    expect(doc.openapi).toBe('3.1.0');
    expect(doc.components?.securitySchemes?.cookieAuth).toMatchObject({
      type: 'apiKey',
      in: 'cookie',
      name: 'af_task_session',
    });

    const expectedCoreOps: Array<[string, string]> = [
      ['/api/health', 'get'],
      ['/api/ready', 'get'],
      ['/api/capabilities', 'get'],
      ['/api/mcp', 'post'],
      ['/.well-known/oauth-protected-resource', 'get'],
      ['/api/auth/capabilities', 'get'],
      ['/api/auth/login', 'post'],
      ['/api/auth/session', 'get'],
      ['/api/auth/logout', 'post'],
      ['/api/auth/oidc/login', 'get'],
      ['/api/auth/oidc/callback', 'get'],
      ['/api/auth/oidc/logout', 'post'],
      ['/api/auth/local-users', 'get'],
      ['/api/auth/local-users', 'post'],
      ['/api/auth/local-users/password', 'post'],
      ['/api/auth/local-users/{id}', 'patch'],
      ['/api/auth/local-users/{id}/reset-password', 'post'],
    ];

    for (const [path, method] of expectedCoreOps) {
      expect(doc.paths[path]?.[method]).toBeDefined();
    }
    expect(doc.paths['/api/tasks']?.get).toBeDefined();
    expect(doc.paths['/api/auth/login']?.post?.responses?.['401']).toBeDefined();
    expect(doc.paths['/api/auth/local-users/{id}']?.patch?.parameters).toMatchObject([
      { name: 'id', in: 'path', required: true },
    ]);

    const customCookieHandler = createOpenApiHandler({
      service: 'af-task',
      version: '1.2.3',
      includeCoreRoutes: true,
      coreRouteOptions: { cookieName: 'custom_sid' },
    });
    const customDoc = (await customCookieHandler().json()) as {
      components?: { securitySchemes?: Record<string, { name?: string }> };
    };
    expect(customDoc.components?.securitySchemes?.cookieAuth?.name).toBe('custom_sid');
  });

  it('converts tuple items and boolean exclusiveMinimum/Maximum to OpenAPI 3.1 and refuses other old schema forms', () => {
    const doc = createOpenApiDocument({
      service: 'af-test',
      version: '1.0.0',
      routes: [
        {
          method: 'POST',
          path: '/api/legacy-ok',
          requestBody: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              pair: {
                type: 'array',
                items: [{ type: 'string' }, { type: 'number' }],
                additionalItems: false,
              },
              coords: {
                type: 'array',
                items: [{ type: 'number' }, { type: 'number' }],
              },
              positive: {
                type: 'number',
                minimum: 0,
                exclusiveMinimum: true,
              },
              inclusive: {
                type: 'number',
                minimum: 1,
                exclusiveMinimum: false,
              },
              boundedMax: {
                type: 'number',
                maximum: 100,
                exclusiveMaximum: true,
              },
            },
          },
          responses: { 200: { description: 'OK' } },
        },
      ],
    });

    const props = doc.paths['/api/legacy-ok']?.post?.requestBody?.content?.['application/json']?.schema
      ?.properties as Record<string, Record<string, unknown>>;

    expect(props.id).toEqual({ type: 'string' });
    expect(props.pair).toEqual({
      type: 'array',
      prefixItems: [{ type: 'string' }, { type: 'number' }],
      items: false,
    });
    expect(props.coords).toEqual({
      type: 'array',
      prefixItems: [{ type: 'number' }, { type: 'number' }],
    });
    expect(props.positive).toEqual({
      type: 'number',
      exclusiveMinimum: 0,
    });
    expect(props.inclusive).toEqual({
      type: 'number',
      minimum: 1,
    });
    expect(props.boundedMax).toEqual({
      type: 'number',
      exclusiveMaximum: 100,
    });

    for (const badSchema of [
      { type: 'string', nullable: true },
      { type: 'object', properties: { a: { type: 'string' } }, dependencies: { a: ['b'] } },
      { type: 'array', items: { type: 'string' }, additionalItems: false },
      { type: 'number', exclusiveMinimum: true },
      { id: 'http://example.com/draft4', type: 'object' },
    ]) {
      expect(() =>
        createOpenApiDocument({
          service: 'af-test',
          version: '1.0.0',
          routes: [
            {
              method: 'POST',
              path: '/api/legacy-bad',
              requestBody: badSchema,
            },
          ],
        }),
      ).toThrow();
    }
  });
});
