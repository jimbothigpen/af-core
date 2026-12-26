/**
 * Shared audit log list panel for `@agent-fabric/core/ui`.
 *
 * Renders tenant-scoped audit entries in a `DataTable` with actor, action, and
 * time-range filters, cursor-based "Load more" pagination, and local-timezone
 * timestamps with full timestamps in `title`.
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { cx } from './cx.js';
import {
  Button,
  DataTable,
  Input,
  RequestState,
  Toolbar,
  type DataTableColumn,
} from './primitives.js';

export interface AuditListItem {
  id: string;
  actor: string | null;
  authMethod?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  action: string;
  summary?: string | null;
  detail?: string | null;
  tenantId?: string;
  createdAt: string;
}

export interface AuditListQuery {
  cursor?: string;
  actor?: string;
  action?: string;
  from?: string;
  to?: string;
  limit?: number;
}

export interface AuditListResult<T extends AuditListItem = AuditListItem> {
  items: T[];
  nextCursor: string | null;
}

export interface AuditApi<T extends AuditListItem = AuditListItem> {
  list(query?: AuditListQuery): Promise<AuditListResult<T>>;
}

export interface AuditPanelProps<T extends AuditListItem = AuditListItem> {
  api: AuditApi<T>;
  renderDetail?: (item: T) => ReactNode;
  className?: string;
}

interface AuditFilters {
  actor?: string;
  action?: string;
  from?: string;
  to?: string;
}

async function readApiError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown };
    if (typeof body.message === 'string' && body.message.trim() !== '') return body.message;
    if (typeof body.error === 'string' && body.error.trim() !== '') return body.error;
  } catch {
    /* ignore non-JSON body */
  }
  return `Request failed (${res.status})`;
}

/**
 * Creates a default `AuditApi` client backed by `GET <baseUrl>`.
 */
export function auditApi<T extends AuditListItem = AuditListItem>(
  baseUrl = '/api/audit',
): AuditApi<T> {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '') || '/';

  return {
    async list(query: AuditListQuery = {}): Promise<AuditListResult<T>> {
      const params = new URLSearchParams();
      if (query.cursor) params.set('cursor', query.cursor);
      if (query.actor) params.set('actor', query.actor);
      if (query.action) params.set('action', query.action);
      if (query.from) params.set('from', query.from);
      if (query.to) params.set('to', query.to);
      if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
        params.set('limit', String(query.limit));
      }

      const qs = params.toString();
      const url = qs ? `${normalizedBaseUrl}?${qs}` : normalizedBaseUrl;
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error(await readApiError(res));
      }
      const body = (await res.json()) as Partial<AuditListResult<T>> | null;
      if (!body || !Array.isArray(body.items)) {
        throw new Error('Unexpected reply from the audit list');
      }
      return {
        items: body.items,
        nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null,
      };
    },
  };
}

function formatAuditTime(value: string): { label: string; title: string } {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return { label: value, title: value };
  }
  const label = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
  const fullLocal = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'full',
    timeStyle: 'long',
  }).format(date);
  return {
    label,
    title: `${fullLocal} (${date.toISOString()})`,
  };
}

function toFilterIso(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return trimmed;
  return new Date(parsed).toISOString();
}

