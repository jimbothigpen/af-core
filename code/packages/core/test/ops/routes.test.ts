import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildCoreRoutes, createOpenApiDocument } from '../../src/ops/index.js';

describe('coreRoutes and OpenAPI canonical path merging', () => {
  it('includes apiKeys and audit route groups with configurable paths and oidcLogin return_to', () => {
    const routes = buildCoreRoutes({
      apiKeysBasePath: '/custom/keys',
      auditPath: '/custom/audit',
    });

    const paths = routes.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain('GET /custom/keys');
    expect(paths).toContain('POST /custom/keys');
    expect(paths).toContain('DELETE /custom/keys/{id}');
    expect(paths).toContain('GET /custom/audit');

    const oidcLogin = routes.find((r) => r.operationId === 'oidcLogin');
    expect(oidcLogin).toBeDefined();
    expect(oidcLogin?.query).toBeDefined();
  });

  it('deduplicates core routes against service routes with different parameter names', () => {
    const doc = createOpenApiDocument({
      title: 'Test Service',
      version: '1.0.0',
      includeCoreRoutes: true,
      routes: [
        {
          method: 'PATCH',
          path: '/api/auth/local-users/{userId}',
          operationId: 'customUpdateUser',
          params: z.object({ userId: z.string() }),
          responses: { 200: { description: 'OK' } },
        },
      ],
    });

    expect(doc.paths['/api/auth/local-users/{userId}']?.patch?.operationId).toBe('customUpdateUser');
    expect(doc.paths['/api/auth/local-users/{id}']?.patch).toBeUndefined();
    expect(doc.paths['/api/keys']?.get?.operationId).toBe('listApiKeys');
    expect(doc.paths['/api/keys/{id}']?.delete?.operationId).toBe('revokeApiKey');
    expect(doc.paths['/api/audit']?.get?.operationId).toBe('listAudit');
  });

  it('documents API key list pagination like the handler', () => {
    const doc = createOpenApiDocument({ title: 'Test Service', version: '1.0.0', includeCoreRoutes: true });
    const operation = doc.paths['/api/keys']?.get;
    const query = (operation?.parameters ?? []).filter((parameter) => parameter.in === 'query').map((parameter) => parameter.name);
    expect(query).toEqual(expect.arrayContaining(['limit', 'cursor']));
    const schema = operation?.responses['200']?.content?.['application/json']?.schema as { properties?: Record<string, unknown> };
    expect(schema.properties).toHaveProperty('items');
    expect(schema.properties).toHaveProperty('nextCursor');
  });

  it('documents capabilities events/mcpProtocolVersions, MCP 400/404, local users 503, and revokeApiKey 405', () => {
    const routes = buildCoreRoutes();
    const byId = new Map(routes.map((route) => [route.operationId, route]));

    const capabilities = byId.get('getCapabilities');
    expect(capabilities).toBeDefined();
    const capResponse = capabilities?.responses?.[200];
    const capSchema = capResponse && 'schema' in capResponse ? capResponse.schema : undefined;
    expect(capSchema).toBeInstanceOf(z.ZodType);
    const parsed = (capSchema as z.ZodType).safeParse({
      service: 'test-svc',
      version: '1.0.0',
      runtimeFlags: { uiEnabled: true },
      scopes: ['read'],
      mcpTools: [],
      events: [{ name: 'task.created', description: 'Task created', scopes: ['tasks:read'] }],
      mcpProtocolVersions: ['2025-03-26'],
      config: { schema: {}, uiHints: {} },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const data = parsed.data as Record<string, unknown>;
      expect(data.events).toEqual([
        { name: 'task.created', description: 'Task created', scopes: ['tasks:read'] },
      ]);
      expect(data.mcpProtocolVersions).toEqual(['2025-03-26']);
    }

    const doc = createOpenApiDocument({
      title: 'Test Service',
      version: '1.0.0',
      includeCoreRoutes: true,
    });
    const capJsonSchema = (
      doc.paths['/api/capabilities']?.get?.responses?.['200'] as {
        content?: { 'application/json'?: { schema?: { properties?: Record<string, unknown> } } };
      }
    )?.content?.['application/json']?.schema;
    expect(capJsonSchema?.properties).toHaveProperty('events');
    expect(capJsonSchema?.properties).toHaveProperty('mcpProtocolVersions');

    const mcp = byId.get('invokeMcp');
    expect(Object.keys(mcp?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '404', '405', '413', '429', '503']),
    );

    for (const opId of [
      'listLocalUsers',
      'createLocalUser',
      'changeOwnPassword',
      'updateLocalUser',
      'resetLocalUserPassword',
    ]) {
      expect(byId.get(opId)?.responses).toHaveProperty('503');
    }

    const revokeKey = byId.get('revokeApiKey');
    expect(revokeKey?.responses).toHaveProperty('405');
    expect(revokeKey?.responses).toHaveProperty('409');
    const query = revokeKey?.query as z.ZodType;
    expect(query.safeParse({ permanent: 'true' }).success).toBe(true);
    expect(query.safeParse({ permanent: 'yes' }).success).toBe(false);
  });
});
