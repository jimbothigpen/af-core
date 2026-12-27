import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { encryptSecret } from '../../src/config/crypto.js';
import {
  OpenBaoSecretStore,
  SecretStoreError,
  SecretStoreProtocolError,
  createSecretStore,
  isOpenBaoConfigured,
  resolveOpenBaoConfig,
} from '../../src/secrets/index.js';

const dir = mkdtempSync(join(tmpdir(), 'af-core-secrets-bao-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(payload));
}

function testStore(fetchImpl: typeof fetch): OpenBaoSecretStore {
  return new OpenBaoSecretStore({
    addr: 'https://vault.example.test', token: 'test-token', mount: 'secret',
    approleMount: 'approle', allowInsecureHttp: false, timeoutMs: 2000, fetchImpl,
  });
}

describe('OpenBao checked envelopes and shared list contract', () => {
  it('decrypts enc:v2 with the shared key ring', async () => {
    const encryptionOptions = { env: {}, keys: [{ id: 'current', key: 'ab'.repeat(32) }], writeFormat: 'enc:v2' as const };
    const store = new OpenBaoSecretStore({
      addr: 'https://vault.example.test', token: 'test-token', mount: 'secret',
      approleMount: 'approle', allowInsecureHttp: false, timeoutMs: 2000, encryptionOptions,
    });
    const encrypted = encryptSecret('secret-value', encryptionOptions);
    expect(encrypted).toMatch(/^enc:v2:/);
    expect(await store.resolveRef(encrypted)).toBe('secret-value');
  });

  it.each(['enc:v1', 'enc:v2'] as const)('fails closed for %s without a key', async (writeFormat) => {
    const encrypted = encryptSecret('secret-value', {
      env: {}, keys: [{ id: 'current', key: 'ab'.repeat(32) }], writeFormat,
    });
    const store = new OpenBaoSecretStore({
      addr: 'https://vault.example.test', token: 'test-token', mount: 'secret',
      approleMount: 'approle', allowInsecureHttp: false, timeoutMs: 2000,
      encryptionOptions: { env: {} },
    });
    await expect(store.resolveRef(encrypted)).rejects.toMatchObject({
      code: 'invalid_config', message: 'Failed to decrypt encrypted secret value',
    });
  });

  it.each(['enc:v1:truncated', 'enc:v2:k1:bad'])(
    'fails closed for malformed %s prefix',
    async (malformed) => {
      const store = new OpenBaoSecretStore({
        addr: 'https://vault.example.test', token: 'test-token', mount: 'secret',
        approleMount: 'approle', allowInsecureHttp: false, timeoutMs: 2000,
        encryptionOptions: { env: {}, keys: [{ id: 'k1', key: 'ab'.repeat(32) }] },
      });
      await expect(store.resolveRef(malformed)).rejects.toThrow(SecretStoreError);
      await expect(store.resolveRef(malformed)).rejects.toMatchObject({
        code: 'invalid_config',
      });
    },
  );

  it('omits one damaged record of three and logs only its name once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = testStore(async (input) => {
        const url = new URL(String(input));
        if (url.searchParams.has('list')) return Response.json({ data: { keys: ['alpha', 'broken', 'omega'] } });
        if (url.pathname.endsWith('/broken')) return Response.json({ data: { data: 'private-broken-content' } });
        return Response.json({ data: { data: { value: 'private-good-content' }, metadata: { version: 1 } } });
      });
      expect(await store.list()).toEqual(['alpha', 'omega']);
      expect(warn).toHaveBeenCalledExactlyOnceWith('OpenBao list skipped damaged record: broken');
    } finally {
      warn.mockRestore();
    }
  });

  it('reads all records with at most eight concurrent reads', async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `key-${i}`);
    let active = 0;
    let peak = 0;
    const store = testStore(async (input) => {
      if (new URL(String(input)).searchParams.has('list')) return Response.json({ data: { keys } });
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return Response.json({ data: { data: { value: 'v' }, metadata: { version: 1 } } });
    });
    expect(await store.list()).toEqual([...keys].sort());
    expect(peak).toBe(8);
  });

  it.each(['', '{}', 'null', '[]', '{bad', '{"data":{"data":{}}}',
    '{"data":{"data":{},"metadata":{"version":0}}}'])('rejects malformed read %s without writing', async (body) => {
    let writes = 0;
    const store = testStore(async (_input, init) => {
      if (init?.method === 'POST') writes++;
      return new Response(body, { status: 200 });
    });
    await expect(store.get('app')).rejects.toBeInstanceOf(SecretStoreProtocolError);
    await expect(store.getRecord('app')).rejects.toBeInstanceOf(SecretStoreProtocolError);
    await expect(store.set('bao:secret/app#a', 'v')).rejects.toBeInstanceOf(SecretStoreProtocolError);
    expect(writes).toBe(0);
  });

  it('exposes record version and requires explicit replacement', async () => {
    const calls: unknown[] = [];
    const store = testStore(async (_input, init) => {
      if (init?.method === 'POST') {
        calls.push(JSON.parse(String(init.body)));
        return Response.json({ data: { version: 4 } });
      }
      return Response.json({ data: { data: { a: '1' }, metadata: { version: 3 } } });
    });
    expect(await store.getRecordWithVersion('app')).toEqual({ data: { a: '1' }, version: 3 });
    await expect(store.setRecord('app', { b: '2' })).rejects.toMatchObject({ code: 'invalid_config' });
    await store.setRecord('app', { b: '2' }, { replace: true });
    expect(calls).toEqual([{ data: { b: '2' } }]);
  });

  it('rejects malformed write, list, login and delete successes', async () => {
    const store = testStore(async () => Response.json({}));
    await expect(store.setRecord('app', {}, { replace: true })).rejects.toBeInstanceOf(SecretStoreProtocolError);
    await expect(store.list()).rejects.toBeInstanceOf(SecretStoreProtocolError);
    await expect(store.delete('app')).rejects.toBeInstanceOf(SecretStoreProtocolError);
    const login = new OpenBaoSecretStore({
      addr: 'https://vault.example.test', roleId: 'role', secretId: 'secret', mount: 'secret',
      approleMount: 'approle', allowInsecureHttp: false, timeoutMs: 2000,
      fetchImpl: async () => Response.json({}),
    });
    await expect(login.get('app')).rejects.toBeInstanceOf(SecretStoreProtocolError);
  });

  it('soft deletes latest or selected versions and destroys only explicitly', async () => {
    const calls: unknown[] = [];
    const store = testStore(async (input, init) => {
      calls.push([new URL(String(input)).pathname, init?.method, init?.body]);
      return new Response(null, { status: 204 });
    });
    await store.delete('app');
    await store.deleteVersions('app', [1, 3]);
    await store.destroyAll('app');
    expect(calls).toEqual([
      ['/v1/secret/data/app', 'DELETE', undefined],
      ['/v1/secret/delete/app', 'POST', JSON.stringify({ versions: [1, 3] })],
      ['/v1/secret/metadata/app', 'DELETE', undefined],
    ]);
    await expect(store.deleteVersions('app', [0])).rejects.toMatchObject({ code: 'invalid_config' });
    expect(calls).toHaveLength(3);
  });

  it('destroy deletes the metadata path and treats a missing key as no fault', async () => {
    const calls: Array<[string, string | undefined]> = [];
    const store = testStore(async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      calls.push([pathname, init?.method]);
      if (pathname.endsWith('/missing')) {
        return new Response(JSON.stringify({ errors: [] }), { status: 404 });
      }
      return new Response(null, { status: 204 });
    });

    await store.destroy('app');
    await store.destroy('bao:custom/db/creds');
    await expect(store.destroy('missing')).resolves.toBeUndefined();

    expect(calls).toEqual([
      ['/v1/secret/metadata/app', 'DELETE'],
      ['/v1/custom/metadata/db/creds', 'DELETE'],
      ['/v1/secret/metadata/missing', 'DELETE'],
    ]);
  });

  it('matches core-212 full sorted recursive literal-prefix list cases and hides deleted keys', async () => {
    const keys = ['z/last', 'app/redis/url', 'app/db/pass', 'app/db/host',
      'app_other/key', 'pct%key/a', 'pctXkey/b'];
    const store = testStore(async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.has('list')) {
        const prefix = decodeURIComponent(url.pathname.split('/metadata')[1]?.replace(/^\//, '') ?? '');
        const relative = keys.filter(k => k.startsWith(prefix ? `${prefix}/` : ''))
          .map(k => k.slice(prefix ? prefix.length + 1 : 0));
        const children = [...new Set(relative.map(k => k.includes('/') ? `${k.split('/')[0]}/` : k))];
        return Response.json({ data: { keys: children } });
      }
      if (url.pathname.endsWith('/app/db/pass')) return new Response('{}', { status: 404 });
      return Response.json({ data: { data: { value: 'v' }, metadata: { version: 1 } } });
    });
    const visible = keys.filter(k => k !== 'app/db/pass').sort();
    expect(await store.list()).toEqual(visible);
    expect(await store.list('app/')).toEqual(['app/db/host', 'app/redis/url']);
    expect(await store.list('app/db/')).toEqual(['app/db/host']);
    expect(await store.list('pct%')).toEqual(['pct%key/a']);
    expect(await store.list('missing/')).toEqual([]);
  });
});

