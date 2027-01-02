import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createActor,
  createAuditRoutes,
  type Actor,
} from '../../src/auth/index.js';
import {
  coreMigrations,
  createDbClient,
  DEFAULT_TEXT_FILTER_MAX_CHARS,
  fullTextMigrations,
  runAdvisoryMigrations,
  writeMutationAudit,
  type DbClient,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, type PgTestSchema } from '../pg/helpers.js';

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !getTestDatabaseUrl())(
    `auditRoutes (${backend})`,
    () => {
      let client: DbClient;
      let schema: PgTestSchema | undefined;

      beforeEach(async () => {
        if (backend === 'postgres') {
          const baseUrl = getTestDatabaseUrl()!;
          const pool = new pg.Pool({ connectionString: baseUrl, max: 1 });
          let trgmSchema: string | null = null;
          try {
            await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm').catch(() => {});
            const res = await pool.query<{ nspname: string }>(
              `SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'`,
            );
            trgmSchema = res.rows[0]?.nspname ?? null;
          } finally {
            await pool.end();
          }
          schema = await createPgTestSchema(baseUrl, 'af_audit_routes');
          const url = new URL(schema.databaseUrl);
          if (trgmSchema) {
            url.searchParams.set('options', `-csearch_path=${schema.schemaName},${trgmSchema}`);
          }
          client = await createDbClient({ assertHa: false, backend: 'postgres', databaseUrl: url.toString(), env: {} });
        } else {
          client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
        }
        await runAdvisoryMigrations(client, { migrations: coreMigrations });
      });

      afterEach(async () => {
        if (schema) await schema.drop();
        else await client?.close();
      });

      function setup(options: {
        actor?: Actor | null;
        canRead?: boolean | ((actor: Actor) => boolean | Promise<boolean>);
        onError?: (error: unknown, context: { step: 'audit' }) => void;
        actorIds?: (actor: string, tenantId: string) => readonly string[] | Promise<readonly string[]>;
      } = {}) {
        let currentActor: Actor | null = options.actor ?? null;
        const router = createAuditRoutes({
          client,
          authenticate: () => currentActor,
          canRead: options.canRead,
          onError: options.onError,
          actorIds: options.actorIds,
        });
        return {
          router,
          setActor(next: Actor | null) {
            currentActor = next;
          },
        };
      }

      it('returns 401 when unauthenticated and 403 when canRead denies access', async () => {
        const { router, setActor } = setup({
          actor: null,
          canRead: (a) => Boolean(a.roles?.includes('admin')),
        });

        expect((await router(new Request('http://localhost/api/audit'))).status).toBe(401);

        setActor(createActor({ subject: 'user-1', tenantId: 'acme', roles: ['user'] }));
        expect((await router(new Request('http://localhost/api/audit'))).status).toBe(403);
      });

      it('filters by tenant, actor, action, from, and to', async () => {
        const t1 = new Date('2026-03-01T10:00:00.000Z');
        const t2 = new Date('2026-03-02T10:00:00.000Z');
        const t3 = new Date('2026-03-03T10:00:00.000Z');

        await writeMutationAudit(client, { actor: 'alice', action: 'api_key.create', tenantId: 'acme' }, { now: () => t1 });
        await writeMutationAudit(client, { actor: 'bob', action: 'api_key.revoke', tenantId: 'acme' }, { now: () => t2 });
        await writeMutationAudit(client, { actor: 'alice', action: 'api_key.revoke', tenantId: 'acme' }, { now: () => t3 });
        await writeMutationAudit(client, { actor: 'alice', action: 'api_key.create', tenantId: 'other' }, { now: () => t2 });

        const { router } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
        });

        const res = await router(
          new Request(
            `http://localhost/api/audit?actor=alice&action=api_key.revoke&from=${encodeURIComponent('2026-03-02T00:00:00.000Z')}&to=${encodeURIComponent('2026-03-04T00:00:00.000Z')}`,
          ),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');

        const body = (await res.json()) as { items: { actor: string; action: string; tenantId: string }[]; nextCursor: string | null };
        expect(body.items).toHaveLength(1);
        expect(body.items[0]).toMatchObject({
          actor: 'alice',
          action: 'api_key.revoke',
          tenantId: 'acme',
        });
        expect(body.nextCursor).toBeNull();
      });

      it('paginates across pages without gap or double even with identical timestamps', async () => {
        const sameTime = new Date('2026-04-01T12:00:00.000Z');
        const earlier = new Date('2026-04-01T11:00:00.000Z');

        const ids = [
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000002',
          '00000000-0000-4000-8000-000000000003',
          '00000000-0000-4000-8000-000000000004',
          '00000000-0000-4000-8000-000000000005',
        ];

        for (let i = 0; i < ids.length; i++) {
          const ts = i < 3 ? sameTime : earlier;
          await writeMutationAudit(
            client,
            { actor: 'alice', action: `event.${i}`, tenantId: 'acme' },
            { idFactory: () => ids[i]!, now: () => ts },
          );
        }

        const { router } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
        });

        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const url = cursor
            ? `http://localhost/api/audit?limit=2&cursor=${encodeURIComponent(cursor)}`
            : 'http://localhost/api/audit?limit=2';
          const res = await router(new Request(url));
          expect(res.status).toBe(200);
          const page = (await res.json()) as { items: { id: string }[]; nextCursor: string | null };
          for (const item of page.items) {
            seen.push(item.id);
          }
          cursor = page.nextCursor;
        } while (cursor !== null);

        expect(seen).toHaveLength(5);
        expect(new Set(seen).size).toBe(5);
        expect(new Set(seen)).toEqual(new Set(ids));
      });

      it('returns 400 on invalid cursor, limit, or date filters', async () => {
        const { router } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
        });

        expect((await router(new Request('http://localhost/api/audit?cursor=not-valid'))).status).toBe(400);
        expect((await router(new Request('http://localhost/api/audit?limit=0'))).status).toBe(400);
        expect((await router(new Request('http://localhost/api/audit?from=not-a-date'))).status).toBe(400);

        const okRes = await router(new Request('http://localhost/api/audit'));
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({ items: [], nextCursor: null });
      });

      it('catches unexpected errors with 503 + onError', async () => {
        const steps: string[] = [];
        const { router: errRouter } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: async () => {
            throw new Error('db gone');
          },
          onError: (_err, ctx) => steps.push(ctx.step),
        });
        const errRes = await errRouter(new Request('http://localhost/api/audit'));
        expect(errRes.status).toBe(503);
        expect(steps).toEqual(['audit']);
      });

      it('with `service`, accepts `<svc>:admin`, `<svc>:*`, and `*` via Bearer without CSRF, and rejects `<svc>:config:write` and `other:admin` with 403', async () => {
        await writeMutationAudit(client, { actor: 'alice', action: 'api_key.create', tenantId: 'acme' });

        const makeRouter = (service?: string) =>
          createAuditRoutes({
            client,
            service,
            authenticate: (req) => {
              const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
              if (!token) return null;
              const [field, scope] = token.split('|');
              return createActor({
                subject: `key-${token}`,
                tenantId: 'acme',
                authMethod: 'api_key',
                roles: ['user'],
                ...(field === 'grants' ? { grants: [scope!] } : { scopes: [scope!] }),
              });
            },
          });

        const router = makeRouter('svc');
        const req = (scope: string, field: 'scopes' | 'grants' = 'scopes') =>
          new Request('http://localhost/api/audit', {
            headers: { authorization: `Bearer ${field}|${scope}` },
          });

        for (const [field, scope] of [
          ['scopes', 'svc:admin'],
          ['grants', 'svc:admin'],
          ['scopes', 'svc:*'],
          ['scopes', '*'],
        ] as const) {
          const res = await router(req(scope, field));
          expect(res.status).toBe(200);
          const body = (await res.json()) as { items: Array<{ action: string }> };
          expect(body.items).toHaveLength(1);
        }

        for (const denied of ['svc:config:write', 'other:admin', 'other:*', 'admin']) {
          expect((await router(req(denied))).status).toBe(403);
        }

        const noServiceRouter = makeRouter(undefined);
        for (const scope of ['svc:admin', '*']) {
          expect((await noServiceRouter(req(scope))).status).toBe(403);
        }
      });

      it('supports ?q= text filter and returns 400 on invalid q', async () => {
        await writeMutationAudit(client, { actor: 'alice', action: 'key.create', summary: 'Alpha key', tenantId: 'acme' });
        await writeMutationAudit(client, { actor: 'bob', action: 'user.login', summary: 'Beta login', tenantId: 'acme' });
        await writeMutationAudit(client, { actor: 'alice', action: 'key.create', summary: 'Alpha key', tenantId: 'other' });

        const { router } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
        });

        const res = await router(new Request('http://localhost/api/audit?q=alpha'));
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: Array<{ actor: string; tenantId: string }>; nextCursor: string | null };
        expect(body.items).toHaveLength(1);
        expect(body.items[0]).toMatchObject({ actor: 'alice', tenantId: 'acme' });
        expect(body.nextCursor).toBeNull();

        const tooLong = 'a'.repeat(257);
        expect((await router(new Request(`http://localhost/api/audit?q=${tooLong}`))).status).toBe(400);
      });

      it('supports ?search= ranked full-text search and returns 400 with q or cursor', async () => {
        const fts = fullTextMigrations({
          table: 'audit_logs',
          idColumn: 'id',
          columns: ['action', 'actor', 'resource_type', 'resource_id', 'summary'],
        });
        await runAdvisoryMigrations(client, { migrations: [...coreMigrations, ...fts] });

        await writeMutationAudit(client, { actor: 'alice', action: 'deploy.run', summary: 'Deployment started', tenantId: 'acme' });
        await writeMutationAudit(client, { actor: 'alice', action: 'deploy.run', summary: 'Deployment started', tenantId: 'other' });

        const { router } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
        });

        const res = await router(new Request('http://localhost/api/audit?search=deployment'));
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          items: Array<{ tenantId: string; rank?: number; excerpt?: string; parts?: Array<{ text: string; match: boolean }> }>;
          nextCursor: string | null;
        };
        expect(body.nextCursor).toBeNull();
        expect(body.items).toHaveLength(1);
        expect(body.items[0]!.tenantId).toBe('acme');
        expect(typeof body.items[0]!.rank).toBe('number');
        expect(typeof body.items[0]!.excerpt).toBe('string');
        expect(Array.isArray(body.items[0]!.parts)).toBe(true);

        expect((await router(new Request('http://localhost/api/audit?search=deployment&q=deploy'))).status).toBe(400);
        expect((await router(new Request('http://localhost/api/audit?search=deployment&cursor=abc'))).status).toBe(400);
      });

      it('returns 400 invalid_query for a too long ?search= and accepts one of exactly the maximum', async () => {
        const fts = fullTextMigrations({
          table: 'audit_logs',
          idColumn: 'id',
          columns: ['action', 'actor', 'resource_type', 'resource_id', 'summary'],
        });
        await runAdvisoryMigrations(client, { migrations: [...coreMigrations, ...fts] });
        await writeMutationAudit(client, { actor: 'alice', action: 'deploy.run', summary: 'Deployment started', tenantId: 'acme' });

        const { router } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
        });
        const get = (search: string) =>
          router(new Request(`http://localhost/api/audit?${new URLSearchParams({ search })}`));

        const atMax = 'deployment' + 'deployment'.padStart(DEFAULT_TEXT_FILTER_MAX_CHARS - 'deployment'.length);
        const ok = await get(atMax);
        expect(ok.status).toBe(200);
        expect(((await ok.json()) as { items: unknown[] }).items).toHaveLength(1);

        const refused = await get('a'.repeat(DEFAULT_TEXT_FILTER_MAX_CHARS + 1));
        expect(refused.status).toBe(400);
        expect(((await refused.json()) as { error: string }).error).toBe('invalid_query');
      });

      it('expands ?actor= via actorIds option while keeping tenant isolation', async () => {
        await writeMutationAudit(client, { actor: 'alice-oidc', action: 'a1', tenantId: 'acme' });
        await writeMutationAudit(client, { actor: 'alice-key', action: 'a2', tenantId: 'acme' });
        await writeMutationAudit(client, { actor: 'bob', action: 'a3', tenantId: 'acme' });
        await writeMutationAudit(client, { actor: 'alice-key', action: 'a4', tenantId: 'other' });

        const { router } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
          actorIds: async (actor, tenantId) => {
            expect(tenantId).toBe('acme');
            return actor === 'alice-oidc' ? ['alice-key'] : [];
          },
        });

        const res = await router(new Request('http://localhost/api/audit?actor=alice-oidc'));
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: Array<{ actor: string; tenantId: string }> };
        expect(body.items).toHaveLength(2);
        expect(new Set(body.items.map((i) => i.actor))).toEqual(new Set(['alice-oidc', 'alice-key']));
        expect(new Set(body.items.map((i) => i.tenantId))).toEqual(new Set(['acme']));
      });
    },
  );
}
