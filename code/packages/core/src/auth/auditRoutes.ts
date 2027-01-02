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
import type { FullTextExcerptPart } from '../db/fullText.js';
import { TextFilterError } from '../db/textSearch.js';
import { serviceRightCovers } from '../contract/rights.js';
import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';
import { jsonResponse } from '../ops/response.js';
import { normalizeTenantId, type Actor } from './actor.js';
import {
  NO_STORE_HEADERS,
  routeErrorResponse,
  type RouteErrorContext,
} from './routeSupport.js';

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
  rank?: number;
  excerpt?: string;
  parts?: FullTextExcerptPart[];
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
  /** Optional error hook called on unexpected failures. */
  onError?: (error: unknown, context: RouteErrorContext<'audit'>) => void;
  /**
   * Short lower-case service name. When given, an actor with `<service>:admin`
   * (or `*`) in `scopes` or `grants` may read the audit log.
   */
  service?: string;
  /**
   * Optional resolver returning additional actor IDs for a requested `?actor=`
   * filter value within `tenantId`. The route filters on the requested actor
   * plus the returned IDs.
   */
  actorIds?: (actor: string, tenantId: string) => readonly string[] | Promise<readonly string[]>;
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

function isServiceAdmin(actor: Actor, service?: string): boolean {
  if (!service) return false;
  return [...(actor.scopes ?? []), ...(actor.grants ?? [])].some((held) =>
    serviceRightCovers(service, held, `${service}:admin`),
  );
}

async function resolveCanRead(options: AuditRoutesOptions, actor: Actor): Promise<boolean> {
  if (isServiceAdmin(actor, options.service)) {
    return true;
  }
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
  const item: AuditRouteItem = {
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
  if (record.rank !== undefined) {
    item.rank = record.rank;
    item.excerpt = record.excerpt;
    item.parts = record.parts;
  }
  return item;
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
    const q = searchParams.get('q')?.trim() || undefined;
    const search = searchParams.get('search')?.trim() || undefined;

    if (search !== undefined && q !== undefined) {
      throw new QueryValidationError('search cannot be combined with q', 'invalid_search');
    }
    if (search !== undefined && cursor !== undefined) {
      throw new QueryValidationError('search cannot be combined with cursor', 'invalid_search');
    }

    let actorFilter: string | readonly string[] | undefined = filterActor;
    if (filterActor !== undefined && options.actorIds) {
      const extra = await options.actorIds(filterActor, tenantId);
      actorFilter = [...new Set([filterActor, ...extra])];
    }

    const result = await listAudit(
      options.client,
      {
        tenantId,
        cursor,
        limit,
        search,
        filter: {
          actor: actorFilter,
          action,
          from,
          to,
          q,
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
    return jsonResponse(payload, 200, NO_STORE_HEADERS);
  } catch (error) {
    const mapped =
      error instanceof TextFilterError
        ? new QueryValidationError(error.message, 'invalid_query')
        : error;
    return routeErrorResponse(mapped, options.onError, 'audit', 'Audit service unavailable');
  }
}

/**
 * Single Web-Standard router for audit log listing (`GET <basePath>`).
 */
export function createAuditRoutes(
  options: AuditRoutesOptions,
): (request: Request) => Promise<Response> {
  const normalizedBasePath = (options.basePath ?? '/api/audit').replace(/\/+$/, '') || '/';

  return async function auditRouter(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    if (pathname !== normalizedBasePath) {
      return jsonResponse({ error: 'not_found', message: 'Not found' }, 404, NO_STORE_HEADERS);
    }
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed', message: 'Method not allowed' }, 405, {
        allow: 'GET',
      });
    }
    return handleListAudit(request, options);
  };
}