describe('resolveOpenBaoConfig', () => {
  it('returns null when OPENBAO_ADDR is unset or blank', () => {
    expect(resolveOpenBaoConfig({})).toBeNull();
    expect(resolveOpenBaoConfig({ OPENBAO_ADDR: '   ' })).toBeNull();
    expect(isOpenBaoConfigured({})).toBe(false);
  });

  it('reads config from env and *_FILE with defaults', () => {
    const roleFile = join(dir, 'role_id');
    const secretFile = join(dir, 'secret_id');
    writeFileSync(roleFile, 'role-file-id\n', 'utf8');
    writeFileSync(secretFile, 'secret-file-id\n', 'utf8');

    const cfg = resolveOpenBaoConfig({
      OPENBAO_ADDR: 'https://vault.example.test:8200/',
      OPENBAO_ROLE_ID_FILE: roleFile,
      OPENBAO_SECRET_ID_FILE: secretFile,
      OPENBAO_NAMESPACE: 'tenant-a',
    });

    expect(cfg).toEqual({
      addr: 'https://vault.example.test:8200',
      roleId: 'role-file-id',
      secretId: 'secret-file-id',
      mount: 'secret',
      approleMount: 'approle',
      namespace: 'tenant-a',
      allowInsecureHttp: false,
      timeoutMs: 10_000,
    });
    expect(isOpenBaoConfigured({ OPENBAO_ADDR: 'https://vault.example.test:8200' })).toBe(true);
  });

  it('requires https for non-loopback hosts unless OPENBAO_ALLOW_INSECURE_HTTP=true', () => {
    expect(() =>
      resolveOpenBaoConfig({
        OPENBAO_ADDR: 'http://vault.example.test:8200',
        OPENBAO_TOKEN: 'bao-static-token',
      }),
    ).toThrow(SecretStoreError);

    expect(
      resolveOpenBaoConfig({
        OPENBAO_ADDR: 'http://vault.example.test:8200',
        OPENBAO_TOKEN: 'bao-static-token',
        OPENBAO_ALLOW_INSECURE_HTTP: 'true',
      }),
    ).toMatchObject({
      addr: 'http://vault.example.test:8200',
      allowInsecureHttp: true,
    });

    for (const loopback of [
      'http://127.0.0.1:8200',
      'http://localhost:8200',
      'http://[::1]:8200',
    ]) {
      expect(
        resolveOpenBaoConfig({
          OPENBAO_ADDR: loopback,
          OPENBAO_TOKEN: 'bao-static-token',
        }),
      ).toMatchObject({ addr: loopback });
    }
  });

  it('rejects embedded URL credentials, invalid schemes, bad timeouts, and missing auth', () => {
    const badConfigs: NodeJS.ProcessEnv[] = [
      {
        OPENBAO_ADDR: 'https://user:pass@vault.example.test:8200',
        OPENBAO_TOKEN: 'bao-token',
      },
      {
        OPENBAO_ADDR: 'ftp://vault.example.test:8200',
        OPENBAO_TOKEN: 'bao-token',
      },
      {
        OPENBAO_ADDR: 'not-a-url',
        OPENBAO_TOKEN: 'bao-token',
      },
      {
        OPENBAO_ADDR: 'https://vault.example.test:8200?foo=bar',
        OPENBAO_TOKEN: 'bao-token',
      },
      {
        OPENBAO_ADDR: 'https://vault.example.test:8200',
      },
      {
        OPENBAO_ADDR: 'https://vault.example.test:8200',
        OPENBAO_ROLE_ID: 'only-role',
      },
      {
        OPENBAO_ADDR: 'https://vault.example.test:8200',
        OPENBAO_SECRET_ID: 'only-secret',
      },
      {
        OPENBAO_ADDR: 'https://vault.example.test:8200',
        OPENBAO_TOKEN: 'bao-token',
        OPENBAO_TIMEOUT_MS: '0',
      },
      {
        OPENBAO_ADDR: 'https://vault.example.test:8200',
        OPENBAO_TOKEN: 'bao-token',
        OPENBAO_TIMEOUT_MS: '100ms',
      },
    ];

    for (const env of badConfigs) {
      expect(() => resolveOpenBaoConfig(env)).toThrow(SecretStoreError);
      try {
        resolveOpenBaoConfig(env);
      } catch (err) {
        expect((err as SecretStoreError).code).toBe('invalid_config');
      }
    }
  });
});

