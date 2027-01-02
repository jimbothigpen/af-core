import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { coreMigrations, mcpServersMigrations } from '../../src/db/index.js';
import { createMcpServerRegistry } from '../../src/mcp/index.js';
import { temporaryDb, type TemporaryDb } from '../../src/testing/db.js';
import { getTestDatabaseUrl } from '../pg/helpers.js';

const ENV = { APP_ENCRYPTION_KEY: 'k'.repeat(48) };

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(`createMcpServerRegistry (${backend})`, () => {
    let db: TemporaryDb;

    beforeEach(async () => {
      db = await temporaryDb(backend, {
        databaseUrl: getTestDatabaseUrl(),
        migrations: [...coreMigrations, ...mcpServersMigrations],
      });
    });

    afterEach(() => db.cleanup());

    it('returns [] when no servers are saved', async () => {
      const registry = createMcpServerRegistry(db.client, { env: ENV, egress: 'private' });
      expect(await registry.tenantIds()).toEqual([]);
    });

    it('returns distinct tenant ids sorted across tenants', async () => {
      const registry = createMcpServerRegistry(db.client, { env: ENV, egress: 'private' });
      const base = {
        url: 'https://mcp.example.com/sse',
        scope: 'global_optional' as const,
        ownerSubject: null,
        enabled: true,
        defaultEnabled: true,
        authHeaderName: 'Authorization',
        encryptedAuthHeaderValue: null,
        allowedTools: [],
        allowedGroups: [],
        timeoutMs: 5000,
      };
      await registry.insert({ ...base, tenantId: 'tenant-b', name: 'b1' });
      await registry.insert({ ...base, tenantId: 'tenant-a', name: 'a1' });
      await registry.insert({ ...base, tenantId: 'tenant-b', name: 'b2' });

      expect(await registry.tenantIds()).toEqual(['tenant-a', 'tenant-b']);
    });
  });
}
