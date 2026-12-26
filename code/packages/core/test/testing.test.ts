import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeAfKeys, fakeOidcProvider, temporaryDb } from '@agent-fabric/core/testing';
import { createAfKeysClient, createOidcClient } from '../src/auth/index.js';

describe('published testing helpers', () => {
  it('signs in through the real OIDC client with tenant and group checks', async () => {
    const provider = fakeOidcProvider();
    const client = createOidcClient({ ...provider, env: {}, allowedGroups: ['staff'], roleMapping: { staff: 'admin' } });
    const request = await client.createAuthorizationUrl();
    const code = provider.issueCode({ nonce: request.nonce, codeChallenge: request.codeChallenge, claims: { sub: 'alice', tenant_id: 'tenant-a', groups: ['staff'] } });
    const identity = await client.exchangeAndVerify({ code, codeVerifier: request.codeVerifier, nonce: request.nonce });
    expect(identity.subject).toBe('alice');
    expect(identity.tenantId).toBe('tenant-a');
    expect(identity.roles).toEqual(['admin']);
    await expect(client.exchangeCode({ code, codeVerifier: request.codeVerifier })).rejects.toThrow();
    const denied = provider.issueCode({ claims: { sub: 'outsider', groups: ['other'] } });
    await expect(client.exchangeAndVerify({ code: denied, codeVerifier: request.codeVerifier })).rejects.toThrow('allowed group');
    const bound = provider.issueCode({ codeChallenge: request.codeChallenge });
    await expect(client.exchangeCode({ code: bound, codeVerifier: 'wrong' })).rejects.toThrow();
  });

  it('introspects central keys and rejects revoked, unknown and unauthenticated requests', async () => {
    const fake = fakeAfKeys();
    const client = createAfKeysClient({ ...fake, ttlMs: 0 });
    const key = fake.issueKey({ subject: 'service-a', tenantId: 'tenant-a', scopes: ['read'] });
    expect(await client.introspect(key)).toMatchObject({ active: true, subject: 'service-a', tenantId: 'tenant-a', scopes: ['read'] });
    expect((await client.introspect('af_live_unknown')).active).toBe(false);
    fake.revokeKey(key);
    expect((await client.introspect(key, { force: true })).active).toBe(false);
    const unauthorized = createAfKeysClient({ ...fake, introspectToken: 'wrong' });
    expect((await unauthorized.introspect(key)).status).toBe('unavailable');
  });

  it.for(['sqlite', 'postgres'] as const)('isolates and cleans migrated %s databases', async (backend, context) => {
    if (backend === 'postgres' && !process.env.TEST_DATABASE_URL?.trim()) context.skip();
    const first = await temporaryDb(backend);
    const second = await temporaryDb(backend);
    try {
      if (first.client.backend === 'sqlite' && second.client.backend === 'sqlite') {
        first.client.sqlite.exec('CREATE TABLE service_data (value text); INSERT INTO service_data VALUES (\'one\')');
        expect(second.client.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'service_data'").all()).toEqual([]);
        expect(first.client.sqlite.prepare('SELECT count(*) AS count FROM users').get()).toEqual({ count: 0 });
      } else if (first.client.backend === 'postgres' && second.client.backend === 'postgres') {
        await first.client.pool.query('CREATE TABLE service_data (value text)');
        expect((await second.client.pool.query("SELECT to_regclass('service_data') AS name")).rows[0].name).toBeNull();
        expect((await first.client.pool.query('SELECT count(*) FROM users')).rows[0].count).toBe('0');
      } else {
        throw new Error('Wrong database backend');
      }
    } finally {
      await first.cleanup();
      await second.cleanup();
    }
    await first.cleanup();
  });

  it('supports alias-free service imports in node:test and vitest', () => {
    const serviceDirectory = resolve('../../template');
    const directory = mkdtempSync(join(serviceDirectory, '.af-service-test-'));
    const smoke = `import assert from 'node:assert/strict';
import { fakeOidcProvider, fakeAfKeys, temporaryDb } from '@agent-fabric/core/testing';
const provider = fakeOidcProvider();
assert.equal(typeof provider.fetch, 'function');
assert.match(fakeAfKeys().issueKey({}), /^af_live_/);
const db = await temporaryDb('sqlite');
await db.cleanup();`;
    try {
      execFileSync(process.execPath, ['--input-type=module', '-e', `import { test } from 'node:test'; test('service helpers', async () => { ${smoke.replace(/^import .*;\n/gm, '')} });\nimport assert from 'node:assert/strict';\nimport { fakeOidcProvider, fakeAfKeys, temporaryDb } from '@agent-fabric/core/testing';`], { cwd: serviceDirectory, stdio: 'pipe' });
      const testFile = join(directory, 'service.test.mjs');
      writeFileSync(testFile, `import { it } from '${resolve('../../node_modules/vitest/dist/index.js')}';\nimport assert from 'node:assert/strict';\nimport { fakeOidcProvider, fakeAfKeys, temporaryDb } from '@agent-fabric/core/testing';\nit('service helpers', async () => { ${smoke.replace(/^import .*;\n/gm, '')} });`);
      const config = join(directory, 'vitest.config.mjs');
      writeFileSync(config, `export default { test: { include: [${JSON.stringify(testFile)}] } };`);
      execFileSync(process.execPath, [resolve('../../node_modules/vitest/vitest.mjs'), 'run', '--config', config], { cwd: serviceDirectory, stdio: 'pipe' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('temporaryDb accepts custom migrations option', async () => {
    const { apiKeysMigrations, coreMigrations } = await import('../src/db/index.js');
    const db = await temporaryDb('sqlite', { migrations: [...coreMigrations, ...apiKeysMigrations] });
    try {
      const row = (db.client as { sqlite: { prepare: (s: string) => { get: () => unknown } } }).sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='api_keys'")
        .get();
      expect(row).toEqual({ name: 'api_keys' });
    } finally {
      await db.cleanup();
    }
  });
});