describe('OpenBaoSecretStore with local HTTP server', () => {
  it('lists from the prefix folder with a service-scoped policy', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seen.push(url.pathname);
      const match = /^\/v1\/secret\/(metadata|data)\/svc\/me(?:\/(.*))?$/.exec(url.pathname);
      if (!match) {
        sendJson(res, 403, { errors: ['permission denied'] });
        return;
      }
      const path = match[2] ?? '';
      if (match[1] === 'metadata') {
        sendJson(res, 200, { data: { keys: path === '' ? ['alpha', 'beta', 'nested/'] : ['alpha'] } });
      } else {
        sendJson(res, 200, { data: { data: { value: 'v' }, metadata: { version: 1 } } });
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const store = new OpenBaoSecretStore({
        addr: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        token: 'scoped-token', mount: 'secret', approleMount: 'approle',
        allowInsecureHttp: false, timeoutMs: 2000,
      });
      expect(await store.list('svc/me/')).toEqual(['svc/me/alpha', 'svc/me/beta', 'svc/me/nested/alpha']);
      expect(await store.list('svc/me/a')).toEqual(['svc/me/alpha']);
      expect(await store.list('bao:secret/svc/me/a')).toEqual(['svc/me/alpha']);
      expect(seen.every(path => /^\/v1\/secret\/(metadata|data)\/svc\/me(?:\/|$)/.test(path))).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('authenticates with AppRole and performs KV v2 CRUD, list, bao: refs, and healthCheck', async () => {
    const kv = new Map<string, Record<string, unknown>>();
    const activeTokens = new Set<string>();
    let loginCount = 0;
    let healthStatus = 200;
    const seenNamespaces: Array<string | undefined> = [];

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seenNamespaces.push(req.headers['x-vault-namespace'] as string | undefined);

      if (req.method === 'GET' && url.pathname === '/v1/sys/health') {
        sendJson(res, healthStatus, { initialized: true, sealed: healthStatus === 503 });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/auth/approle/login') {
        const body = JSON.parse(await readRequestBody(req)) as {
          role_id?: string;
          secret_id?: string;
        };
        if (body.role_id !== 'role-123' || body.secret_id !== 'secret-id-999') {
          sendJson(res, 403, { errors: ['invalid credentials'] });
          return;
        }
        loginCount += 1;
        const token = `bao-session-token-${loginCount}`;
        activeTokens.add(token);
        sendJson(res, 200, {
          auth: {
            client_token: token,
            lease_duration: 300,
            renewable: true,
          },
        });
        return;
      }

      const token = req.headers['x-vault-token'];
      if (typeof token !== 'string' || !activeTokens.has(token)) {
        sendJson(res, 403, { errors: ['permission denied'] });
        return;
      }

      const dataPrefix = '/v1/';
      if (url.pathname.startsWith(dataPrefix)) {
        const rest = url.pathname.slice(dataPrefix.length);
        const parts = rest.split('/');
        const mount = parts[0];
        const kind = parts[1];
        const keyPath = parts.slice(2).join('/');
        const fullKey = `${mount}/${keyPath}`;

        if (kind === 'data' && req.method === 'POST') {
          const body = JSON.parse(await readRequestBody(req)) as { data?: Record<string, unknown> };
          kv.set(fullKey, body.data ?? {});
          sendJson(res, 200, { data: { version: 1 } });
          return;
        }

        if (kind === 'data' && req.method === 'GET') {
          const record = kv.get(fullKey);
          if (!record) {
            sendJson(res, 404, { errors: [] });
            return;
          }
          sendJson(res, 200, { data: { data: record, metadata: { version: 1 } } });
          return;
        }

        if (kind === 'data' && req.method === 'DELETE') {
          if (!kv.has(fullKey)) {
            sendJson(res, 404, { errors: [] });
            return;
          }
          kv.delete(fullKey);
          res.statusCode = 204;
          res.end();
          return;
        }

        if (kind === 'metadata' && req.method === 'GET' && url.searchParams.get('list') === 'true') {
          const prefix = keyPath ? `${mount}/${keyPath}/` : `${mount}/`;
          const keys = Array.from(kv.keys())
            .filter((k) => k.startsWith(prefix))
            .map((k) => k.slice(prefix.length));
          if (keys.length === 0) {
            sendJson(res, 404, { errors: [] });
            return;
          }
          sendJson(res, 200, { data: { keys: keys.sort() } });
          return;
        }
      }

      sendJson(res, 404, { errors: ['unknown route'] });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const addr = `http://127.0.0.1:${port}`;

    try {
      const store = createSecretStore({
        env: {
          OPENBAO_ADDR: addr,
          OPENBAO_ROLE_ID: 'role-123',
          OPENBAO_SECRET_ID: 'secret-id-999',
          OPENBAO_NAMESPACE: 'corp-ns',
        },
      });
      expect(store.backend).toBe('openbao');
      expect(store).toBeInstanceOf(OpenBaoSecretStore);
      const baoStore = store as OpenBaoSecretStore;

      await baoStore.set('apps/api/key', 'api-secret-value');
      expect(await baoStore.get('apps/api/key')).toBe('api-secret-value');
      expect(await baoStore.get('missing/key')).toBeNull();

      await baoStore.setRecord('bao:custom/db/creds', {
        username: 'appuser',
        password: 'db-password-456',
      }, { replace: true });
      expect(await baoStore.getJson('bao:custom/db/creds')).toEqual({
        username: 'appuser',
        password: 'db-password-456',
      });
      expect(await baoStore.get('bao:custom/db/creds#password')).toBe('db-password-456');
      expect(await baoStore.resolveRef('bao:custom/db/creds#username')).toBe('appuser');
      expect(await baoStore.resolveRef('plain-text-value')).toBe('plain-text-value');

      await expect(baoStore.resolveRef('bao:custom/db/creds#missing')).rejects.toMatchObject({
        code: 'not_found',
      });

      expect(await baoStore.list('apps/')).toEqual(['apps/api/key']);
      expect(await baoStore.list('nonexistent/')).toEqual([]);

      await baoStore.delete('apps/api/key');
      await baoStore.delete('apps/api/key'); // idempotent 404
      expect(await baoStore.get('apps/api/key')).toBeNull();

      expect(loginCount).toBe(1);
      expect(seenNamespaces.every((ns) => ns === 'corp-ns')).toBe(true);

      expect(await baoStore.healthCheck()).toMatchObject({ ok: true, backend: 'openbao', status: 200 });
      healthStatus = 473;
      expect(await baoStore.healthCheck()).toMatchObject({ ok: true, backend: 'openbao', status: 473 });
      healthStatus = 503;
      expect(await baoStore.healthCheck()).toMatchObject({ ok: false, backend: 'openbao', status: 503 });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});

describe('OpenBaoSecretStore token lifecycle and security', () => {
  it('uses single-flight AppRole login, renews via renew-self, and falls back to re-login on 403', async () => {
    let nowMs = 1_000_000;
    let loginCalls = 0;
    let renewCalls = 0;
    let failNextRenew = false;
    const revokedTokens = new Set<string>();

    const fetchMock: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = (init?.headers ?? {}) as Record<string, string>;

      if (url.pathname === '/v1/auth/approle/login') {
        loginCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        const issuedToken = `tok-${loginCalls}`;
        return new Response(
          JSON.stringify({
            auth: {
              client_token: issuedToken,
              lease_duration: 120,
              renewable: true,
            },
          }),
          { status: 200 },
        );
      }

      if (url.pathname === '/v1/auth/token/renew-self') {
        renewCalls += 1;
        if (failNextRenew) {
          failNextRenew = false;
          return new Response(JSON.stringify({ errors: ['cannot renew'] }), { status: 403 });
        }
        return new Response(
          JSON.stringify({
            auth: {
              client_token: headers['X-Vault-Token'],
              lease_duration: 120,
              renewable: true,
            },
          }),
          { status: 200 },
        );
      }

      if (url.pathname === '/v1/secret/data/item') {
        const tok = headers['X-Vault-Token'];
        if (!tok || revokedTokens.has(tok)) {
          return new Response(JSON.stringify({ errors: ['revoked'] }), { status: 403 });
        }
        return new Response(
          JSON.stringify({ data: { data: { value: `val-for-${tok}` }, metadata: { version: 1 } } }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ errors: ['not found'] }), { status: 404 });
    };

    const store = new OpenBaoSecretStore({
      addr: 'https://vault.example.test:8200',
      roleId: 'role-concurrent',
      secretId: 'secret-id-never-leak',
      mount: 'secret',
      approleMount: 'approle',
      allowInsecureHttp: false,
      timeoutMs: 5_000,
      now: () => nowMs,
      renewMarginSeconds: 30,
      fetchImpl: fetchMock,
    });

    // Concurrent reads stampede protection: only 1 AppRole login call.
    const results = await Promise.all([
      store.get('item'),
      store.get('item'),
      store.get('item'),
      store.get('item'),
    ]);
    expect(results).toEqual(['val-for-tok-1', 'val-for-tok-1', 'val-for-tok-1', 'val-for-tok-1']);
    expect(loginCalls).toBe(1);
    expect(renewCalls).toBe(0);

    // Advance near expiry (100s elapsed out of 120s lease; 20s <= 30s margin) -> renew-self.
    nowMs += 100_000;
    const renewedResults = await Promise.all([store.get('item'), store.get('item')]);
    expect(renewedResults).toEqual(['val-for-tok-1', 'val-for-tok-1']);
    expect(loginCalls).toBe(1);
    expect(renewCalls).toBe(1);

    // Advance near expiry again, but renew-self fails with 403 -> falls back to AppRole re-login.
    failNextRenew = true;
    nowMs += 100_000;
    expect(await store.get('item')).toBe('val-for-tok-2');
    expect(loginCalls).toBe(2);
    expect(renewCalls).toBe(2);

    // Mid-lease server-side token revocation -> 403 triggers AppRole re-login + retry.
    revokedTokens.add('tok-2');
    expect(await store.get('item')).toBe('val-for-tok-3');
    expect(loginCalls).toBe(3);
  });

  it('rejects path traversal and never leaks secret_id, tokens, or secret values in errors', async () => {
    const secretId = 'super-secret-approle-id-value';
    const staticToken = 'super-secret-bao-token-value';
    const secretValue = 'super-secret-kv-payload';

    const failingFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/auth/approle/login') {
        return new Response(
          JSON.stringify({ errors: [`bad secret_id ${secretId}`] }),
          { status: 403 },
        );
      }
      return new Response(
        JSON.stringify({ errors: [`denied ${staticToken} ${secretValue}`] }),
        { status: 403 },
      );
    };

    const appRoleStore = new OpenBaoSecretStore({
      addr: 'https://vault.example.test:8200',
      roleId: 'role-a',
      secretId,
      mount: 'secret',
      approleMount: 'approle',
      allowInsecureHttp: false,
      timeoutMs: 5_000,
      fetchImpl: failingFetch,
    });

    await expect(appRoleStore.get('../sys/health')).rejects.toMatchObject({
      code: 'invalid_ref',
    });
    await expect(appRoleStore.resolveRef('bao:secret/../sys/health')).rejects.toMatchObject({
      code: 'invalid_ref',
    });

    try {
      await appRoleStore.get('app/key');
      expect.unreachable('expected auth_failed');
    } catch (err) {
      expect(err).toBeInstanceOf(SecretStoreError);
      expect((err as SecretStoreError).code).toBe('auth_failed');
      expect(String(err)).not.toContain(secretId);
      expect(String(err)).not.toContain(staticToken);
      expect(String(err)).not.toContain(secretValue);
    }

    const staticStore = new OpenBaoSecretStore({
      addr: 'https://vault.example.test:8200',
      token: staticToken,
      mount: 'secret',
      approleMount: 'approle',
      allowInsecureHttp: false,
      timeoutMs: 5_000,
      fetchImpl: failingFetch,
    });

    try {
      await staticStore.set('app/key', secretValue);
      expect.unreachable('expected auth_failed');
    } catch (err) {
      expect(err).toBeInstanceOf(SecretStoreError);
      expect((err as SecretStoreError).code).toBe('auth_failed');
      expect(String(err)).not.toContain(secretId);
      expect(String(err)).not.toContain(staticToken);
      expect(String(err)).not.toContain(secretValue);
    }
  });
});

describe('OpenBaoSecretStore audit remediations (CORE-002, CORE-007, CORE-008)', () => {
  it('merges #field writes with KV v2 CAS and preserves concurrent field updates (CORE-002)', async () => {
    interface StoredEntry {
      version: number;
      data: Record<string, unknown>;
    }
    const kv = new Map<string, StoredEntry>([
      ['secret/app', { version: 1, data: { a: '1', b: '2' } }],
    ]);
    const seenCas: Array<number | undefined> = [];

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/v1/secret/data/')) {
        const key = `secret/${url.pathname.slice('/v1/secret/data/'.length)}`;
        if (req.method === 'GET') {
          const entry = kv.get(key);
          if (!entry) {
            sendJson(res, 404, { errors: [] });
            return;
          }
          // Add slight async delay on concurrent reads so both readers observe the same version.
          await new Promise((r) => setTimeout(r, 15));
          sendJson(res, 200, {
            data: {
              data: entry.data,
              metadata: { version: entry.version },
            },
          });
          return;
        }
        if (req.method === 'POST') {
          const body = JSON.parse(await readRequestBody(req)) as {
            data?: Record<string, unknown>;
            options?: { cas?: number };
          };
          const current = kv.get(key);
          const currentVersion = current?.version ?? 0;
          seenCas.push(body.options?.cas);
          if (body.options?.cas !== undefined && body.options.cas !== currentVersion) {
            sendJson(res, 400, {
              errors: ['check-and-set parameter did not match the current version'],
            });
            return;
          }
          const nextVersion = currentVersion + 1;
          kv.set(key, { version: nextVersion, data: body.data ?? {} });
          sendJson(res, 200, { data: { version: nextVersion } });
          return;
        }
      }
      sendJson(res, 404, { errors: [] });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const addr = `http://127.0.0.1:${port}`;

    try {
      const store = new OpenBaoSecretStore({
        addr,
        token: 't-cas',
        mount: 'secret',
        approleMount: 'approle',
        allowInsecureHttp: false,
        timeoutMs: 2_000,
      });

      // P6: updating #b preserves existing field `a`.
      await store.set('bao:secret/app#b', 'new');
      expect(kv.get('secret/app')?.data).toEqual({ a: '1', b: 'new' });
      expect(kv.get('secret/app')?.version).toBe(2);

      // 404 secret creation via #field sends cas: 0.
      await store.set('bao:secret/fresh#first', 'v1');
      expect(kv.get('secret/fresh')?.data).toEqual({ first: 'v1' });
      expect(seenCas).toContain(0);

      // Concurrent two-field writes race on version 2; CAS retry preserves both fields.
      await Promise.all([
        store.set('app', '3'),
        store.set('bao:secret/app#d', '4'),
      ]);
      expect(kv.get('secret/app')?.data).toEqual({
        a: '1',
        b: 'new',
        value: '3',
        d: '4',
      });
      expect(kv.get('secret/app')?.version).toBe(4);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('bounds CAS conflict retries and surfaces request_failed on persistent 409', async () => {
    let writeAttempts = 0;
    const fetchMock: typeof fetch = async (_input, init) => {
      if (init?.method === 'GET') {
        return new Response(
          JSON.stringify({ data: { data: { a: '1' }, metadata: { version: 3 } } }),
          { status: 200 },
        );
      }
      writeAttempts += 1;
      return new Response(JSON.stringify({ errors: ['conflict'] }), { status: 409 });
    };

    const store = new OpenBaoSecretStore({
      addr: 'https://vault.example.test:8200',
      token: 't-cas-fail',
      mount: 'secret',
      approleMount: 'approle',
      allowInsecureHttp: false,
      timeoutMs: 2_000,
      fetchImpl: fetchMock,
    });

    await expect(store.set('bao:secret/app#b', '2')).rejects.toMatchObject({
      code: 'request_failed',
      status: 409,
    });
    expect(writeAttempts).toBe(5);
  });

  it('uses redirect: manual and rejects 3xx redirects without forwarding credentials (CORE-007)', async () => {
    const secondOriginSeen: Array<{ token: string | undefined; body: string }> = [];
    const redirectModes: Array<RequestRedirect | undefined> = [];

    const secondServer = createServer(async (req, res) => {
      const body = await readRequestBody(req);
      secondOriginSeen.push({
        token: req.headers['x-vault-token'] as string | undefined,
        body,
      });
      sendJson(res, 200, {
        auth: { client_token: 'x', lease_duration: 60 },
        data: { data: { value: 'v' } },
      });
    });

    await new Promise<void>((resolve) => secondServer.listen(0, '127.0.0.1', resolve));
    const secondPort = (secondServer.address() as AddressInfo).port;
    const secondAddr = `http://127.0.0.1:${secondPort}`;

    const redirectServer = createServer((req, res) => {
      res.writeHead(307, { location: `${secondAddr}${req.url ?? '/'}` });
      res.end();
    });

    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
    const redirectPort = (redirectServer.address() as AddressInfo).port;
    const redirectAddr = `http://127.0.0.1:${redirectPort}`;

    const wrappedFetch: typeof fetch = (input, init) => {
      redirectModes.push(init?.redirect);
      return fetch(input, init);
    };

    try {
      const tokenStore = new OpenBaoSecretStore({
        addr: redirectAddr,
        token: 't-proof',
        mount: 'secret',
        approleMount: 'approle',
        allowInsecureHttp: false,
        timeoutMs: 500,
        fetchImpl: wrappedFetch,
      });
      await expect(tokenStore.get('app')).rejects.toMatchObject({
        code: 'request_failed',
        status: 307,
      });

      const appRoleStore = new OpenBaoSecretStore({
        addr: redirectAddr,
        roleId: 'role-id',
        secretId: 'secret-id',
        mount: 'secret',
        approleMount: 'approle',
        allowInsecureHttp: false,
        timeoutMs: 500,
        fetchImpl: wrappedFetch,
      });
      await expect(appRoleStore.get('app')).rejects.toMatchObject({
        code: 'request_failed',
        status: 307,
      });

      expect(secondOriginSeen).toEqual([]);
      expect(redirectModes.length).toBeGreaterThanOrEqual(2);
      expect(redirectModes.every((mode) => mode === 'manual')).toBe(true);
    } finally {
      redirectServer.closeAllConnections();
      secondServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve, reject) =>
          redirectServer.close((err) => (err ? reject(err) : resolve())),
        ),
        new Promise<void>((resolve, reject) =>
          secondServer.close((err) => (err ? reject(err) : resolve())),
        ),
      ]);
    }
  });

  it('enforces timeout across stalled response bodies, caps body size, and recovers authPromise (CORE-008)', async () => {
    const stalledServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      // Intentionally leave body open and stalled.
    });
    await new Promise<void>((resolve) => stalledServer.listen(0, '127.0.0.1', resolve));
    const stalledPort = (stalledServer.address() as AddressInfo).port;
    const stalledAddr = `http://127.0.0.1:${stalledPort}`;

    const oversizedServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { data: { value: 'x'.repeat(2048) } } }));
    });
    await new Promise<void>((resolve) => oversizedServer.listen(0, '127.0.0.1', resolve));
    const oversizedPort = (oversizedServer.address() as AddressInfo).port;
    const oversizedAddr = `http://127.0.0.1:${oversizedPort}`;

    try {
      // P8: stalled body settles promptly at ~timeoutMs rather than hanging.
      const stalledStore = new OpenBaoSecretStore({
        addr: stalledAddr,
        token: 't-stall',
        mount: 'secret',
        approleMount: 'approle',
        allowInsecureHttp: false,
        timeoutMs: 250,
      });
      const started = Date.now();
      await expect(stalledStore.get('app')).rejects.toMatchObject({
        code: 'request_failed',
      });
      expect(Date.now() - started).toBeLessThan(1500);

      // Oversized response fails closed at maxResponseBytes (both chunked and content-length).
      const cappedStore = new OpenBaoSecretStore({
        addr: oversizedAddr,
        token: 't-cap',
        mount: 'secret',
        approleMount: 'approle',
        allowInsecureHttp: false,
        timeoutMs: 1000,
        maxResponseBytes: 512,
      });
      await expect(cappedStore.get('app')).rejects.toThrow(/exceeded 512 bytes/);

      const declaredOversizedStore = new OpenBaoSecretStore({
        addr: 'https://vault.example.test:8200',
        token: 't-cap-cl',
        mount: 'secret',
        approleMount: 'approle',
        allowInsecureHttp: false,
        timeoutMs: 1000,
        maxResponseBytes: 128,
        fetchImpl: async () =>
          new Response('{}', {
            status: 200,
            headers: { 'content-length': '2048' },
          }),
      });
      await expect(declaredOversizedStore.get('app')).rejects.toThrow(/exceeded 128 bytes/);

      // AppRole login failure/timeout clears authPromise so subsequent calls recover.
      let attempt = 0;
      const recoveringFetch: typeof fetch = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/auth/approle/login') {
          attempt += 1;
          if (attempt === 1) {
            // Return a stalled body stream on first login attempt.
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{'));
              },
            });
            return new Response(stream, { status: 200 });
          }
          return new Response(
            JSON.stringify({
              auth: { client_token: 'recovered-tok', lease_duration: 60, renewable: true },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: { data: { value: 'ok' }, metadata: { version: 1 } } }), { status: 200 });
      };

      const recoveryStore = new OpenBaoSecretStore({
        addr: 'https://vault.example.test:8200',
        roleId: 'role-recover',
        secretId: 'secret-recover',
        mount: 'secret',
        approleMount: 'approle',
        allowInsecureHttp: false,
        timeoutMs: 150,
        fetchImpl: recoveringFetch,
      });

      await expect(recoveryStore.get('app')).rejects.toMatchObject({
        code: 'request_failed',
      });
      expect(await recoveryStore.get('app')).toBe('ok');
      expect(attempt).toBe(2);
    } finally {
      stalledServer.closeAllConnections();
      oversizedServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve, reject) =>
          stalledServer.close((err) => (err ? reject(err) : resolve())),
        ),
        new Promise<void>((resolve, reject) =>
          oversizedServer.close((err) => (err ? reject(err) : resolve())),
        ),
      ]);
    }
  });
});
