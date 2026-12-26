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
});
