/**
 * Lightweight tenant scoping for `@agent-fabric/core/db` (docs/ARCHITECTURE.md §2.1).
 *
 * Every shared core table carries `tenant_id TEXT NOT NULL DEFAULT 'default'`.
 * Single-tenant homelab deployments therefore keep working with no extra
 * wiring, while multi-tenant callers can pass an authenticated actor's tenant
 * through `withTenant()` and stamp it onto inserts / predicates.
 */

/** Tenant id used when an actor does not carry one. */
export const DEFAULT_TENANT_ID = 'default';

/** Structural actor shape understood by the tenant helpers. */
export interface TenantActor {
  tenantId?: string | null;
}

/** Normalizes a raw tenant id, falling back to {@link DEFAULT_TENANT_ID}. */
export function resolveTenantId(actor?: TenantActor | string | null): string {
  const raw = typeof actor === 'string' ? actor : actor?.tenantId;
  const trimmed = raw?.trim();
  return trimmed && trimmed !== '' ? trimmed : DEFAULT_TENANT_ID;
}

/** A database handle paired with the resolved tenant id. */
export interface TenantScope<TDb> {
  readonly db: TDb;
  readonly tenantId: string;
  /** Returns `row` stamped with the resolved `tenantId`. */
  apply<T extends Record<string, unknown>>(row: T): T & { tenantId: string };
  /** Returns `where` narrowed by the resolved `tenantId`. */
  match<T extends Record<string, unknown>>(where: T): T & { tenantId: string };
}

/**
 * Pairs a database handle with an actor's tenant id. The helper is deliberately
 * thin: services keep using their Drizzle handle and add `scope.tenantId` to
 * queries, so single-tenant installs need no conditional code.
 */
export function withTenant<TDb>(db: TDb, actor?: TenantActor | string | null): TenantScope<TDb> {
  const tenantId = resolveTenantId(actor);
  return {
    db,
    tenantId,
    apply(row) {
      return { ...row, tenantId };
    },
    match(where) {
      return { ...where, tenantId };
    },
  };
}

/** Minimal query executor accepted by {@link setLocalTenant}. */
export interface PgQueryExecutor {
  query(text: string, values?: unknown[]): Promise<unknown> | unknown;
}

/**
 * Optional PostgreSQL helper: applies `app.tenant_id` for the current
 * transaction so row-level security policies can read it via
 * `current_setting('app.tenant_id', true)`. No-op equivalent on SQLite is to use
 * `withTenant().tenantId` explicitly.
 */
export async function setLocalTenant(
  executor: PgQueryExecutor,
  actor?: TenantActor | string | null,
): Promise<string> {
  const tenantId = resolveTenantId(actor);
  await executor.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
  return tenantId;
}