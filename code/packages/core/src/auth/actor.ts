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

/** Callbacks for {@link authenticateCoreRouteActor}. */
export interface AuthenticateCoreRouteActorOptions {
  /** Authenticates a request that carries an API key; `null` refuses it. */
  authenticateApiKey: (req: Request) => Promise<Actor | null>;
  /** Authenticates a request without an API key (session cookie). */
  authenticateSession: (req: Request) => Promise<Actor | null>;
  /**
   * Replaces the default test for an API key request, which is the presence of
   * an `Authorization` or `X-API-Key` header.
   */
  isApiKeyHeader?: (req: Request) => boolean;
}

function hasDefaultApiKeyHeader(req: Request): boolean {
  return req.headers.has('authorization') || req.headers.has('x-api-key');
}

/**
 * Returns the `Actor` behind a request that may carry an API key or a session,
 * or `null` when unauthenticated. A request with an API key never falls back to
 * the session. Use `authenticateActor` instead when core should check the key
 * itself and answer a refused key with an error `Response`.
 */
export async function authenticateCoreRouteActor(
  request: Request,
  options: AuthenticateCoreRouteActorOptions,
): Promise<Actor | null> {
  const isApiKey = options.isApiKeyHeader ?? hasDefaultApiKeyHeader;
  return isApiKey(request)
    ? options.authenticateApiKey(request)
    : options.authenticateSession(request);
}

/** Flat actor describing the signed-in user (or anonymous caller) of a request. */
export interface SessionActor {
  /** User id; `null` when there is no signed-in user. */
  userId?: string | null;
  /** Groups of the user. */
  groups: string[];
  /** Suite role of the user. */
  role: 'admin' | 'user' | string;
  /** Whether OIDC is enabled for the deployment. */
  oidcEnabled: boolean;
  /** Tenant scope; always present (default `'default'`). */
  tenantId: string;
}

/** Successful auth check result accepted by {@link actorFromAuth}. */
export interface SessionAuthInput {
  user?: {
    id?: string | null;
    groups?: string[] | null;
    role?: string | null;
    tenantId?: string | null;
  } | null;
  oidcEnabled: boolean;
  /** Takes precedence over `user.tenantId`. */
  tenantId?: string | null;
}

/** Actor for internal work performed with admin rights and no user. */
export const SYSTEM_ADMIN_ACTOR: SessionActor = {
  userId: null,
  groups: [],
  role: 'admin',
  oidcEnabled: false,
  tenantId: DEFAULT_TENANT_ID,
};

/** Builds a {@link SessionActor} from a successful auth check. */
export function actorFromAuth(auth: SessionAuthInput): SessionActor {
  return {
    userId: auth.user?.id ?? null,
    groups: auth.user?.groups || [],
    role: auth.user?.role || 'user',
    oidcEnabled: auth.oidcEnabled,
    tenantId: normalizeTenantId(auth.tenantId ?? auth.user?.tenantId),
  };
}
