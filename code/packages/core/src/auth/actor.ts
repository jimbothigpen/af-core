/**
 * Lightweight authenticated actor for `@agent-fabric/core/auth` (docs/ARCHITECTURE.md §2.3).
 *
 * Every authentication path (OIDC, local admin, service-local `<svc>_live_*`
 * keys, and `af-keys` `af_live_*` introspection) resolves to an `Actor` that
 * carries a `tenantId` (default `'default'`). The tenant id is propagated into
 * `audit_logs` rows and `@agent-fabric/core/mcp` tool contexts.
 */

/** Tenant id used when an actor does not carry one. */
export const DEFAULT_TENANT_ID = 'default';

/** Normalizes a raw tenant id, falling back to {@link DEFAULT_TENANT_ID}. */
export function normalizeTenantId(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_TENANT_ID;
  const trimmed = raw.trim();
  return trimmed !== '' ? trimmed : DEFAULT_TENANT_ID;
}

/** Structural actor shape shared across auth, audit, and MCP. */
export interface Actor {
  /** Stable subject identifier (user id, key subject, …). */
  subject?: string;
  /** Tenant scope; always present (default `'default'`). */
  tenantId: string;
  /** How the actor authenticated (e.g. `oidc`, `local`, `api_key`, `af_keys`). */
  authMethod?: string;
  /** Roles granted to the actor. */
  roles?: string[];
  /** Scopes granted to the actor. */
  scopes?: string[];
  /** Additive grants (roles/scopes) attached to the actor. */
  grants?: string[];
}

/** Builds an `Actor`, defaulting the tenant id. */
export function createActor(input: Omit<Actor, 'tenantId'> & { tenantId?: string | null }): Actor {
  return { ...input, tenantId: normalizeTenantId(input.tenantId) };
}