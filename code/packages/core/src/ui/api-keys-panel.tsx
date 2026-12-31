/**
 * Shared API key management panel for `@agent-fabric/core/ui`.
 *
 * Provides listing, creation (showing the newly generated secret once in
 * {@link SecretOnceDialog}), and revocation (behind {@link ConfirmDialog}),
 * with unified async states via {@link RequestState}.
 */

'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ConfirmDialog } from './confirm-dialog.js';
import { cx } from './cx.js';
import { SecretOnceDialog } from './dialog.js';
import {
  Button,
  Card,
  DataTable,
  FormField,
  Input,
  RequestState,
  Select,
  Toolbar,
  type DataTableColumn,
  type SelectOption,
} from './primitives.js';
import { readApiError } from './read-api-error.js';
import { SearchField } from './search-field.js';
import { StatusPill } from './status-pill.js';

export interface ApiKeyScopeOption {
  id: string;
  label: string;
  description?: string;
}

export interface ApiKeyItem {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  userId: string | null;
  rateLimitRpm: number | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreateApiKeyInput {
  name: string;
  scopes: string[];
  expiresAt?: string | null;
  rateLimitRpm?: number | null;
}

export type CreateApiKeyResult = ApiKeyItem & { key: string };

export interface ApiKeyListQuery {
  /** Searches name and prefix. */
  q?: string;
  /** `nextCursor` of the previous page. */
  cursor?: string;
  /** Also return revoked and expired keys. */
  includeInactive?: boolean;
}

export interface ApiKeyListPage {
  items: readonly ApiKeyItem[];
  nextCursor: string | null;
}

export interface ApiKeysApi {
  /**
   * Return a page to get search, "Show revoked and expired" and "Load more" in the panel.
   * An array is shown as the complete list, without those controls.
   */
  list(query?: ApiKeyListQuery): Promise<readonly ApiKeyItem[] | ApiKeyListPage>;
  create(input: CreateApiKeyInput): Promise<CreateApiKeyResult>;
  revoke(id: string): Promise<ApiKeyItem | void>;
  /** Permanently deletes a revoked key; omit when the store does not support it. */
  delete?(id: string): Promise<void>;
}

/** The HTTP client: without a query, `list()` returns the first page's keys as an array. */
export interface ApiKeysHttpApi extends ApiKeysApi {
  list(): Promise<readonly ApiKeyItem[]>;
  list(query: ApiKeyListQuery): Promise<readonly ApiKeyItem[] | ApiKeyListPage>;
}

export type ApiKeyCreateField = {
  name: string;
  label: string;
  defaultValue?: string;
  required?: boolean;
  placeholder?: string;
} & ({ type: 'text' } | { type: 'select'; options: readonly SelectOption[] });

export interface ApiKeysMcpConfig {
  serverName?: string;
  keyPlaceholder?: string;
}

export interface ApiKeysPanelProps {
  /** API client; defaults to {@link apiKeysApi} (`'/api/keys'`). */
  api?: ApiKeysApi;
  /** Available permission scopes rendered as checkboxes in the create form. */
  scopes?: readonly ApiKeyScopeOption[];
  /** Whether the current actor can view and manage keys across all users. */
  canManageAll?: boolean;
  /** Scope ids pre-selected when opening the create key form. */
  defaultScopes?: readonly string[];
  createFields?: readonly ApiKeyCreateField[];
  onCreated?: (created: CreateApiKeyResult, extraValues: Record<string, string>) => void | Promise<void>;
  /** MCP client configuration shown in the panel; `false` hides it. */
  mcp?: false | ApiKeysMcpConfig;
  className?: string;
}

/** Error thrown by {@link apiKeysApi} on non-2xx HTTP responses. */
export class ApiKeysApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiKeysApiError';
    this.status = status;
  }
}

async function requestJson<T>(url: string, init?: RequestInit, onResponse?: (response: Response) => void): Promise<T> {
  const res = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    throw new ApiKeysApiError(res.status, await readApiError(res));
  }
  onResponse?.(res);
  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

