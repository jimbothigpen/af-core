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
  Toolbar,
  type DataTableColumn,
} from './primitives.js';
import { StatusPill } from './status-pill.js';

export interface ApiKeyScopeOption {
  id: string;
  label: string;
  description?: string;
}

export interface ApiKeyItem {
  id: string;
  name: string;
  keyPrefix: string;
  userId?: string | null;
  scopes: string[];
  rateLimitRpm?: number | null;
  expiresAt?: Date | string | null;
  lastUsedAt?: Date | string | null;
  revokedAt?: Date | string | null;
  createdBy?: string | null;
  createdAt?: Date | string | null;
}

export interface CreateApiKeyInput {
  name: string;
  scopes: string[];
  expiresAt?: string | null;
  rateLimitRpm?: number | null;
}

export interface CreateApiKeyResult {
  key: string;
  record?: ApiKeyItem;
}

export interface ApiKeysApi {
  list(): Promise<readonly ApiKeyItem[]>;
  create(input: CreateApiKeyInput): Promise<CreateApiKeyResult>;
  revoke(id: string): Promise<ApiKeyItem | void>;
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

async function readApiError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown };
    if (typeof body.message === 'string' && body.message.trim() !== '') return body.message;
    if (typeof body.error === 'string' && body.error.trim() !== '') return body.error;
  } catch {
    // Ignore non-JSON error bodies.
  }
  return `Request failed (${res.status})`;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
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
  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

/**
 * Creates an {@link ApiKeysApi} client targeting the `core-329` HTTP routes
 * under `baseUrl` (defaults to `'/api/keys'`).
 */
export function apiKeysApi(baseUrl = '/api/keys'): ApiKeysApi {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '') || '/api/keys';

  return {
    async list(): Promise<readonly ApiKeyItem[]> {
      const data = await requestJson<ApiKeyItem[] | { keys?: ApiKeyItem[] }>(normalizedBaseUrl);
      if (Array.isArray(data)) return data;
      return Array.isArray(data?.keys) ? data.keys : [];
    },

    async create(input: CreateApiKeyInput): Promise<CreateApiKeyResult> {
      return requestJson<CreateApiKeyResult>(normalizedBaseUrl, {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },

    async revoke(id: string): Promise<ApiKeyItem | void> {
      const data = await requestJson<ApiKeyItem | { record?: ApiKeyItem } | undefined>(
        `${normalizedBaseUrl}/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      );
      if (!data) return undefined;
      if (typeof data === 'object' && 'record' in data) {
        return data.record;
      }
      return 'id' in data ? data : undefined;
    },
  };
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
  className,
}: ApiKeysPanelProps): ReactNode {
  const baseId = useId();
  const resolvedApi = useMemo(() => api ?? apiKeysApi(), [api]);
  const apiRef = useRef(resolvedApi);
  apiRef.current = resolvedApi;
  const loadSeqRef = useRef(0);

  const [loading, setLoading] = useState(true);
  const [noAccess, setNoAccess] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);

  const [showCreate, setShowCreate] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<string[]>(() => [...defaultScopes]);
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyItem | null>(null);
  const [revoking, setRevoking] = useState(false);

  const scopeLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const scope of scopes) {
      map.set(scope.id, scope.label);
    }
    return map;
  }, [scopes]);

  const loadKeys = useCallback(async (opts: { silent?: boolean } = {}) => {
    const seq = ++loadSeqRef.current;
    if (!opts.silent) {
      setLoading(true);
    }
    setNoAccess(false);
    setLoadError(null);
    try {
      const result = await apiRef.current.list();
      if (seq !== loadSeqRef.current) return;
      setKeys([...result]);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (isNoAccessError(err)) {
        setNoAccess(true);
      } else {
        setLoadError(err instanceof Error ? err.message : 'Failed to load API keys');
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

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
    setSelectedScopes([...defaultScopes]);
    setShowCreate(true);
  };

  const toggleScope = (scopeId: string): void => {
    setSelectedScopes((prev) =>
      prev.includes(scopeId) ? prev.filter((id) => id !== scopeId) : [...prev, scopeId],
    );
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setActionError(null);

    const trimmedName = keyName.trim();
    if (!trimmedName) {
      setActionError('Key name is required.');
      return;
    }

    let normalizedExpiresAt: string | null = null;
    if (expiresAt.trim() !== '') {
      const parsed = new Date(expiresAt);
      if (Number.isNaN(parsed.getTime())) {
        setActionError('Expiration date is invalid.');
        return;
      }
      normalizedExpiresAt = parsed.toISOString();
    }

    setCreating(true);
    try {
      const result = await apiRef.current.create({
        name: trimmedName,
        scopes: selectedScopes,
        expiresAt: normalizedExpiresAt,
      });
      setCreatedSecret(result.key);
      setShowCreate(false);
      setKeyName('');
      setExpiresAt('');
      setSelectedScopes([...defaultScopes]);
      if (result.record) {
        const createdRecord = result.record;
        setKeys((prev) => [createdRecord, ...prev]);
      } else {
        await loadKeys({ silent: true });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to create API key');
    } finally {
      setCreating(false);
    }
  };

  const handleConfirmRevoke = async (): Promise<void> => {
    if (!revokeTarget) return;
    setActionError(null);
    setRevoking(true);
    try {
      const updated = await apiRef.current.revoke(revokeTarget.id);
      const targetId = revokeTarget.id;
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
      setRevoking(false);
    }
  };

  if (loading || noAccess || loadError) {
    return (
      <RequestState
        loading={loading}
        noAccess={noAccess}
        error={loadError}
        noAccessDescription="You do not have permission to manage API keys."
        onRetry={() => void loadKeys()}
        className={className}
      />
    );
  }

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
            {row.keyPrefix}…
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
                {row.userId ?? row.createdBy ?? '—'}
              </span>
            ),
          } satisfies DataTableColumn<ApiKeyItem>,
        ]
      : []),
    {
      key: 'status',
      header: 'Status',
      render: (row) => <KeyStatusBadge item={row} />,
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
        <Button
          type="button"
          variant="danger"
          size="sm"
          disabled={isRevoked(row) || revoking}
          onClick={() => {
            setActionError(null);
            setRevokeTarget(row);
          }}
        >
          Revoke
        </Button>
      ),
    },
  ];

  return (
    <div data-component="api-keys-panel" className={cx('space-y-4', className)}>
      <Toolbar
        actions={
          <>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void loadKeys()}
            >
              Refresh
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
          {keys.length} key{keys.length === 1 ? '' : 's'}
        </span>
      </Toolbar>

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
          emptyTitle="No API keys yet"
          emptyDescription="Create an API key to authenticate requests."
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
            Revoke <strong>{revokeTarget.name}</strong> (<code>{revokeTarget.keyPrefix}…</code>)?
            Any clients using this key will immediately lose access.
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
