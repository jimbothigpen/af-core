/**
 * The HTTP contract every `af-*` service shares: its addresses, the form of
 * lists and the answer for unknown `/api` addresses. The error codes live in
 * `ops/errors.ts` and are exported from `@agent-fabric/core/contract` too.
 */

import { apiError, PublicError } from '../ops/errors.js';

/**
 * Who may call: `public` needs no credential, `signed_in` any signed-in caller,
 * `admin` the admin role (or the route's own `canRead`), `token` a bearer token.
 */
export type ContractRight = 'public' | 'signed_in' | 'admin' | 'token';

export interface ContractMethod {
  right: ContractRight;
  /** Every status the core handler answers, successes and refusals. */
  statuses: readonly number[];
  /** Fields of the JSON body of a successful answer; empty when it has none. */
  fields: readonly string[];
}

export interface ContractRoute {
  path: string;
  /** Set when only services with this feature have the address. */
  when?: 'localLogin' | 'localKeys' | 'oidc';
  methods: Readonly<Record<string, ContractMethod>>;
}

/**
 * Query parameters and answer fields of a list address. All parameters are optional.
 * `search` is the word an HTTP list or a page address searches by, for lists that
 * can be searched; MCP tools call it `query` (`mcpContract.fields`).
 */
export const listContract = Object.freeze({
  query: Object.freeze(['limit', 'cursor'] as const),
  fields: Object.freeze(['items', 'nextCursor'] as const),
  search: Object.freeze({ query: 'q', maxChars: 200 } as const),
});

const method = (right: ContractRight, statuses: readonly number[], fields: readonly string[] = []): ContractMethod => ({
  right,
  statuses,
  fields,
});

const LIST = listContract.fields;

export const httpContract = Object.freeze({
  health: {
    path: '/api/health',
    methods: {
      GET: method('public', [200], ['status', 'service', 'version', 'build', 'commit', 'coreVersion', 'uptimeSeconds', 'timestamp']),
    },
  },
  ready: {
    path: '/api/ready',
    methods: { GET: method('public', [200, 503], ['status', 'service', 'checks', 'timestamp']) },
  },
  capabilities: {
    path: '/api/capabilities',
    methods: { GET: method('public', [200], ['service', 'version', 'runtimeFlags', 'scopes', 'mcpTools', 'config']) },
  },
  openapi: {
    path: '/api/openapi.json',
    methods: { GET: method('public', [200], ['openapi', 'info', 'paths']) },
  },
  session: {
    path: '/api/auth/session',
    methods: { GET: method('public', [200, 403, 405, 503], ['authenticated', 'user']) },
  },
  authCapabilities: {
    path: '/api/auth/capabilities',
    methods: { GET: method('public', [200, 405, 503], ['local', 'oidc', 'bootstrap']) },
  },
  login: {
    path: '/api/auth/login',
    when: 'localLogin',
    methods: {
      POST: method('public', [200, 400, 401, 403, 405, 408, 413, 415, 429, 503], ['authenticated', 'user']),
    },
  },
  logout: {
    path: '/api/auth/logout',
    methods: { POST: method('public', [204, 405, 503]) },
  },
  oidcLogin: {
    path: '/api/auth/oidc/login',
    when: 'oidc',
    methods: { GET: method('public', [302, 405, 502]) },
  },
  oidcCallback: {
    path: '/api/auth/oidc/callback',
    when: 'oidc',
    methods: { GET: method('public', [302, 400, 401, 403, 405, 502, 503]) },
  },
  oidcLogout: {
    path: '/api/auth/oidc/logout',
    when: 'oidc',
    methods: { POST: method('public', [204, 303, 405, 503]) },
  },
  localUsers: {
    path: '/api/auth/local-users',
    when: 'localLogin',
    methods: {
      GET: method('admin', [200, 400, 401, 403, 405, 429, 501], LIST),
      POST: method('admin', [201, 400, 401, 403, 405, 409, 413, 429], ['user']),
    },
  },
  localUser: {
    path: '/api/auth/local-users/{id}',
    when: 'localLogin',
    methods: { PATCH: method('admin', [200, 400, 401, 403, 404, 405, 413, 429, 501], ['user']) },
  },
  localUserResetPassword: {
    path: '/api/auth/local-users/{id}/reset-password',
    when: 'localLogin',
    methods: { POST: method('admin', [200, 400, 401, 403, 404, 405, 413, 429, 501], ['ok', 'user']) },
  },
  localUserPassword: {
    path: '/api/auth/local-users/password',
    when: 'localLogin',
    methods: { POST: method('signed_in', [200, 400, 401, 403, 405, 413, 429, 501], ['ok']) },
  },
  keys: {
    path: '/api/keys',
    when: 'localKeys',
    methods: {
      GET: method('signed_in', [200, 400, 401, 405, 503], LIST),
      POST: method('signed_in', [201, 400, 401, 403, 405, 413, 503], ['id', 'name', 'prefix', 'scopes', 'createdAt', 'key']),
    },
  },
  key: {
    path: '/api/keys/{id}',
    when: 'localKeys',
    methods: { DELETE: method('signed_in', [200, 204, 401, 403, 404, 405, 409, 503], ['id', 'name', 'prefix', 'revokedAt']) },
  },
  userPreferences: {
    path: '/api/user/preferences',
    methods: {
      GET: method('signed_in', [200, 401, 403, 405, 503], ['preferences']),
      PATCH: method('signed_in', [200, 400, 401, 403, 405, 413, 503], ['preferences']),
    },
  },
  audit: {
    path: '/api/audit',
    methods: { GET: method('admin', [200, 400, 401, 403, 404, 405, 503], LIST) },
  },
  providers: {
    path: '/api/providers',
    methods: {
      GET: method('admin', [200, 401, 403, 405, 503], ['providers', 'types']),
      POST: method('admin', [201, 400, 401, 403, 405, 413, 503], ['id', 'name', 'type', 'config', 'chatModels', 'embeddingModels', 'status']),
    },
  },
  provider: {
    path: '/api/providers/{id}',
    methods: {
      PATCH: method('admin', [200, 400, 401, 403, 404, 405, 413, 503], ['id', 'name', 'type', 'config', 'chatModels', 'embeddingModels', 'status']),
      DELETE: method('admin', [200, 401, 403, 404, 405, 503], ['id', 'deleted']),
    },
  },
  providerModels: {
    path: '/api/providers/{id}/models',
    methods: {
      POST: method('admin', [201, 400, 401, 403, 404, 405, 413, 503], ['providerId', 'type', 'key', 'name']),
      DELETE: method('admin', [200, 400, 401, 403, 404, 405, 503], ['providerId', 'type', 'key', 'deleted']),
    },
  },
  modelRoles: {
    path: '/api/model-roles',
    methods: {
      GET: method('admin', [200, 401, 403, 405, 503], ['definitions', 'roles']),
      PUT: method('admin', [200, 400, 401, 403, 405, 409, 413, 503], ['definitions', 'roles']),
    },
  },
  modelRolesTest: {
    path: '/api/model-roles/test',
    methods: {
      POST: method('admin', [200, 400, 401, 403, 405, 413, 503], ['ok', 'latencyMs']),
    },
  },
  mcpServers: {
    path: '/api/mcp-servers',
    methods: {
      GET: method('signed_in', [200, 400, 401, 403, 405, 503], [...LIST, 'usedBy']),
      POST: method('signed_in', [201, 400, 401, 403, 405, 413, 503], ['id', 'name', 'url', 'scope', 'hasAuthHeader']),
    },
  },
  mcpServer: {
    path: '/api/mcp-servers/{id}',
    methods: {
      PATCH: method('signed_in', [200, 400, 401, 403, 404, 405, 413, 503], ['id', 'name', 'url', 'scope', 'hasAuthHeader']),
      DELETE: method('signed_in', [200, 401, 403, 404, 405, 503], ['id', 'deleted']),
    },
  },
  mcpServersTest: {
    path: '/api/mcp-servers/test',
    methods: { POST: method('signed_in', [200, 400, 401, 403, 404, 405, 413, 503], ['ok', 'message', 'tools']) },
  },
  mcp: {
    path: '/api/mcp',
    methods: { POST: method('token', [200, 202, 400, 401, 403, 404, 405, 413, 429, 500, 503], ['jsonrpc']) },
  },
} satisfies Record<string, ContractRoute>) as Readonly<Record<HttpContractName, ContractRoute>>;