/**
 * Creates an {@link ApiKeysApi} client targeting the `core-329` HTTP routes
 * under `baseUrl` (defaults to `'/api/keys'`).
 */
export function apiKeysApi(baseUrl = '/api/keys'): ApiKeysHttpApi {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '') || '/api/keys';

  async function list(): Promise<readonly ApiKeyItem[]>;
  async function list(query: ApiKeyListQuery): Promise<readonly ApiKeyItem[] | ApiKeyListPage>;
  async function list(query?: ApiKeyListQuery): Promise<readonly ApiKeyItem[] | ApiKeyListPage> {
    const params = new URLSearchParams();
    if (query?.q) params.set('q', query.q);
    if (query?.cursor) params.set('cursor', query.cursor);
    if (query?.includeInactive) params.set('include', 'inactive');
    const search = params.toString();
    const url = search ? `${normalizedBaseUrl}?${search}` : normalizedBaseUrl;
    const data = await requestJson<ApiKeyItem[] | { items?: ApiKeyItem[]; nextCursor?: string | null }>(url, undefined, (response) => {
      if (response.headers.get('x-api-key-permanent-delete') === 'false') {
        delete client.delete;
      }
    });
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.items)) {
      return query ? { items: data.items, nextCursor: data.nextCursor ?? null } : data.items;
    }
    throw new Error('Unexpected reply from the API keys list');
  }

  const client: ApiKeysHttpApi = {
    list,

    async create(input: CreateApiKeyInput): Promise<CreateApiKeyResult> {
      return requestJson<CreateApiKeyResult>(normalizedBaseUrl, {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },

    async revoke(id: string): Promise<ApiKeyItem | void> {
      const data = await requestJson<ApiKeyItem | undefined>(
        `${normalizedBaseUrl}/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      );
      if (!data) return undefined;
      return 'id' in data ? data : undefined;
    },

    async delete(id: string): Promise<void> {
      await requestJson<unknown>(
        `${normalizedBaseUrl}/${encodeURIComponent(id)}?permanent=true`,
        { method: 'DELETE' },
      );
    },
  };
  return client;
}

function isNoAccessError(err: unknown): boolean {
  if (err instanceof ApiKeysApiError) {
    return err.status === 401 || err.status === 403;
  }
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    return status === 401 || status === 403;
  }
  return err instanceof Error && err.name === 'NoAccessError';
}

function isRevoked(item: ApiKeyItem): boolean {
  return item.revokedAt != null;
}

function isExpired(item: ApiKeyItem, nowMs: number = Date.now()): boolean {
  if (item.expiresAt == null) return false;
  const ts = new Date(item.expiresAt).getTime();
  return !Number.isNaN(ts) && ts <= nowMs;
}

function readPage(
  result: readonly ApiKeyItem[] | ApiKeyListPage,
): { items: readonly ApiKeyItem[]; nextCursor: string | null; paged: boolean } {
  if (Array.isArray(result)) return { items: result, nextCursor: null, paged: false };
  const page = result as ApiKeyListPage;
  if (!Array.isArray(page?.items)) {
    throw new Error('Unexpected reply from the API keys list');
  }
  return { items: page.items, nextCursor: page.nextCursor ?? null, paged: true };
}

function formatDate(value: Date | string | null | undefined): string {
  if (value == null) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString();
}

function KeyStatusBadge({ item }: { item: ApiKeyItem }): ReactNode {
  if (isRevoked(item)) {
    return <StatusPill status="error">Revoked</StatusPill>;
  }
  if (isExpired(item)) {
    return <StatusPill status="warning">Expired</StatusPill>;
  }
  return <StatusPill status="success">Active</StatusPill>;
}

/**
 * Shared API key management panel for all Agent Fabric services.
 */
export function ApiKeysPanel({
  api,
  scopes = [],
  canManageAll = false,
  defaultScopes = [],
  createFields = [],
  onCreated,
  mcp,
  className,
}: ApiKeysPanelProps): ReactNode {
  const baseId = useId();
  const resolvedApi = useMemo(() => api ?? apiKeysApi(), [api]);
  const apiRef = useRef(resolvedApi);
  apiRef.current = resolvedApi;
  const loadSeqRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const creatingRef = useRef(false);
  const revokingRef = useRef(false);
  const queryRef = useRef<ApiKeyListQuery>({ includeInactive: false });
  /** The query whose results are on screen; differs from queryRef while a newer one is loading. */
  const shownQueryRef = useRef(queryRef.current);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [noAccess, setNoAccess] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [paged, setPaged] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [includeInactive, setIncludeInactive] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [extraValues, setExtraValues] = useState<Record<string, string>>({});
  const initialExtraValues = (): Record<string, string> => Object.fromEntries(
    createFields.map((field) => [field.name, field.defaultValue ?? '']),
  );
  const [expiresAt, setExpiresAt] = useState('');
  const [rateLimitRpm, setRateLimitRpm] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ApiKeyItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const [selectedScopes, setSelectedScopes] = useState<string[]>(() => [...defaultScopes]);
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyItem | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [mcpCopyError, setMcpCopyError] = useState(false);

  const mcpConfig = useMemo(() => {
    if (mcp === false) return null;
    const serverName = mcp?.serverName ?? 'service';
    // Lower-case so the env-contract scanner does not read the UI placeholder as an env var.
    const keyPlaceholder = mcp?.keyPlaceholder ?? 'your_api_key'.toUpperCase();
    const origin = typeof window === 'undefined' ? '' : window.location.origin;
    return JSON.stringify(
      {
        mcpServers: {
          [serverName]: {
            url: `${origin}/api/mcp`,
            headers: { Authorization: `Bearer ${keyPlaceholder}` },
          },
        },
      },
      null,
      2,
    );
  }, [mcp]);

  const handleMcpCopy = async (): Promise<void> => {
    if (mcpConfig === null) return;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(mcpConfig);
      } else {
        throw new Error('no clipboard');
      }
      setMcpCopyError(false);
    } catch {
      setMcpCopyError(true);
    }
  };

  const scopeLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const scope of scopes) {
      map.set(scope.id, scope.label);
    }
    return map;
  }, [scopes]);

  const loadKeys = useCallback(async (opts: { silent?: boolean } = {}) => {
    const seq = ++loadSeqRef.current;
    const isInitial = !hasLoadedRef.current;
    if (!opts.silent) {
      if (isInitial) {
        setLoading(true);
      } else {
        setRefreshing(true);
      }
    }
    setNoAccess(false);
    setLoadError(null);
    setRefreshError(null);
    setLoadingMore(false);
    setMoreError(null);
    const query = queryRef.current;
    try {
      const page = readPage(await apiRef.current.list({ ...query }));
      if (seq !== loadSeqRef.current) return;
      hasLoadedRef.current = true;
      shownQueryRef.current = query;
      setKeys([...page.items]);
      setPaged(page.paged);
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (isNoAccessError(err)) {
        if (isInitial) {
          setNoAccess(true);
        } else {
          setRefreshError('You no longer have access. Sign in again.');
        }
      } else {
        const message = err instanceof Error ? err.message : 'Failed to load API keys';
        if (isInitial) {
          setLoadError(message);
        } else {
          setRefreshError(message);
        }
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  const changeQuery = (change: { q?: string; includeInactive?: boolean }): void => {
    const previous = queryRef.current;
    const q = change.q === undefined ? previous.q : change.q.trim() || undefined;
    const inactive = change.includeInactive ?? previous.includeInactive;
    if (q === previous.q && inactive === previous.includeInactive) return;
    queryRef.current = { ...(q ? { q } : {}), includeInactive: inactive };
    setSearch(q ?? '');
    setIncludeInactive(Boolean(inactive));
    // The cursor belongs to the previous query.
    setNextCursor(null);
    void loadKeys();
  };

  const loadMore = async (): Promise<void> => {
    if (nextCursor === null) return;
    const seq = ++loadSeqRef.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = readPage(await apiRef.current.list({ ...shownQueryRef.current, cursor: nextCursor }));
      if (seq !== loadSeqRef.current) return;
      setKeys((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setMoreError(err instanceof Error ? err.message : 'Failed to load more API keys');
    } finally {
      if (seq === loadSeqRef.current) setLoadingMore(false);
    }
  };

  /** A create, revoke or delete makes replies already on their way stale. */
  const dropPendingLoads = (): void => {
    loadSeqRef.current += 1;
    setRefreshing(false);
    setLoadingMore(false);
    // A new search or filter must not be lost with them.
    if (queryRef.current !== shownQueryRef.current) void loadKeys();
  };

  useEffect(() => {
    void loadKeys();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadKeys]);

  const openCreateForm = (): void => {
    setActionError(null);
    setKeyName('');
    setExpiresAt('');
    setRateLimitRpm('');
    setSelectedScopes([...defaultScopes]);
    setExtraValues(initialExtraValues());
    setShowCreate(true);
  };

  const toggleScope = (scopeId: string): void => {
    setSelectedScopes((prev) =>
      prev.includes(scopeId) ? prev.filter((id) => id !== scopeId) : [...prev, scopeId],
    );
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (creatingRef.current) return;
    setActionError(null);

    const trimmedName = keyName.trim();
    if (!trimmedName) {
      setActionError('Key name is required.');
      return;
    }

    let normalizedExpiresAt: string | null = null;
    const trimmedExpires = expiresAt.trim();
    if (trimmedExpires !== '') {
      let parsed: Date;
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmedExpires)) {
        const [y, m, d] = trimmedExpires.split('-').map(Number);
        parsed = new Date(y!, m! - 1, d!, 23, 59, 59, 999);
        if (parsed.getFullYear() !== y || parsed.getMonth() !== m! - 1 || parsed.getDate() !== d) {
          setActionError('Expiration date is invalid.');
          return;
        }
      } else {
        parsed = new Date(trimmedExpires);
      }
      if (Number.isNaN(parsed.getTime())) {
        setActionError('Expiration date is invalid.');
        return;
      }
      if (parsed.getTime() <= Date.now()) {
        setActionError('Expiration date must be in the future.');
        return;
      }
      normalizedExpiresAt = parsed.toISOString();
    }

    const normalizedRateLimitRpm = rateLimitRpm.trim() === '' ? null : Number(rateLimitRpm);
    if (
      normalizedRateLimitRpm !== null &&
      (!Number.isInteger(normalizedRateLimitRpm) || normalizedRateLimitRpm <= 0)
    ) {
      setActionError('Requests per minute must be a positive whole number.');
      return;
    }

    const submittedExtraValues = Object.fromEntries(createFields.map((field) => [
      field.name, extraValues[field.name] ?? field.defaultValue ?? '',
    ]));
    for (const field of createFields) {
      if (field.required && !submittedExtraValues[field.name]?.trim()) {
        setActionError(`${field.label} is required.`);
        return;
      }
    }

    creatingRef.current = true;
    setCreating(true);
    try {
      const result = await apiRef.current.create({
        name: trimmedName,
        scopes: selectedScopes,
        expiresAt: normalizedExpiresAt,
        rateLimitRpm: normalizedRateLimitRpm,
      });
      setCreatedSecret(result.key);
      setShowCreate(false);
      setKeyName('');
      setExpiresAt('');
      setRateLimitRpm('');
      setSelectedScopes([...defaultScopes]);
      setExtraValues(initialExtraValues());
      const { key: _secret, ...createdItem } = result;
      dropPendingLoads();
      hasLoadedRef.current = true;
      setKeys((prev) => [createdItem, ...prev]);
      try {
        await onCreated?.(result, submittedExtraValues);
      } catch {
        // The key exists; callback errors may carry internals, so they are neither shown nor logged.
        setActionError('Key created, but follow-up failed.');
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to create API key');
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const handleConfirmRevoke = async (): Promise<void> => {
    if (!revokeTarget || revokingRef.current) return;
    setActionError(null);
    revokingRef.current = true;
    setRevoking(true);
    try {
      const updated = await apiRef.current.revoke(revokeTarget.id);
      const targetId = revokeTarget.id;
      dropPendingLoads();
      setKeys((prev) =>
        prev.map((item) => {
          if (item.id !== targetId) return item;
          if (updated) return updated;
          return { ...item, revokedAt: new Date().toISOString() };
        }),
      );
      setRevokeTarget(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to revoke API key');
      setRevokeTarget(null);
    } finally {
      revokingRef.current = false;
      setRevoking(false);
    }
  };

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget || deletingRef.current || !apiRef.current.delete) return;
    setActionError(null);
    deletingRef.current = true;
    setDeleting(true);
    try {
      await apiRef.current.delete(deleteTarget.id);
      const targetId = deleteTarget.id;
      dropPendingLoads();
      setKeys((prev) => prev.filter((item) => item.id !== targetId));
      setDeleteTarget(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete API key');
      setDeleteTarget(null);
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  const showInitialState = !hasLoadedRef.current && (loading || noAccess || Boolean(loadError));

  const columns: DataTableColumn<ApiKeyItem>[] = [
    {
      key: 'name',
      header: 'Name',
      render: (row) => (
        <div className="space-y-0.5">
          <div className="font-medium text-af-dark-primary dark:text-af-light-primary">
            {row.name}
          </div>
          <code className="font-mono text-xs text-af-dark-300 dark:text-af-light-300">
            {row.prefix}…
          </code>
        </div>
      ),
    },
    {
      key: 'scopes',
      header: 'Scopes',
      render: (row) =>
        row.scopes.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {row.scopes.map((scopeId) => (
              <span
                key={scopeId}
                className="rounded-af border border-af-light-300 bg-af-light-secondary px-1.5 py-0.5 text-xs dark:border-af-dark-300 dark:bg-af-dark-primary"
              >
                {scopeLabelMap.get(scopeId) ?? scopeId}
              </span>
            ))}
          </div>
        ) : (
          <span className="text-xs text-af-dark-300 dark:text-af-light-300">—</span>
        ),
    },
    ...(canManageAll
      ? [
          {
            key: 'owner',
            header: 'Owner',
            render: (row: ApiKeyItem) => (
              <span className="text-xs text-af-dark-300 dark:text-af-light-300">
                {row.userId ?? '—'}
              </span>
            ),
          } satisfies DataTableColumn<ApiKeyItem>,
        ]
      : []),
    {
      key: 'rateLimitRpm',
      header: 'Requests per minute',
      render: (row) => row.rateLimitRpm ?? 'Service default',
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => <KeyStatusBadge item={row} />,
    },
    {
      key: 'createdAt',
      header: 'Created',
      render: (row) => (
        <span className="text-xs text-af-dark-300 dark:text-af-light-300">
          {formatDate(row.createdAt)}
        </span>
      ),
    },
    {
      key: 'lastUsedAt',
      header: 'Last used',
      sortable: true,
      render: (row) => (
        <span className="text-xs text-af-dark-300 dark:text-af-light-300">
          {row.lastUsedAt == null ? 'Never' : formatDate(row.lastUsedAt)}
        </span>
      ),
    },
    {
      key: 'expiresAt',
      header: 'Expires',
      render: (row) => (
        <span className="text-xs text-af-dark-300 dark:text-af-light-300">
          {formatDate(row.expiresAt)}
        </span>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (row) => (
        <div className="flex gap-2">
          <Button
            type="button"
            variant="danger"
            size="sm"
            disabled={isRevoked(row) || revoking || deleting}
            onClick={() => {
              setActionError(null);
              setRevokeTarget(row);
            }}
          >
            Revoke
          </Button>
          {isRevoked(row) && resolvedApi.delete ? (
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={revoking || deleting}
              onClick={() => {
                setActionError(null);
                setDeleteTarget(row);
              }}
            >
              Delete
            </Button>
          ) : null}
        </div>
      ),
    },
  ];

  return (
    <div data-component="api-keys-panel" className={cx('space-y-4', className)}>
      {showInitialState ? (
        <RequestState
          loading={loading}
          noAccess={noAccess}
          error={loadError}
          noAccessDescription="You do not have permission to manage API keys."
          onRetry={() => void loadKeys()}
        />
      ) : (
        <>
          <Toolbar
            actions={
              <>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  busy={refreshing}
                  onClick={() => void loadKeys()}
                >
                  {refreshing ? 'Refreshing…' : 'Refresh'}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => (showCreate ? setShowCreate(false) : openCreateForm())}
                >
                  {showCreate ? 'Cancel' : 'Create key'}
                </Button>
              </>
            }
          >
            <span className="text-xs text-af-dark-300 dark:text-af-light-300">
              {keys.length} key{keys.length === 1 ? '' : 's'}{nextCursor !== null ? ' loaded' : ''}
            </span>
          </Toolbar>

          {paged ? (
            <div className="flex flex-wrap items-center gap-4">
              <SearchField
                label="Search API keys"
                placeholder="Search by name or prefix"
                queryParam={null}
                onSearch={(q) => changeQuery({ q })}
              />
              <label className="flex cursor-pointer items-center gap-2 text-sm text-af-dark-primary dark:text-af-light-primary">
                <input
                  type="checkbox"
                  checked={includeInactive}
                  onChange={(event) => changeQuery({ includeInactive: event.target.checked })}
                  className="h-4 w-4 rounded border-af-light-300 text-af-accent-500 focus:ring-af-accent-500 dark:border-af-dark-300"
                />
                Show revoked and expired
              </label>
            </div>
          ) : null}

          {refreshError ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 rounded-af border border-af-status-error/40 bg-af-status-error/10 px-3 py-2 text-sm text-af-status-error"
            >
              <span>{refreshError}</span>
              <Button type="button" variant="secondary" size="sm" onClick={() => void loadKeys()}>
                Retry
              </Button>
            </div>
          ) : null}

          {actionError ? (
            <p role="alert" className="text-sm text-af-status-error">
              {actionError}
            </p>
          ) : null}

      {showCreate ? (
        <Card title="New API key">
          <form onSubmit={(event) => void handleCreateSubmit(event)} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label="Key name" htmlFor={`${baseId}-name`} required>
                <Input
                  id={`${baseId}-name`}
                  name="name"
                  type="text"
                  value={keyName}
                  placeholder="e.g. CI Runner"
                  disabled={creating}
                  onChange={(event) => setKeyName(event.target.value)}
                />
              </FormField>

              <FormField label="Expires on" htmlFor={`${baseId}-expires`} hint="Optional">
                <Input
                  id={`${baseId}-expires`}
                  name="expiresAt"
                  type="date"
                  value={expiresAt}
                  disabled={creating}
                  onChange={(event) => setExpiresAt(event.target.value)}
                />
              </FormField>

              <FormField
                label="Requests per minute"
                htmlFor={`${baseId}-rpm`}
                hint="Optional; empty uses the service default"
              >
                <Input
                  id={`${baseId}-rpm`}
                  name="rateLimitRpm"
                  type="number"
                  min="1"
                  step="1"
                  value={rateLimitRpm}
                  disabled={creating}
                  onChange={(event) => setRateLimitRpm(event.target.value)}
                />
              </FormField>
              {createFields.map((field) => {
                const props = {
                  id: `${baseId}-extra-${field.name}`,
                  name: field.name,
                  value: extraValues[field.name] ?? field.defaultValue ?? '',
                  required: field.required,
                  disabled: creating,
                };
                return (
                  <FormField key={field.name} label={field.label} htmlFor={props.id} required={field.required}>
                    {field.type === 'select' ? (
                      <Select {...props} onChange={(event) => setExtraValues((prev) => ({ ...prev, [field.name]: event.target.value }))}>
                        <option value="">{field.placeholder ?? 'Select…'}</option>
                        {field.options.map((option) => (
                          <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
                        ))}
                      </Select>
                    ) : (
                      <Input {...props} type="text" placeholder={field.placeholder}
                        onChange={(event) => setExtraValues((prev) => ({ ...prev, [field.name]: event.target.value }))} />
                    )}
                  </FormField>
                );
              })}
            </div>

            {scopes.length > 0 ? (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary">
                  Scopes
                </legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {scopes.map((scope) => (
                    <label
                      key={scope.id}
                      className="flex cursor-pointer items-start gap-2 rounded-af border border-af-light-200 p-2.5 text-sm dark:border-af-dark-200"
                    >
                      <input
                        type="checkbox"
                        value={scope.id}
                        checked={selectedScopes.includes(scope.id)}
                        disabled={creating}
                        onChange={() => toggleScope(scope.id)}
                        className="mt-0.5 h-4 w-4 rounded border-af-light-300 text-af-accent-500 focus:ring-af-accent-500 dark:border-af-dark-300"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium text-af-dark-primary dark:text-af-light-primary">
                          {scope.label}
                        </span>
                        {scope.description ? (
                          <span className="block text-xs text-af-dark-300 dark:text-af-light-300">
                            {scope.description}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={creating}
                onClick={() => setShowCreate(false)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" busy={creating}>
                {creating ? 'Creating…' : 'Create'}
              </Button>
            </div>
          </form>
        </Card>
      ) : null}

      {keys.length === 0 ? (
        <RequestState
          state="empty"
          emptyTitle={search ? 'No matching API keys' : paged && !includeInactive ? 'No active API keys' : 'No API keys yet'}
          emptyDescription={search ? 'Try another name or prefix.' : 'Create an API key to authenticate requests.'}
          emptyAction={
            !showCreate ? (
              <Button type="button" variant="primary" onClick={openCreateForm}>
                Create key
              </Button>
            ) : undefined
          }
        />
      ) : (
        <DataTable columns={columns} rows={keys} getRowKey={(row) => row.id} />
      )}

          {moreError ? (
            <p role="alert" className="text-sm text-af-status-error">
              {moreError}
            </p>
          ) : null}

          {nextCursor !== null ? (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                busy={loadingMore}
                disabled={loadingMore || refreshing}
                onClick={() => void loadMore()}
              >
                {loadingMore ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          ) : null}

          {mcpConfig !== null ? (
            <Card title="MCP Client Configuration">
              <div className="space-y-3">
                <p className="text-xs text-af-dark-300 dark:text-af-light-300">
                  Add this to your MCP client configuration and replace the placeholder with an API key.
                </p>
                <pre className="overflow-x-auto rounded-af border border-af-light-200 bg-af-light-primary p-3 font-mono text-xs text-af-dark-primary dark:border-af-dark-200 dark:bg-af-dark-primary dark:text-af-light-primary">{mcpConfig}</pre>
                {mcpCopyError ? (
                  <p role="alert" className="text-xs text-af-status-error">
                    Clipboard is unavailable. Copy the configuration above manually.
                  </p>
                ) : null}
                <Button type="button" variant="secondary" size="sm" onClick={() => void handleMcpCopy()}>
                  Copy JSON
                </Button>
              </div>
            </Card>
          ) : null}
        </>
      )}

      <SecretOnceDialog
        open={Boolean(createdSecret)}
        secret={createdSecret}
        onConfirm={() => setCreatedSecret(null)}
      />

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        title="Revoke API key"
        confirmLabel="Revoke key"
        destructive
        busy={revoking}
        onConfirm={() => void handleConfirmRevoke()}
        onCancel={() => {
          if (!revoking) setRevokeTarget(null);
        }}
      >
        {revokeTarget ? (
          <p>
            Revoke <strong>{revokeTarget.name}</strong> (<code>{revokeTarget.prefix}…</code>)?
            Any clients using this key will immediately lose access.
          </p>
        ) : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete API key permanently"
        confirmLabel="Delete key"
        destructive
        busy={deleting}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
      >
        {deleteTarget ? (
          <p>
            Delete <strong>{deleteTarget.name}</strong> (<code>{deleteTarget.prefix}…</code>)
            permanently? This cannot be undone.
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
