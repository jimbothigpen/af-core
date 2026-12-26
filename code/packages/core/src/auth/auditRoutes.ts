/**
 * Web-Standard HTTP handler and router for tenant-scoped audit log listing
 * (`@agent-fabric/core/auth`).
 *
 * Delegates keyset-paginated queries to `listAudit` from `@agent-fabric/core/db`,
 * enforcing authentication, `canRead` authorization, tenant isolation, and
 * `Cache-Control: no-store`.
 */

import type { DbBackend } from '../db/client.js';
import {
  listAudit,
  type AuditLogRecord,
  type DbAuditTarget,
} from '../db/audit.js';
import { PUBLIC_ERROR_SYMBOL, isPublicError } from '../ops/publicErrorMark.js';
import { jsonResponse } from '../ops/response.js';
import { normalizeTenantId, type Actor } from './actor.js';

export interface AuditRouteItem {
  id: string;
  actor: string | null;
  authMethod: string | null;
  resourceType: string | null;
  resourceId: string | null;
  action: string;
  summary: string | null;
  detail: string | null;
  tenantId: string;
  createdAt: string;
}

export interface AuditRoutesResponsePayload {
  items: AuditRouteItem[];
  nextCursor: string | null;
}

export interface AuditRoutesOptions {
  /** Database client or Drizzle handle passed to `listAudit`. */
  client: DbAuditTarget;
  /** Authenticates an incoming request to an `Actor`, or returns `null`. */
  authenticate: (request: Request) => Promise<Actor | null> | Actor | null;
  /** Whether the caller may read the tenant's audit log; defaults to `actor.roles?.includes('admin')`. */
  canRead?: boolean | ((actor: Actor) => boolean | Promise<boolean>);
  /** Optional base path prefix for {@link createAuditRoutes}; when omitted, matches any path. */
  basePath?: string;
  /** Upper bound for `limit`; defaults to `MAX_AUDIT_LIST_LIMIT` (200). */
  maxLimit?: number;
  /** Backend hint when passing a raw Drizzle handle instead of a `DbClient`. */
  backend?: DbBackend;
  /** Optional response mapper for keeping service-specific fields for one release. */
  mapResponse?: (
    payload: AuditRoutesResponsePayload,
    context: { actor: Actor; tenantId: string },
  ) => unknown;
  /** Optional error hook called on unexpected failures. */
  onError?: (error: unknown) => void;
}

class QueryValidationError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 400;
  readonly code: string;
  constructor(message: string, code = 'validation_error') {
    super(message);
    this.name = 'QueryValidationError';
    this.code = code;
  }
}

async function resolveCanRead(options: AuditRoutesOptions, actor: Actor): Promise<boolean> {
  if (typeof options.canRead === 'function') {
    return Boolean(await options.canRead(actor));
  }
  if (typeof options.canRead === 'boolean') {
    return options.canRead;
  }
  return Array.isArray(actor.roles) && actor.roles.includes('admin');
}

function parseOptionalLimit(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new QueryValidationError('limit must be a positive integer', 'invalid_limit');
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new QueryValidationError('limit must be a positive integer', 'invalid_limit');
  }
  return parsed;
}

function parseOptionalDate(raw: string | null, field: 'from' | 'to'): string | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (Number.isNaN(Date.parse(trimmed))) {
    throw new QueryValidationError(`${field} must be a valid ISO date string`, 'invalid_date');
  }
  return trimmed;
}

function toAuditRouteItem(record: AuditLogRecord): AuditRouteItem {
  return {
    id: record.id,
    actor: record.actor,
    authMethod: record.authMethod,
    resourceType: record.resourceType,
    resourceId: record.resourceId,
    action: record.action,
    summary: record.summary,
    detail: record.detail,
    tenantId: record.tenantId,
    createdAt: record.createdAt.toISOString(),
  };
}

/** `GET <basePath>` — lists tenant-scoped audit log entries with keyset cursor pagination. */
export async function handleListAudit(
  request: Request,
  options: AuditRoutesOptions,
): Promise<Response> {
  try {
    const actor = await options.authenticate(request);
    if (!actor) {
      return jsonResponse({ error: 'unauthorized', message: 'Authentication required' }, 401);
    }

    const tenantId = normalizeTenantId(actor.tenantId);
    if (!(await resolveCanRead(options, actor))) {
      return jsonResponse({ error: 'forbidden', message: 'Forbidden' }, 403);
    }

    const searchParams = new URL(request.url).searchParams;
    const cursor = searchParams.get('cursor')?.trim() || undefined;
    const limit = parseOptionalLimit(searchParams.get('limit'));
    const filterActor = searchParams.get('actor')?.trim() || undefined;
    const action = searchParams.get('action')?.trim() || undefined;
    const from = parseOptionalDate(searchParams.get('from'), 'from');
    const to = parseOptionalDate(searchParams.get('to'), 'to');

    const result = await listAudit(
      options.client,
      {
        tenantId,
        cursor,
        limit,
        filter: {
          actor: filterActor,
          action,
          from,
          to,
        },
      },
      {
        maxLimit: options.maxLimit,
        backend: options.backend,
      },
    );

    const payload: AuditRoutesResponsePayload = {
      items: result.items.map(toAuditRouteItem),
      nextCursor: result.nextCursor,
    };
    const body = options.mapResponse ? options.mapResponse(payload, { actor, tenantId }) : payload;
    return jsonResponse(body, 200);
  } catch (error) {
    if (isPublicError(error)) {
      return jsonResponse({ error: error.code, message: error.message }, error.status, {
        'cache-control': 'no-store',
      });
    }
    try {
      if (options.onError) {
        options.onError(error);
      } else {
        const name = error instanceof Error ? error.name : typeof error;
        const code =
          error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined;
        console.warn(`[auditRoutes] error=${name}${code ? ` code=${code}` : ''}`);
      }
    } catch {
      // A failing onError hook must not alter the HTTP response.
    }
    return jsonResponse({ error: 'service_unavailable', message: 'Audit service unavailable' }, 503, {
      'cache-control': 'no-store',
    });
  }
}

/**
 * Single Web-Standard router for audit log listing (`GET <basePath>`).
 */
export function createAuditRoutes(
  options: AuditRoutesOptions,
): (request: Request) => Promise<Response> {
  const normalizedBasePath = options.basePath
    ? options.basePath.replace(/\/+$/, '') || '/'
    : undefined;

  return async function auditRouter(request: Request): Promise<Response> {
    if (normalizedBasePath !== undefined) {
      const pathname = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
      if (pathname !== normalizedBasePath) {
        return jsonResponse({ error: 'not_found', message: 'Not found' }, 404);
      }
    }
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed', message: 'Method not allowed' }, 405, {
        allow: 'GET',
      });
    }
    return handleListAudit(request, options);
  };
}
