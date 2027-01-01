import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createActor,
  createApiKeyRoutes,
  createDbApiKeyStore,
  authenticateApiKey,
  createInMemoryAuditStore,
  hashApiKey,
  type Actor,
  type ApiKeyRoutesOptions,
} from '../../src/auth/index.js';
import {
  apiKeysMigrations,
  coreMigrations,
  createDbClient,
  runAdvisoryMigrations,
  type SqliteDbClient,
} from '../../src/db/index.js';

const MIGRATIONS = [...coreMigrations, ...apiKeysMigrations];

function jsonReq(
  path: string,
  method: string,
  body?: unknown,
  headers?: Record<string, string>,
): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

describe('apiKeyRoutes', () => {
  let client: SqliteDbClient;
  const user1Id = '00000000-0000-4000-8000-000000000001';
  const user2Id = '00000000-0000-4000-8000-000000000002';

  beforeEach(async () => {
    client = (await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', env: {} })) as SqliteDbClient;
    await runAdvisoryMigrations(client, { migrations: MIGRATIONS });
    client.sqlite.exec(`
      INSERT INTO users (id, username, email, role, password_hash, is_active, tenant_id, created_at, updated_at)
      VALUES ('${user1Id}', 'user-1', 'u1@example.com', 'user', 'hash', 1, 'acme', 0, 0),
             ('${user2Id}', 'user-2', 'u2@example.com', 'user', 'hash', 1, 'acme', 0, 0);
    `);
  });

  afterEach(async () => {
    await client?.close();
  });

  function setup(options: {
    actor?: Actor | null;
    tenantId?: string;
    allowedScopes?: readonly string[];
    canManageAll?: boolean | ((actor: Actor) => boolean | Promise<boolean>);
    scopeRules?: ApiKeyRoutesOptions['scopeRules'];
    defaultScopes?: ApiKeyRoutesOptions['defaultScopes'];
    onError?: ApiKeyRoutesOptions['onError'];
  } = {}) {
    let currentActor: Actor | null = options.actor ?? null;
    const storeTenant = options.tenantId ?? 'acme';
    const store = createDbApiKeyStore(client, { tenantId: storeTenant, service: 'svc' });
    const audit = createInMemoryAuditStore();

    const router = createApiKeyRoutes({
      store,
      authenticate: () => currentActor,
      allowedScopes: options.allowedScopes,
      canManageAll: options.canManageAll,
      scopeRules: options.scopeRules,
      defaultScopes: options.defaultScopes,
      onError: options.onError,
      audit,
    });

    return {
      store,
      audit,
      router,
      setActor(next: Actor | null) {
        currentActor = next;
      },
    };
  }

  describe('list paging and search with 250 keys', () => {
    const admin = createActor({ subject: user1Id, tenantId: 'acme', authMethod: 'oidc' });
    type Page = { items: { id: string; name: string }[]; nextCursor: string | null; error?: string };

    // 250 keys: key-000..key-249. Every fifth is revoked, the next one expired.
    async function seed() {
      const { router, store } = setup({ actor: admin, canManageAll: true });
      const ids: string[] = [];
      for (let i = 0; i < 250; i += 1) {
        const { record } = await store.create({
          name: `key-${String(i).padStart(3, '0')}`,
          scopes: [],
          createdBy: user1Id,
          ...(i % 5 === 1 ? { expiresAt: new Date(Date.now() - 60_000) } : {}),
        });
        if (i % 5 === 0) await store.revoke(record.id);
        ids.push(record.id);
      }
      const page = async (query = '') => {
        const res = await router(jsonReq(`/api/keys${query}`, 'GET'));
        return { status: res.status, body: (await res.json()) as Page };
      };
      const walk = async (query: string) => {
        const names: string[] = [];
        let cursor: string | null = null;
        do {
          const next: Awaited<ReturnType<typeof page>> = await page(
            `?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          );
          expect(next.status).toBe(200);
          names.push(...next.body.items.map((item) => item.name));
          cursor = next.body.nextCursor;
        } while (cursor);
        return names;
      };
      return { router, store, ids, page, walk };
    }

    it('returns 50 keys by default and never more than 200', async () => {
      const { page } = await seed();
      for (const query of ['', '?limit=', '?include=inactive']) {
        const { body } = await page(query);
        expect(body.items).toHaveLength(50);
        expect(body.nextCursor).not.toBeNull();
      }
      for (const limit of ['200', '201', '100000', '99999999999999999999']) {
        expect((await page(`?include=inactive&limit=${limit}`)).body.items).toHaveLength(200);
      }
      for (const limit of ['0', 'x', '-1']) {
        const bad = await page(`?limit=${limit}`);
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('invalid_limit');
      }
    });

    it('leaves out revoked and expired keys unless include=inactive', async () => {
      const { walk } = await seed();
      const live = await walk('limit=200');
      expect(live).toHaveLength(150);
      expect(live.filter((name) => Number(name.slice(4)) % 5 < 2)).toEqual([]);
      const all = await walk('limit=200&include=inactive');
      expect(new Set(all).size).toBe(250);
    });

    it('searches name and prefix case-insensitively before paging', async () => {
      const { page, walk, store } = await seed();
      // key-100..key-199 holds 60 live keys.
      const found = await walk('q=KEY-1&limit=7');
      expect(found).toHaveLength(60);
      expect(found.every((name) => name.startsWith('key-1'))).toBe(true);
      expect((await page('?q=KEY-1')).body.items).toHaveLength(50);
      expect((await walk('q=key-1&include=inactive'))).toHaveLength(100);

      const target = (await store.list()).find((record) => record.name === 'key-007')!;
      const byPrefix = await page(`?q=${encodeURIComponent(target.keyPrefix.toUpperCase())}`);
      expect(byPrefix.body.items.map((item) => item.id)).toContain(target.id);

      expect((await page('?q=no-such-key')).body).toEqual({ items: [], nextCursor: null });
      const tooLong = await page(`?q=${'a'.repeat(201)}`);
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.error).toBe('invalid_request');
    });

    it('keeps a cursor valid when its key is revoked between pages', async () => {
      const { page, store } = await seed();
      const expected = (await page('?limit=20')).body.items.map((item) => item.name);
      const first = await page('?limit=10');
      await store.revoke(first.body.items.at(-1)!.id);
      const second = await page(`?limit=10&cursor=${encodeURIComponent(first.body.nextCursor!)}`);
      expect(second.status).toBe(200);
      expect(second.body.items.map((item) => item.name)).toEqual(expected.slice(10));
      const bad = await page('?cursor=nope');
      expect(bad.status).toBe(400);
      expect(bad.body.error).toBe('invalid_cursor');
    });
  });

  it('requires authentication (401) on all endpoints', async () => {
    const { router } = setup({ actor: null });

    expect((await router(jsonReq('/api/keys', 'GET'))).status).toBe(401);
    expect((await router(jsonReq('/api/keys', 'POST', { name: 'k1', scopes: [] }))).status).toBe(401);
    expect((await router(jsonReq('/api/keys/key-1', 'DELETE'))).status).toBe(401);
  });

  it('creates a key, returns plain key once, never returns keyHash, and writes an audit row', async () => {
    const actor = createActor({
      subject: user1Id,
      tenantId: 'acme',
      authMethod: 'oidc',
      scopes: ['read:items', 'write:items'],
    });
    const { router, audit } = setup({
      actor,
      allowedScopes: ['read:items', 'write:items', 'admin:all'],
    });

    const createRes = await router(
      jsonReq('/api/keys', 'POST', {
        name: 'ci-key',
        scopes: ['read:items'],
        expiresInDays: 7,
        rateLimitRpm: 60,
      }),
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('no-store');

    const created = (await createRes.json()) as Record<string, unknown>;
    expect(typeof created.key).toBe('string');
    expect(created.key).toMatch(/^svc_live_/);
    expect(created.name).toBe('ci-key');
    expect(created.prefix).toBe((created.key as string).slice(0, 16));
    expect(created.scopes).toEqual(['read:items']);
    expect(created.userId).toBe(user1Id);
    expect(created.rateLimitRpm).toBe(60);
    expect(typeof created.expiresAt).toBe('string');
    expect(created.lastUsedAt).toBeNull();
    expect(created.revokedAt).toBeNull();
    expect(typeof created.createdAt).toBe('string');
    expect('keyHash' in created).toBe(false);

    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor: user1Id,
      authMethod: 'oidc',
      resourceType: 'api_key',
      resourceId: created.id,
      action: 'api_key.create',
      tenantId: 'acme',
    });
    expect(audit.rows[0]?.detail).not.toContain(created.key as string);

    const listRes = await router(jsonReq('/api/keys', 'GET'));
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { items: Record<string, unknown>[] };
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toEqual({
      id: created.id,
      name: 'ci-key',
      prefix: created.prefix,
      scopes: ['read:items'],
      userId: user1Id,
      rateLimitRpm: 60,
      expiresAt: created.expiresAt,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: created.createdAt,
    });
    expect('key' in listed.items[0]!).toBe(false);
    expect('keyHash' in listed.items[0]!).toBe(false);
  });

  it('rejects with 403 when caller requests a scope they do not have', async () => {
    const actor = createActor({
      subject: 'user-1',
      tenantId: 'acme',
      scopes: ['read:items'],
    });
    const { router, store, audit } = setup({
      actor,
      allowedScopes: ['read:items', 'write:items'],
    });

    const res = await router(
      jsonReq('/api/keys', 'POST', {
        name: 'escalated',
        scopes: ['read:items', 'write:items'],
      }),
    );
    expect(res.status).toBe(403);
    expect(await store.list()).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
  });

  it('shows own keys to regular users and all tenant keys to canManageAll', async () => {
    const user1 = createActor({ subject: user1Id, tenantId: 'acme', scopes: ['read:items'] });
    const user2 = createActor({ subject: user2Id, tenantId: 'acme', scopes: ['read:items'] });
    const admin = createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'], scopes: ['read:items'] });

    const { router, setActor } = setup({
      actor: user1,
      allowedScopes: ['read:items'],
      canManageAll: (a) => Boolean(a.roles?.includes('admin')),
    });

    await router(jsonReq('/api/keys', 'POST', { name: 'u1-key', scopes: ['read:items'] }));

    setActor(user2);
    await router(jsonReq('/api/keys', 'POST', { name: 'u2-key', scopes: ['read:items'] }));

    const u2List = (await (await router(jsonReq('/api/keys', 'GET'))).json()) as {
      items: { name: string }[];
    };
    expect(u2List.items.map((i) => i.name)).toEqual(['u2-key']);

    setActor(admin);
    const adminList = (await (await router(jsonReq('/api/keys', 'GET'))).json()) as {
      items: { name: string }[];
    };
    expect(adminList.items.map((i) => i.name).sort()).toEqual(['u1-key', 'u2-key']);
  });

  it('returns 404 for foreign key and foreign tenant on DELETE, and writes audit row on own revoke', async () => {
    const user1 = createActor({ subject: user1Id, tenantId: 'acme', scopes: ['read:items'] });
    const user2 = createActor({ subject: user2Id, tenantId: 'acme', scopes: ['read:items'] });
    const foreignTenantUser = createActor({ subject: user1Id, tenantId: 'other-tenant', scopes: ['read:items'] });

    const { router, store, audit, setActor } = setup({
      actor: user1,
      tenantId: 'acme',
      allowedScopes: ['read:items'],
    });

    const createRes = await router(jsonReq('/api/keys', 'POST', { name: 'u1-key', scopes: ['read:items'] }));
    const created = (await createRes.json()) as { id: string };

    // Foreign key (same tenant, different user without canManageAll) -> 404
    setActor(user2);
    const foreignKeyRes = await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'));
    expect(foreignKeyRes.status).toBe(404);
    expect((await store.list())[0]?.revokedAt).toBeNull();

    // Foreign tenant -> 404
    setActor(foreignTenantUser);
    const foreignTenantList = (await (await router(jsonReq('/api/keys', 'GET'))).json()) as {
      items: unknown[];
    };
    expect(foreignTenantList.items).toEqual([]);
    const foreignTenantDelete = await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'));
    expect(foreignTenantDelete.status).toBe(404);
    expect((await store.list())[0]?.revokedAt).toBeNull();

    // Own key revoke -> 200 + audit row + no key/keyHash
    setActor(user1);
    const revokeRes = await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'));
    expect(revokeRes.status).toBe(200);
    const revoked = (await revokeRes.json()) as Record<string, unknown>;
    expect(revoked.id).toBe(created.id);
    expect(typeof revoked.revokedAt).toBe('string');
    expect('key' in revoked).toBe(false);
    expect('keyHash' in revoked).toBe(false);

    const revokeAudits = audit.rows.filter((r) => r.action === 'api_key.revoke');
    expect(revokeAudits).toHaveLength(1);
    expect(revokeAudits[0]).toMatchObject({
      actor: user1Id,
      resourceType: 'api_key',
      resourceId: created.id,
      tenantId: 'acme',
    });

    // Second revoke -> 404
    expect((await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'))).status).toBe(404);
  });

  it('enforces store tenantId on single-store deployments, supports OIDC actors without users rows, and validates bounds', async () => {
    const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'wiki' });
    const audit = createInMemoryAuditStore();
    const errors: string[] = [];
    let currentActor: Actor = createActor({
      subject: 'idp|77',
      authMethod: 'oidc',
      tenantId: 'acme',
      scopes: ['read:items'],
    });
    const router = createApiKeyRoutes({
      store,
      authenticate: () => currentActor,
      audit,
      onError: (_err, ctx) => errors.push(ctx.step),
    });

    const oidcCreate = await router(jsonReq('/api/keys', 'POST', { name: 'oidc-key', scopes: ['read:items'] }));
    expect(oidcCreate.status).toBe(201);
    const created = (await oidcCreate.json()) as { id: string; userId: string | null };
    expect(created.userId).toBe('idp|77');

    const oidcList = (await (await router(jsonReq('/api/keys', 'GET'))).json()) as {
      items: Array<{ id: string; userId: string | null }>;
    };
    expect(oidcList.items.map((i) => i.id)).toEqual([created.id]);

    currentActor = createActor({ subject: 'u-other', authMethod: 'local', tenantId: 'other', scopes: ['read:items'] });
    expect(await (await router(jsonReq('/api/keys', 'GET'))).json()).toEqual({ items: [], nextCursor: null });
    expect((await router(jsonReq('/api/keys', 'POST', { name: 'x', scopes: [] }))).status).toBe(403);
    expect((await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'))).status).toBe(404);

    currentActor = createActor({ subject: 'idp|77', authMethod: 'oidc', tenantId: 'acme', scopes: ['read:items'] });
    expect((await router(jsonReq('/api/keys', 'POST', { name: 'a'.repeat(201), scopes: [] }))).status).toBe(400);
    expect((await router(jsonReq('/api/keys', 'POST', { name: 'bad\u0000name', scopes: [] }))).status).toBe(400);
    expect((await router(jsonReq('/api/keys', 'POST', { name: 'ok', scopes: ['s'.repeat(201)] }))).status).toBe(400);
    expect((await router(jsonReq('/api/keys', 'POST', { name: 'ok', scopes: [], expiresInDays: 1e12 }))).status).toBe(400);
    expect((await router(jsonReq('/api/keys', 'POST', { name: 'ok', scopes: [], rateLimitRpm: 3e9 }))).status).toBe(400);
    expect((await router(jsonReq('/api/keys/%zz', 'DELETE'))).status).toBe(404);
    expect((await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'))).status).toBe(200);

    const failingAuditRouter = createApiKeyRoutes({
      store,
      authenticate: () => currentActor,
      audit: async () => {
        throw new Error('audit down');
      },
      onError: (_err, ctx) => errors.push(ctx.step),
    });
    const failCreate = await failingAuditRouter(jsonReq('/api/keys', 'POST', { name: 'rollback-me', scopes: [] }));
    expect(failCreate.status).toBe(503);
    const activeAfterFail = await store.list({ includeRevoked: false });
    expect(activeAfterFail.some((k) => k.name === 'rollback-me')).toBe(false);

    const okCreate = await router(jsonReq('/api/keys', 'POST', { name: 'revoke-audit-fail', scopes: [] }));
    const okKey = (await okCreate.json()) as { id: string };
    const revokeRes = await failingAuditRouter(jsonReq(`/api/keys/${okKey.id}`, 'DELETE'));
    expect(revokeRes.status).toBe(200);
    expect(errors.slice(-2)).toEqual(['create', 'revoke']);
  });

  const pgUrl = process.env.TEST_DATABASE_URL?.trim();
  it.skipIf(!pgUrl)('works on PostgreSQL for OIDC actors, bounds, and rollback', async () => {
    const { temporaryDb } = await import('../../src/testing/db.js');
    const db = await temporaryDb('postgres', { databaseUrl: pgUrl, migrations: MIGRATIONS });
    try {
      const store = createDbApiKeyStore(db.client, { tenantId: 'acme', service: 'wiki' });
      const actor = createActor({ subject: 'idp|pg-77', authMethod: 'oidc', tenantId: 'acme', scopes: ['read:items'] });
      const router = createApiKeyRoutes({ store, authenticate: () => actor });

      const createRes = await router(jsonReq('/api/keys', 'POST', { name: 'pg-oidc', scopes: ['read:items'] }));
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string; userId: string | null };
      expect(created.userId).toBe('idp|pg-77');
      expect((await router(jsonReq('/api/keys', 'POST', { name: 'bad\u0000pg', scopes: [] }))).status).toBe(400);
      expect((await router(jsonReq('/api/keys', 'POST', { name: 'ok', scopes: [], rateLimitRpm: 3e9 }))).status).toBe(400);
      expect((await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'))).status).toBe(200);
    } finally {
      await db.cleanup();
    }
  });

  it('allows a local user without a users row to create, list, and revoke a key with default options, and keeps userId option working', async () => {
    const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
    const localActor = createActor({
      subject: 'local-user-1',
      authMethod: 'local',
      tenantId: 'acme',
      scopes: ['read:items'],
    });
    const router = createApiKeyRoutes({
      store,
      authenticate: () => localActor,
      allowedScopes: ['read:items'],
    });

    const createRes = await router(
      jsonReq('/api/keys', 'POST', { name: 'local-default-key', scopes: ['read:items'] }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; userId: string | null };
    expect(created.userId).toBe('local-user-1');

    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.userId).toBeNull();
    expect(records[0]?.createdBy).toBe('local-user-1');

    const listRes = await router(jsonReq('/api/keys', 'GET'));
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { items: Array<{ id: string }> };
    expect(listed.items.map((i) => i.id)).toEqual([created.id]);

    expect((await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'))).status).toBe(200);

    // Explicit userId resolver option keeps working
    const customRouter = createApiKeyRoutes({
      store,
      authenticate: () => localActor,
      allowedScopes: ['read:items'],
      userId: () => user1Id,
    });
    const customRes = await customRouter(
      jsonReq('/api/keys', 'POST', { name: 'local-custom-user-id', scopes: ['read:items'] }),
    );
    expect(customRes.status).toBe(201);
    const customCreated = (await customRes.json()) as { id: string };
    const allRecords = await store.list();
    const customRecord = allRecords.find((r) => r.id === customCreated.id);
    expect(customRecord?.userId).toBe(user1Id);
    expect(customRecord?.createdBy).toBe('local-user-1');
  });

  it.skipIf(!pgUrl)('allows a local user without a users row to create a key with default options on PostgreSQL', async () => {
    const { temporaryDb } = await import('../../src/testing/db.js');
    const db = await temporaryDb('postgres', { databaseUrl: pgUrl, migrations: MIGRATIONS });
    try {
      const store = createDbApiKeyStore(db.client, { tenantId: 'acme', service: 'wiki' });
      const actor = createActor({
        subject: 'local-pg-1',
        authMethod: 'local',
        tenantId: 'acme',
        scopes: ['read:items'],
      });
      const router = createApiKeyRoutes({ store, authenticate: () => actor });

      const createRes = await router(jsonReq('/api/keys', 'POST', { name: 'pg-local', scopes: ['read:items'] }));
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string; userId: string | null };
      expect(created.userId).toBe('local-pg-1');

      const records = await store.list();
      expect(records).toHaveLength(1);
      expect(records[0]?.userId).toBeNull();
      expect(records[0]?.createdBy).toBe('local-pg-1');

      const listRes = await router(jsonReq('/api/keys', 'GET'));
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { items: Array<{ id: string }> };
      expect(listed.items.map((i) => i.id)).toEqual([created.id]);

      expect((await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'))).status).toBe(200);
    } finally {
      await db.cleanup();
    }
  });

  it('permanently deletes a revoked key, audits it, and refuses an active key with 409', async () => {
    const actor = createActor({ subject: user1Id, tenantId: 'acme', scopes: ['read:items'] });
    const { router, store, audit, setActor } = setup({
      actor,
      tenantId: 'acme',
      allowedScopes: ['read:items'],
    });

    expect((await router(jsonReq('/api/keys', 'POST', { name: 'zero', rateLimitRpm: 0 }))).status).toBe(400);
    const createRes = await router(jsonReq('/api/keys', 'POST', { name: 'to-delete', scopes: ['read:items'] }));
    const created = (await createRes.json()) as { id: string };

    // An active key cannot be deleted for good.
    const activeDelete = await router(jsonReq(`/api/keys/${created.id}?permanent=true`, 'DELETE'));
    expect(activeDelete.status).toBe(409);
    expect((await store.list())[0]?.revokedAt).toBeNull();
    expect(audit.rows.filter((r) => r.action === 'api_key.delete')).toHaveLength(0);

    // Revoke first, then delete permanently.
    expect((await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'))).status).toBe(200);
    setActor(createActor({ subject: user2Id, tenantId: 'acme' }));
    expect((await router(jsonReq(`/api/keys/${created.id}?permanent=true`, 'DELETE'))).status).toBe(404);
    setActor(createActor({ subject: user1Id, tenantId: 'other' }));
    expect((await router(jsonReq(`/api/keys/${created.id}?permanent=true`, 'DELETE'))).status).toBe(404);
    setActor(actor);
    const deleteRes = await router(jsonReq(`/api/keys/${created.id}?permanent=true`, 'DELETE'));
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.headers.get('cache-control')).toBe('no-store');
    const deleted = (await deleteRes.json()) as Record<string, unknown>;
    expect(deleted).toMatchObject({ id: created.id, deleted: true });
    expect(await store.list()).toEqual([]);

    const deleteAudits = audit.rows.filter((r) => r.action === 'api_key.delete');
    expect(deleteAudits).toHaveLength(1);
    expect(deleteAudits[0]).toMatchObject({
      actor: user1Id,
      resourceType: 'api_key',
      resourceId: created.id,
      tenantId: 'acme',
    });

    // Gone for good.
    expect((await router(jsonReq(`/api/keys/${created.id}?permanent=true`, 'DELETE'))).status).toBe(404);
  });

  it('refuses to permanently delete a revoked central-key row, so the central key stays blocked', async () => {
    const actor = createActor({ subject: user1Id, tenantId: 'acme' });
    const { router, store, audit } = setup({ actor, tenantId: 'acme' });
    const token = 'af_live_blockedcentralkey';
    const made = await store.create({ name: 'central-block', createdBy: user1Id });
    client.sqlite
      .prepare('UPDATE api_keys SET key_hash = ?, key_prefix = ? WHERE id = ?')
      .run(hashApiKey(token), token.slice(0, 16), made.record.id);
    await store.revoke(made.record.id);

    const res = await router(jsonReq(`/api/keys/${made.record.id}?permanent=true`, 'DELETE'));

    expect(res.status).toBe(409);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      error: 'conflict',
      message: 'This entry blocks a central key and cannot be deleted',
    });
    expect((await store.list()).map((k) => k.id)).toEqual([made.record.id]);
    expect(audit.rows.filter((r) => r.action === 'api_key.delete')).toHaveLength(0);
    const result = await authenticateApiKey(
      new Request('http://localhost/', { headers: { authorization: `Bearer ${token}` } }),
      { service: 'svc', store, resolveAfKey: async () => ({ active: true, subject: 'central', grants: ['x'] }) },
    );
    expect(result).toMatchObject({ ok: false, code: 'revoked' });
  });

  it('answers 404 for a permanent delete when the store has no delete function', async () => {
    const actor = createActor({ subject: user1Id, tenantId: 'acme', scopes: ['read:items'] });
    const fullStore = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
    const store = {
      tenantId: fullStore.tenantId,
      create: fullStore.create.bind(fullStore),
      list: fullStore.list.bind(fullStore),
      revoke: fullStore.revoke.bind(fullStore),
      findByHash: fullStore.findByHash.bind(fullStore),
      touchLastUsed: fullStore.touchLastUsed.bind(fullStore),
    };
    const audit = createInMemoryAuditStore();
    const router = createApiKeyRoutes({
      store,
      authenticate: () => actor,
      allowedScopes: ['read:items'],
      audit,
    });

    const createRes = await router(jsonReq('/api/keys', 'POST', { name: 'no-delete', scopes: ['read:items'] }));
    const created = (await createRes.json()) as { id: string };
    expect((await router(jsonReq(`/api/keys/${created.id}`, 'DELETE'))).status).toBe(200);

    expect((await router(jsonReq('/api/keys', 'GET'))).headers.get('x-api-key-permanent-delete')).toBe('false');
    const permanentDelete = await router(jsonReq(`/api/keys/${created.id}?permanent=true`, 'DELETE'));
    expect(permanentDelete.status).toBe(404);
    expect(audit.rows.filter((r) => r.action === 'api_key.delete')).toHaveLength(0);
    // The revoked key remains when the store cannot delete it.
    expect((await fullStore.list())[0]?.id).toBe(created.id);
  });

  it('with `service`, accepts `<svc>:admin`, `<svc>:*`, and `*` via Bearer without CSRF, and rejects `<svc>:config:write` and `other:admin` with 403', async () => {
    const store = createDbApiKeyStore(client, { tenantId: 'acme', service: 'svc' });
    const audit = createInMemoryAuditStore();

    // Seed another user's key so we can test listing/revoking/deleting across users.
    const otherKey = await store.create({
      name: 'other-user-key',
      userId: user2Id,
      scopes: ['svc:read'],
      createdBy: user2Id,
    });

    const makeRouter = (service?: string) =>
      createApiKeyRoutes({
        store,
        service,
        authenticate: (req) => {
          const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
          if (!token) return null;
          const [field, scope] = token.split('|');
          return createActor({
            subject: user1Id,
            tenantId: 'acme',
            authMethod: 'api_key',
            roles: ['user'],
            ...(field === 'grants' ? { grants: [scope!] } : { scopes: [scope!] }),
          });
        },
        audit,
      });

    const router = makeRouter('svc');
    const bearer = (scope: string, field: 'scopes' | 'grants' = 'scopes') => ({
      authorization: `Bearer ${field}|${scope}`,
    });

    // <svc>:admin, <svc>:*, and * (in scopes or grants) list all tenant keys and create keys with svc scopes without CSRF headers.
    for (const [field, scope] of [
      ['scopes', 'svc:admin'],
      ['grants', 'svc:admin'],
      ['scopes', 'svc:*'],
      ['scopes', '*'],
    ] as const) {
      const listRes = await router(jsonReq('/api/keys', 'GET', undefined, bearer(scope, field)));
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { items: Array<{ id: string }> };
      expect(listed.items.some((item) => item.id === otherKey.record.id)).toBe(true);

      const createRes = await router(
        jsonReq('/api/keys', 'POST', { name: `k-${field}-${scope}`, scopes: ['svc:read'] }, bearer(scope, field)),
      );
      expect(createRes.status).toBe(201);
    }

    // <svc>:admin cannot grant another service's right.
    expect(
      (
        await router(
          jsonReq('/api/keys', 'POST', { name: 'cross-svc', scopes: ['other:read'] }, bearer('svc:admin')),
        )
      ).status,
    ).toBe(403);

    // <svc>:config:write, other:admin, other:*, and plain admin get 403 when granting svc:read and cannot see/revoke otherKey.
    for (const denied of ['svc:config:write', 'other:admin', 'other:*', 'admin']) {
      expect(
        (await router(jsonReq('/api/keys', 'POST', { name: 'denied', scopes: ['svc:read'] }, bearer(denied)))).status,
      ).toBe(403);
      const listRes = await router(jsonReq('/api/keys', 'GET', undefined, bearer(denied)));
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { items: Array<{ id: string }> };
      expect(listed.items.some((item) => item.id === otherKey.record.id)).toBe(false);
    }

    // <svc>:admin can revoke and permanently delete another user's key without CSRF headers.
    expect((await router(jsonReq(`/api/keys/${otherKey.record.id}`, 'DELETE', undefined, bearer('svc:admin')))).status).toBe(200);
    expect(
      (await router(jsonReq(`/api/keys/${otherKey.record.id}?permanent=true`, 'DELETE', undefined, bearer('svc:admin')))).status,
    ).toBe(200);

    // Without `service`, nothing changes: svc:admin cannot list other user's key or grant svc:read.
    const ownOnlyKey = await store.create({
      name: 'user2-only',
      userId: user2Id,
      scopes: ['svc:read'],
      createdBy: user2Id,
    });
    const noServiceRouter = makeRouter(undefined);
    const noSvcList = await noServiceRouter(jsonReq('/api/keys', 'GET', undefined, bearer('svc:admin')));
    expect(((await noSvcList.json()) as { items: Array<{ id: string }> }).items.some((i) => i.id === ownOnlyKey.record.id)).toBe(
      false,
    );
    expect(
      (
        await noServiceRouter(
          jsonReq('/api/keys', 'POST', { name: 'no-svc', scopes: ['svc:read'] }, bearer('svc:admin')),
        )
      ).status,
    ).toBe(403);
  });

  const oidcActor = (scopes: string[]) =>
    createActor({ subject: user1Id, tenantId: 'acme', authMethod: 'oidc', scopes });
  const sessionActor = () => createActor({ subject: user1Id, tenantId: 'acme', authMethod: 'session' });

  async function post(router: (request: Request) => Promise<Response>, scopes?: unknown) {
    const res = await router(
      jsonReq('/api/keys', 'POST', { name: 'k', ...(scopes !== undefined ? { scopes } : {}) }, {
        authorization: 'Bearer test',
      }),
    );
    return { status: res.status, body: (await res.json()) as { scopes?: string[]; message?: string } };
  }

  // The caller may grant `scope:<key>` only for keys they own.
  const ownsAlpha: NonNullable<ApiKeyRoutesOptions['scopeRules']> = [
    { match: /scope:[a-z]+/, canGrant: (scope, actor) => actor.subject === user1Id && scope === 'scope:alpha' },
  ];

  it('lets a scope rule grant a dynamic scope the caller does not hold, outside `allowedScopes`', async () => {
    const { router, store } = setup({
      actor: oidcActor(['read:items']),
      allowedScopes: ['read:items'],
      scopeRules: ownsAlpha,
    });

    const res = await post(router, ['scope:alpha', 'read:items']);
    expect(res.status).toBe(201);
    expect(res.body.scopes).toEqual(['scope:alpha', 'read:items']);
    expect(await store.list()).toHaveLength(1);
  });

  it('refuses a matching scope unless `canGrant` answers `true`, even for `*` holders and managers', async () => {
    for (const actor of [oidcActor(['scope:beta']), oidcActor(['*']), sessionActor()]) {
      const { router, store } = setup({ actor, canManageAll: true, scopeRules: ownsAlpha });
      expect((await post(router, ['scope:beta'])).status).toBe(403);
      expect(await store.list()).toHaveLength(0);
    }

    const truthy = setup({
      actor: oidcActor([]),
      scopeRules: [{ match: /scope:.+/, canGrant: () => 'yes' as unknown as boolean }],
    });
    expect((await post(truthy.router, ['scope:alpha'])).status).toBe(403);
  });

  it('matches a RegExp rule against the whole scope only, and never applies a rule to `*`', async () => {
    const { router } = setup({
      actor: oidcActor([]),
      scopeRules: [{ match: /scope:[a-z]+|item:[0-9]+/g, canGrant: async () => true }],
    });
    expect((await post(router, ['scope:alpha', 'item:1'])).status).toBe(201);
    expect((await post(router, ['scope:alpha', 'item:1'])).status).toBe(201);
    for (const scope of ['xscope:alpha', 'scope:alpha:admin', 'item:1x', 'other']) {
      expect((await post(router, [scope])).status).toBe(403);
    }

    const wide = setup({ actor: oidcActor([]), scopeRules: [{ match: () => true, canGrant: () => true }] });
    expect((await post(wide.router, ['*'])).status).toBe(403);
  });

  it('requires every matching rule to allow a scope', async () => {
    const { router } = setup({
      actor: oidcActor([]),
      scopeRules: [
        { match: /scope:.+/, canGrant: () => true },
        { match: (scope) => scope.endsWith(':secret'), canGrant: () => false },
      ],
    });
    expect((await post(router, ['scope:alpha'])).status).toBe(201);
    expect((await post(router, ['scope:secret'])).status).toBe(403);
  });

  it('creates no key when `canGrant` throws', async () => {
    const errors: unknown[] = [];
    const { router, store } = setup({
      actor: oidcActor(['*']),
      scopeRules: [{ match: /scope:.+/, canGrant: async () => Promise.reject(new Error('rights down')) }],
      onError: (error) => errors.push(error),
    });
    expect((await post(router, ['scope:alpha'])).status).toBe(503);
    expect(errors).toHaveLength(1);
    expect(await store.list()).toHaveLength(0);
  });

  it('applies `defaultScopes` only when `scopes` is omitted', async () => {
    const { router, audit } = setup({ actor: oidcActor(['read:items']), defaultScopes: ['read:items'] });
    expect((await post(router)).body.scopes).toEqual(['read:items']);
    expect(JSON.parse(String(audit.rows[0]?.detail))).toMatchObject({ scopes: ['read:items'] });
    expect((await post(router, [])).body.scopes).toEqual([]);
    expect((await post(router, null)).status).toBe(400);
  });

  it('drops default scopes the caller may not grant', async () => {
    const { router } = setup({
      actor: oidcActor(['read:items', 'write:items']),
      allowedScopes: ['read:items', 'admin:all'],
      scopeRules: ownsAlpha,
      defaultScopes: async (actor) => [
        'read:items', // held and allowed
        'write:items', // held, not allowed
        'admin:all', // allowed, not held
        'scope:alpha', // rule allows
        'scope:beta', // rule refuses
        '*',
        ...(actor.subject ? [] : ['never']),
      ],
    });
    const res = await post(router);
    expect(res.status).toBe(201);
    expect(res.body.scopes).toEqual(['read:items', 'scope:alpha']);

    const session = setup({ actor: sessionActor(), defaultScopes: ['read:items'] });
    const sessionRes = await post(session.router);
    expect(sessionRes.status).toBe(201);
    expect(sessionRes.body.scopes).toEqual([]);
  });

  it('reports invalid `defaultScopes` as a server error and creates no key', async () => {
    const errors: unknown[] = [];
    const { router, store } = setup({
      actor: oidcActor(['*']),
      defaultScopes: [''],
      onError: (error) => errors.push(error),
    });
    expect((await post(router)).status).toBe(503);
    expect(errors).toHaveLength(1);
    expect(await store.list()).toHaveLength(0);
  });
});