export type HttpContractName =
  | 'health'
  | 'ready'
  | 'capabilities'
  | 'openapi'
  | 'session'
  | 'authCapabilities'
  | 'login'
  | 'logout'
  | 'oidcLogin'
  | 'oidcCallback'
  | 'oidcLogout'
  | 'localUsers'
  | 'localUser'
  | 'localUserResetPassword'
  | 'localUserPassword'
  | 'keys'
  | 'key'
  | 'userPreferences'
  | 'audit'
  | 'providers'
  | 'provider'
  | 'providerModels'
  | 'modelRoles'
  | 'modelRolesTest'
  | 'mcpServers'
  | 'mcpServer'
  | 'mcpServersTest'
  | 'mcp';

/**
 * Handler for a catch-all `/api/*` route: an unknown address answers `404`
 * `{ error: 'not_found', message }` instead of the framework's HTML page.
 */
export function createNotFoundRoute(): (request?: Request) => Response {
  return function notFoundRoute(request?: Request): Response {
    const response = apiError(404, 'not_found', 'Not found');
    return request?.method === 'HEAD' ? new Response(null, response) : response;
  };
}

/**
 * Cuts one page out of a list in stable order, as `limit` and `cursor` ask.
 * Without `limit` the whole rest is returned: there is no default limit.
 * Throws a `PublicError` (`invalid_limit`, `invalid_cursor`) on bad values.
 */
export function paginateList<T extends { id: string }>(
  items: readonly T[],
  searchParams: URLSearchParams,
): { items: T[]; nextCursor: string | null } {
  const rawLimit = searchParams.get('limit')?.trim();
  let limit: number | undefined;
  if (rawLimit) {
    limit = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1) {
      throw new PublicError(400, 'invalid_limit', 'limit must be a positive integer');
    }
  }

  const cursor = searchParams.get('cursor')?.trim();
  let start = 0;
  if (cursor) {
    const after = Buffer.from(cursor, 'base64url').toString('utf8');
    const index = items.findIndex((item) => item.id === after);
    if (index === -1) throw new PublicError(400, 'invalid_cursor', 'Invalid pagination cursor');
    start = index + 1;
  }

  const page = items.slice(start, limit === undefined ? undefined : start + limit);
  const more = start + page.length < items.length;
  return { items: page, nextCursor: more ? Buffer.from(page.at(-1)!.id, 'utf8').toString('base64url') : null };
}
