import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createActor,
  createAuditRoutes,
  type Actor,
} from '../../src/auth/index.js';
import {
  coreMigrations,
  createDbClient,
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
          schema = await createPgTestSchema(getTestDatabaseUrl()!, 'af_audit_routes');
          client = await schema.createClient({ env: {} });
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
        mapResponse?: (payload: unknown) => unknown;
        onError?: (error: unknown, context: { step: 'audit' }) => void;
      } = {}) {
        let currentActor: Actor | null = options.actor ?? null;
        const router = createAuditRoutes({
          client,
          authenticate: () => currentActor,
          canRead: options.canRead,
          mapResponse: options.mapResponse,
          onError: options.onError,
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

      it('returns 400 on invalid cursor, limit, or date filters and supports mapResponse', async () => {
        const { router } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
          mapResponse: (payload) => ({ ok: true, ...(payload as object) }),
        });

        expect((await router(new Request('http://localhost/api/audit?cursor=not-valid'))).status).toBe(400);
        expect((await router(new Request('http://localhost/api/audit?limit=0'))).status).toBe(400);
        expect((await router(new Request('http://localhost/api/audit?from=not-a-date'))).status).toBe(400);

        const okRes = await router(new Request('http://localhost/api/audit'));
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({ ok: true, items: [], nextCursor: null });
      });

      it('supports async/Response mapResponse and catches unexpected errors with 503 + onError', async () => {
        const { router: asyncRouter } = setup({
          actor: createActor({ subject: 'admin-1', tenantId: 'acme', roles: ['admin'] }),
          canRead: true,
          mapResponse: async () => new Response(JSON.stringify({ asyncOk: true }), { status: 200 }),
        });
        const asyncRes = await asyncRouter(new Request('http://localhost/api/audit'));
        expect(asyncRes.status).toBe(200);
        expect(asyncRes.headers.get('cache-control')).toBe('no-store');
        expect(await asyncRes.json()).toEqual({ asyncOk: true });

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
    },
  );
}
