import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createActor,
  createApiKeyRoutes,
  createDbApiKeyStore,
  createInMemoryAuditStore,
  type Actor,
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
    mapResponse?: (payload: unknown) => unknown;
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
      audit,
      mapResponse: options.mapResponse,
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

  it('requires authentication (401) on all endpoints', async () => {
    const { router } = setup({ actor: null });

    expect((await router(jsonReq('/api/auth/keys', 'GET'))).status).toBe(401);
    expect((await router(jsonReq('/api/auth/keys', 'POST', { name: 'k1', scopes: [] }))).status).toBe(401);
    expect((await router(jsonReq('/api/auth/keys/key-1', 'DELETE'))).status).toBe(401);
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
      jsonReq('/api/auth/keys', 'POST', {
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

    const listRes = await router(jsonReq('/api/auth/keys', 'GET'));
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
      jsonReq('/api/auth/keys', 'POST', {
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

    await router(jsonReq('/api/auth/keys', 'POST', { name: 'u1-key', scopes: ['read:items'] }));

    setActor(user2);
    await router(jsonReq('/api/auth/keys', 'POST', { name: 'u2-key', scopes: ['read:items'] }));

    const u2List = (await (await router(jsonReq('/api/auth/keys', 'GET'))).json()) as {
      items: { name: string }[];
    };
    expect(u2List.items.map((i) => i.name)).toEqual(['u2-key']);

    setActor(admin);
    const adminList = (await (await router(jsonReq('/api/auth/keys', 'GET'))).json()) as {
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

    const createRes = await router(jsonReq('/api/auth/keys', 'POST', { name: 'u1-key', scopes: ['read:items'] }));
    const created = (await createRes.json()) as { id: string };

    // Foreign key (same tenant, different user without canManageAll) -> 404
    setActor(user2);
    const foreignKeyRes = await router(jsonReq(`/api/auth/keys/${created.id}`, 'DELETE'));
    expect(foreignKeyRes.status).toBe(404);
    expect((await store.list())[0]?.revokedAt).toBeNull();

    // Foreign tenant -> 404
    setActor(foreignTenantUser);
    const foreignTenantList = (await (await router(jsonReq('/api/auth/keys', 'GET'))).json()) as {
      items: unknown[];
    };
    expect(foreignTenantList.items).toEqual([]);
    const foreignTenantDelete = await router(jsonReq(`/api/auth/keys/${created.id}`, 'DELETE'));
    expect(foreignTenantDelete.status).toBe(404);
    expect((await store.list())[0]?.revokedAt).toBeNull();

    // Own key revoke -> 200 + audit row + no key/keyHash
    setActor(user1);
    const revokeRes = await router(jsonReq(`/api/auth/keys/${created.id}`, 'DELETE'));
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
    expect((await router(jsonReq(`/api/auth/keys/${created.id}`, 'DELETE'))).status).toBe(404);
  });

  it('supports mapResponse for legacy response shapes', async () => {
    const actor = createActor({ subject: 'user-1', tenantId: 'acme', scopes: [] });
    const { router } = setup({
      actor,
      mapResponse: (payload) => ({ wrapped: true, data: payload }),
    });

    const res = await router(jsonReq('/api/auth/keys', 'GET'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ wrapped: true, data: { items: [] } });
  });
});
