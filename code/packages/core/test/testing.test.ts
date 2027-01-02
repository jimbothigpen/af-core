import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fakeAfKeys, fakeOidcProvider, listenFakeOidcProvider, temporaryDb } from '@agent-fabric/core/testing';
import { createAfKeysClient, createOidcClient } from '../src/auth/index.js';
import { createDbClient } from '../src/db/index.js';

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
    const denied = provider.issueCode({ codeChallenge: request.codeChallenge, claims: { sub: 'outsider', groups: ['other'] } });
    await expect(client.exchangeAndVerify({ code: denied, codeVerifier: request.codeVerifier })).rejects.toThrow('allowed group');
    const bound = provider.issueCode({ codeChallenge: request.codeChallenge });
    await expect(client.exchangeCode({ code: bound, codeVerifier: 'wrong' })).rejects.toThrow();
    const wrongRedirect = provider.issueCode({ codeChallenge: request.codeChallenge });
    await expect(
      client.exchangeCode({ code: wrongRedirect, codeVerifier: request.codeVerifier, redirectUri: 'https://other.example.test/callback' }),
    ).rejects.toThrow();
  });

  it('enforces PKCE S256 on authorize and optional clientSecret on token', async () => {
    const provider = fakeOidcProvider();
    expect(() => provider.issueCode({} as never)).toThrow();
    expect(() => provider.issueCode({ codeChallenge: 'abc', codeChallengeMethod: 'plain' } as never)).toThrow();

    const missingChallenge = await provider.fetch(
      `${provider.issuer}/authorize?response_type=code&client_id=${encodeURIComponent(provider.clientId)}&redirect_uri=${encodeURIComponent(provider.redirectUri)}&code_challenge_method=S256`,
    );
    expect(missingChallenge.status).toBe(400);

    const plainChallenge = await provider.fetch(
      `${provider.issuer}/authorize?response_type=code&client_id=${encodeURIComponent(provider.clientId)}&redirect_uri=${encodeURIComponent(provider.redirectUri)}&code_challenge=abc&code_challenge_method=plain`,
    );
    expect(plainChallenge.status).toBe(400);

    const confidential = fakeOidcProvider({ clientSecret: 'top-secret' });
    const publicClient = createOidcClient({
      issuer: confidential.issuer,
      clientId: confidential.clientId,
      redirectUri: confidential.redirectUri,
      fetch: confidential.fetch,
      env: {},
    });
    const req1 = await publicClient.createAuthorizationUrl();
    const authRes = await confidential.fetch(req1.url);
    expect(authRes.status).toBe(302);
    const code1 = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    await expect(publicClient.exchangeCode({ code: code1, codeVerifier: req1.codeVerifier })).rejects.toThrow('401');

    const wrongSecretClient = createOidcClient({ ...confidential, clientSecret: 'wrong', env: {} });
    const req2 = await wrongSecretClient.createAuthorizationUrl();
    const code2 = confidential.issueCode({ nonce: req2.nonce, codeChallenge: req2.codeChallenge });
    await expect(wrongSecretClient.exchangeCode({ code: code2, codeVerifier: req2.codeVerifier })).rejects.toThrow('401');

    const basicClient = createOidcClient({ ...confidential, env: {} });
    const req3 = await basicClient.createAuthorizationUrl();
    const code3 = confidential.issueCode({ nonce: req3.nonce, codeChallenge: req3.codeChallenge });
    const basicIdentity = await basicClient.exchangeAndVerify({ code: code3, codeVerifier: req3.codeVerifier, nonce: req3.nonce });
    expect(basicIdentity.subject).toBe('user-1');

    const postClient = createOidcClient({ ...confidential, tokenAuthMethod: 'client_secret_post', env: {} });
    const req4 = await postClient.createAuthorizationUrl();
    const code4 = confidential.issueCode({ nonce: req4.nonce, codeChallenge: req4.codeChallenge });
    const postIdentity = await postClient.exchangeAndVerify({ code: code4, codeVerifier: req4.codeVerifier, nonce: req4.nonce });
    expect(postIdentity.subject).toBe('user-1');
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

    const fixed = fakeAfKeys({ now: () => new Date('2026-01-01T00:00:00.000Z') });
    const expiredKey = fixed.issueKey({ expiresAt: '2026-01-01T00:00:00.000Z' });
    const futureKey = fixed.issueKey({ expiresAt: '2026-01-01T00:00:01.000Z' });
    const introspectRaw = async (token: string) => {
      const res = await fixed.fetch(`${fixed.url}/api/keys/introspect`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fixed.introspectToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      return res.json() as Promise<{ active: boolean }>;
    };
    expect((await introspectRaw(expiredKey)).active).toBe(false);
    expect((await introspectRaw(futureKey)).active).toBe(true);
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

  it('keeps a temporary SQLite file that can be reopened and opened twice', async () => {
    const temporary = await temporaryDb('sqlite', { file: true });
    const path = temporary.path!;
    try {
      const first = temporary.client;
      if (first.backend !== 'sqlite') throw new Error('Wrong database backend');
      expect(first.path).toBe(path);
      expect(existsSync(path)).toBe(true);
      expect(temporary.dataDir).toBeUndefined();
      first.sqlite.exec("CREATE TABLE service_data (value text); INSERT INTO service_data VALUES ('one')");

      const second = await createDbClient({ backend: 'sqlite', sqlitePath: path, env: {} });
      if (second.backend !== 'sqlite') throw new Error('Wrong database backend');
      try {
        expect(second.sqlite.prepare('SELECT value FROM service_data').all()).toEqual([{ value: 'one' }]);
        second.sqlite.exec("INSERT INTO service_data VALUES ('two')");
        expect(first.sqlite.prepare('SELECT count(*) AS count FROM service_data').get()).toEqual({ count: 2 });
      } finally {
        await second.close();
      }

      await first.close();
      const reopened = await createDbClient({ backend: 'sqlite', sqlitePath: path, env: {} });
      if (reopened.backend !== 'sqlite') throw new Error('Wrong database backend');
      try {
        expect(reopened.sqlite.prepare('SELECT count(*) AS count FROM service_data').get()).toEqual({ count: 2 });
      } finally {
        await reopened.close();
      }
    } finally {
      await temporary.cleanup();
    }
    expect(existsSync(dirname(path))).toBe(false);
    await temporary.cleanup();
  });

  it('closes an open client and removes the directory on cleanup', async () => {
    const temporary = await temporaryDb('sqlite', { file: true });
    const directory = dirname(temporary.path!);
    await temporary.cleanup();
    if (temporary.client.backend !== 'sqlite') throw new Error('Wrong database backend');
    expect(temporary.client.sqlite.open).toBe(false);
    expect(existsSync(directory)).toBe(false);
  });

  it('places the SQLite file where DATA_DIR puts it by default', async () => {
    const temporary = await temporaryDb('sqlite', { file: true, dataDir: true });
    const dataDir = temporary.dataDir!;
    try {
      const service = await createDbClient({ env: { DATA_DIR: dataDir } });
      if (service.backend !== 'sqlite') throw new Error('Wrong database backend');
      try {
        expect(service.path).toBe(temporary.path);
        expect(service.sqlite.prepare('SELECT count(*) AS count FROM users').get()).toEqual({ count: 0 });
      } finally {
        await service.close();
      }
    } finally {
      await temporary.cleanup();
    }
    expect(existsSync(dataDir)).toBe(false);
  });

  it('creates no file without the file option', async () => {
    const temporary = await temporaryDb('sqlite');
    try {
      if (temporary.client.backend !== 'sqlite') throw new Error('Wrong database backend');
      expect(temporary.client.path).toBe(':memory:');
      expect(temporary.path).toBeUndefined();
      expect(temporary.dataDir).toBeUndefined();
    } finally {
      await temporary.cleanup();
    }
  });

  it('rejects file options that cannot apply', async () => {
    await expect(temporaryDb('sqlite', { dataDir: true })).rejects.toThrow('requires file');
    await expect(temporaryDb('postgres', { file: true })).rejects.toThrow('sqlite');
  });

  it('removes the temporary directory when a migration fails', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'af-testing-'));
    vi.stubEnv('TMPDIR', parent);
    try {
      const failing = { id: 'failing', sqlite: ['NOT SQL'], pg: ['NOT SQL'] };
      await expect(temporaryDb('sqlite', { file: true, migrations: [failing] })).rejects.toThrow();
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('serves fakeOidcProvider over real HTTP for discovery and code exchange', async () => {
    const server = await listenFakeOidcProvider();
    try {
      expect(server.port).toBeGreaterThan(0);
      expect(server.issuer).toBe(`http://127.0.0.1:${server.port}`);

      const discoveryRes = await fetch(`${server.issuer}/.well-known/openid-configuration`);
      expect(discoveryRes.status).toBe(200);
      const discovery = (await discoveryRes.json()) as { issuer: string };
      expect(discovery.issuer).toBe(server.issuer);

      const client = createOidcClient({
        issuer: server.issuer,
        clientId: server.clientId,
        redirectUri: server.redirectUri,
        env: {},
      });
      const request = await client.createAuthorizationUrl();
      const code = server.issueCode({
        nonce: request.nonce,
        codeChallenge: request.codeChallenge,
        claims: { sub: 'alice' },
      });
      const identity = await client.exchangeAndVerify({
        code,
        codeVerifier: request.codeVerifier,
        nonce: request.nonce,
      });
      expect(identity.subject).toBe('alice');
      expect(server.requests.map((r) => `${r.method} ${r.path}`)).toEqual(
        expect.arrayContaining([
          'GET /.well-known/openid-configuration',
          'POST /token',
          'GET /jwks',
        ]),
      );
    } finally {
      await server.close();
    }
  });

  it('lets handle return a redirect without following and fall through on undefined', async () => {
    const server = await listenFakeOidcProvider({
      handle: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/redirect-me') {
          return Response.redirect('https://app.example.test/done', 302);
        }
        if (url.pathname === '/echo' && req.method === 'POST') {
          return new Response(await req.text(), { status: 200 });
        }
        return undefined;
      },
    });
    try {
      const redirectRes = await fetch(`${server.issuer}/redirect-me`, { redirect: 'manual' });
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get('location')).toBe('https://app.example.test/done');

      const echoRes = await fetch(`${server.issuer}/echo`, { method: 'POST', body: 'hello-body' });
      expect(echoRes.status).toBe(200);
      expect(await echoRes.text()).toBe('hello-body');

      const discoveryRes = await fetch(`${server.issuer}/.well-known/openid-configuration`);
      expect(discoveryRes.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('accepts redirects to 127.0.0.2 when host is 0.0.0.0', async () => {
    const server = await listenFakeOidcProvider({
      host: '0.0.0.0',
      handle: (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/start') {
          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.2:${url.port}/landed` },
          });
        }
        if (url.pathname === '/landed') {
          return new Response('landed', { status: 200 });
        }
        return undefined;
      },
    });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/start`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('landed');
      expect(server.requests).toEqual([
        { method: 'GET', host: `127.0.0.1:${server.port}`, path: '/start' },
        { method: 'GET', host: `127.0.0.2:${server.port}`, path: '/landed' },
      ]);
    } finally {
      await server.close();
    }
  });

  it('answers 500 without leaking error text when handle throws and closes cleanly', async () => {
    const server = await listenFakeOidcProvider({
      handle: () => {
        throw new Error('internal-secret-boom');
      },
    });
    const issuer = server.issuer;
    try {
      const res = await fetch(`${issuer}/.well-known/openid-configuration`);
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain('internal-secret-boom');
      expect(server.requests).toHaveLength(1);
    } finally {
      await server.close();
    }
    await expect(fetch(`${issuer}/.well-known/openid-configuration`)).rejects.toThrow();
  });
});