function formatResource(item: AuditListItem): string {
  if (item.resourceType && item.resourceId) {
    return `${item.resourceType}:${item.resourceId}`;
  }
  return item.resourceType ?? item.resourceId ?? '—';
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function AuditPanel<T extends AuditListItem = AuditListItem>({
  api,
  renderDetail,
  className,
}: AuditPanelProps<T>): ReactNode {
  const apiRef = useRef(api);
  apiRef.current = api;

  const renderDetailRef = useRef(renderDetail);
  renderDetailRef.current = renderDetail;

  const requestSeqRef = useRef(0);

  const [actorInput, setActorInput] = useState('');
  const [actionInput, setActionInput] = useState('');
  const [fromInput, setFromInput] = useState('');
  const [toInput, setToInput] = useState('');
  const [appliedFilters, setAppliedFilters] = useState<AuditFilters>({});

  const [items, setItems] = useState<T[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const loadFirstPage = useCallback(async (filters: AuditFilters): Promise<void> => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);
    setItems([]);
    setNextCursor(null);

    try {
      const result = await apiRef.current.list({
        actor: filters.actor,
        action: filters.action,
        from: filters.from,
        to: filters.to,
      });
      if (seq !== requestSeqRef.current) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error('Unexpected reply from the audit list');
      }
      setItems(result.items);
      setNextCursor(result.nextCursor ?? null);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setError(toErrorMessage(err));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadFirstPage(appliedFilters);
  }, [appliedFilters, loadFirstPage]);

  const handleLoadMore = async (): Promise<void> => {
    if (!nextCursor || loading || loadingMore) return;
    const seq = ++requestSeqRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);

    try {
      const result = await apiRef.current.list({
        cursor: nextCursor,
        actor: appliedFilters.actor,
        action: appliedFilters.action,
        from: appliedFilters.from,
        to: appliedFilters.to,
      });
      if (seq !== requestSeqRef.current) return;
      if (!result || !Array.isArray(result.items)) {
        throw new Error('Unexpected reply from the audit list');
      }
      setItems((prev) => [...prev, ...result.items]);
      setNextCursor(result.nextCursor ?? null);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setLoadMoreError(toErrorMessage(err));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoadingMore(false);
      }
    }
  };

  const handleFilterSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setAppliedFilters({
      actor: actorInput.trim() || undefined,
      action: actionInput.trim() || undefined,
      from: toFilterIso(fromInput),
      to: toFilterIso(toInput),
    });
  };

  const handleResetFilters = (): void => {
    setActorInput('');
    setActionInput('');
    setFromInput('');
    setToInput('');
    setAppliedFilters({});
  };

  const hasDraftInput = Boolean(actorInput || actionInput || fromInput || toInput);
  const hasActiveFilters = Boolean(
    appliedFilters.actor || appliedFilters.action || appliedFilters.from || appliedFilters.to,
  );

  const columns = useMemo<DataTableColumn<T>[]>(
    () => [
      {
        key: 'createdAt',
        header: 'Time',
        render: (row) => {
          const { label, title } = formatAuditTime(row.createdAt);
          return (
            <time dateTime={row.createdAt} title={title} className="whitespace-nowrap">
              {label}
            </time>
          );
        },
      },
      {
        key: 'actor',
        header: 'Actor',
        render: (row) => row.actor ?? '—',
      },
      {
        key: 'action',
        header: 'Action',
        render: (row) => <span className="font-mono text-xs">{row.action}</span>,
      },
      {
        key: 'resource',
        header: 'Resource',
        render: (row) => formatResource(row),
      },
      {
        key: 'detail',
        header: 'Detail',
        render: (row) =>
          renderDetailRef.current
            ? renderDetailRef.current(row)
            : (row.summary ?? row.detail ?? '—'),
      },
    ],
    [],
  );

  return (
    <div data-component="audit-panel" className={cx('space-y-4', className)}>
      <form onSubmit={handleFilterSubmit}>
        <Toolbar
          actions={
            <>
              <Button type="submit" variant="primary" size="sm">
                Filter
              </Button>
              {hasDraftInput || hasActiveFilters ? (
                <Button type="button" variant="secondary" size="sm" onClick={handleResetFilters}>
                  Clear
                </Button>
              ) : null}
            </>
          }
        >
          <Input
            label="Actor"
            value={actorInput}
            onChange={(event) => setActorInput(event.target.value)}
            placeholder="Filter by actor"
          />
          <Input
            label="Action"
            value={actionInput}
            onChange={(event) => setActionInput(event.target.value)}
            placeholder="Filter by action"
          />
          <Input
            label="From"
            type="datetime-local"
            value={fromInput}
            onChange={(event) => setFromInput(event.target.value)}
          />
          <Input
            label="To"
            type="datetime-local"
            value={toInput}
            onChange={(event) => setToInput(event.target.value)}
          />
        </Toolbar>
      </form>

      <RequestState
        loading={loading}
        error={error}
        onRetry={() => void loadFirstPage(appliedFilters)}
        empty={!loading && !error && items.length === 0}
        emptyTitle="No audit entries"
        emptyDescription={
          hasActiveFilters
            ? 'No audit entries match the current filters.'
            : 'Audit events will appear here once recorded.'
        }
        emptyAction={
          hasActiveFilters ? (
            <Button variant="secondary" size="sm" onClick={handleResetFilters}>
              Clear filters
            </Button>
          ) : undefined
        }
      >
        <div className="space-y-3">
          <DataTable columns={columns} rows={items} getRowKey={(row) => row.id} />
          {loadMoreError ? (
            <p role="alert" className="text-sm text-af-status-error">
              {loadMoreError}
            </p>
          ) : null}
          {nextCursor !== null ? (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="secondary"
                busy={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                Load more
              </Button>
            </div>
          ) : null}
        </div>
      </RequestState>
    </div>
  );
}
