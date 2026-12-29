/**
 * Local user management panel for `@agent-fabric/core/ui` (docs/ARCHITECTURE.md §2.8).
 *
 * Provides admin user listing, creation, editing (role/email/displayName/active),
 * admin password reset, and self-service password change. Hidden (`null`) when
 * `localEnabled === false` (OIDC-only mode).
 */

'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ConfirmDialog } from './confirm-dialog.js';
import { cx } from './cx.js';
import { Card, DataTable, FormField, RequestState, Section, Toolbar, type DataTableColumn } from './primitives.js';
import { readApiError } from './read-api-error.js';
import { StatusPill } from './status-pill.js';

export type LocalUserUiRole = 'admin' | 'user';

export interface LocalUserListItem {
  id: string;
  username: string;
  displayName?: string | null;
  email?: string | null;
  role: LocalUserUiRole;
  isActive: boolean;
  readOnly?: boolean;
  tenantId?: string | null;
}

export interface CreateLocalUserPayload {
  username: string;
  password: string;
  displayName?: string | null;
  email?: string | null;
  role: LocalUserUiRole;
}

export interface UpdateLocalUserPayload {
  displayName?: string | null;
  email?: string | null;
  role?: LocalUserUiRole;
  isActive?: boolean;
}

export interface ResetLocalUserPasswordPayload {
  newPassword: string;
}

export interface ChangeOwnPasswordPayload {
  currentPassword: string;
  newPassword: string;
}

export interface LocalUsersPanelProps {
  /** Controlled user rows. When omitted, fetches from `baseUrl` when `isAdmin` is true. */
  users?: readonly LocalUserListItem[];
  /** When `false` (OIDC-only mode), renders `null`. */
  localEnabled: boolean;
  /** Shows admin management controls (directory, create, edit, disable, reset password). */
  isAdmin: boolean;
  /** Authenticated user's id or username; prevents self-disable and self-demotion in the UI. */
  currentUserId?: string;
  /** Shows the self-service password change card. */
  canChangeOwnPassword: boolean;
  /** API base path used by the default `fetch` transport. Defaults to `'/api/auth/local-users'`. */
  baseUrl?: string;
  /** Minimum password length enforced before submit. Defaults to `8`. */
  minPasswordLength?: number;
  loading?: boolean;
  onRefresh?(): Promise<void> | void;
  onCreateUser?(input: CreateLocalUserPayload): Promise<LocalUserListItem | void> | LocalUserListItem | void;
  onUpdateUser?(id: string, patch: UpdateLocalUserPayload): Promise<LocalUserListItem | void> | LocalUserListItem | void;
  onResetPassword?(id: string, payload: ResetLocalUserPasswordPayload): Promise<void> | void;
  onChangePassword?(payload: ChangeOwnPasswordPayload): Promise<void> | void;
  /** Called after self-service password change succeeds and prior sessions are revoked. */
  onPasswordChanged?(): Promise<void> | void;
  className?: string;
}

const INPUT_CLASS =
  'w-full rounded-af border border-af-light-300 bg-af-light-primary px-3 py-1.5 text-sm text-af-dark-primary dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-primary';

const BTN_PRIMARY =
  'rounded-af bg-af-accent-filled px-3 py-1.5 text-sm font-medium text-white hover:brightness-90 disabled:opacity-60';

const BTN_SECONDARY =
  'rounded-af border border-af-light-300 px-2.5 py-1 text-xs font-medium text-af-dark-primary hover:border-af-accent-500 disabled:opacity-50 dark:border-af-dark-300 dark:text-af-light-primary';

class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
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
    throw new ApiError(res.status, await readApiError(res));
  }
  return (await res.json()) as T;
}

export function LocalUsersPanel({
  users,
  localEnabled,
  isAdmin,
  currentUserId,
  canChangeOwnPassword,
  baseUrl = '/api/auth/local-users',
  minPasswordLength = 8,
  loading,
  onRefresh,
  onCreateUser,
  onUpdateUser,
  onResetPassword,
  onChangePassword,
  onPasswordChanged,
  className,
}: LocalUsersPanelProps): ReactNode {
  const idPrefix = useId();
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
  const isControlled = users !== undefined;

  const [fetchedUsers, setFetchedUsers] = useState<LocalUserListItem[]>([]);
  const [fetching, setFetching] = useState<boolean>(false);
  const [fetchFailure, setFetchFailure] = useState<'no-access' | 'not-reachable' | null>(null);
  const [fetchErrorMessage, setFetchErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Create form state
  const [showCreate, setShowCreate] = useState<boolean>(false);
  const [createUsername, setCreateUsername] = useState<string>('');
  const [createPassword, setCreatePassword] = useState<string>('');
  const [createDisplayName, setCreateDisplayName] = useState<string>('');
  const [createEmail, setCreateEmail] = useState<string>('');
  const [createRole, setCreateRole] = useState<LocalUserUiRole>('user');

  // Edit user state
  const [editingUser, setEditingUser] = useState<LocalUserListItem | null>(null);
  const [editDisplayName, setEditDisplayName] = useState<string>('');
  const [editEmail, setEditEmail] = useState<string>('');
  const [editRole, setEditRole] = useState<LocalUserUiRole>('user');

  // Disable confirmation state
  const [disableTarget, setDisableTarget] = useState<LocalUserListItem | null>(null);

  // Admin reset password state
  const [resetTarget, setResetTarget] = useState<LocalUserListItem | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState<string>('');
  const [resetPasswordConfirm, setResetPasswordConfirm] = useState<string>('');

  // Self password change state
  const [currentPassword, setCurrentPassword] = useState<string>('');
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmNewPassword, setConfirmNewPassword] = useState<string>('');

  const fetchUsers = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      if (typeof fetch !== 'function') return;
      setFetching(true);
      setFetchFailure(null);
      setFetchErrorMessage(null);
      try {
        const data = await apiJson<{ items?: LocalUserListItem[] }>(normalizedBaseUrl, { signal });
        if (!signal?.aborted) {
          if (!Array.isArray(data?.items)) {
            throw new Error('Unexpected reply from the local users list');
          }
          setFetchedUsers(data.items);
        }
      } catch (fetchErr) {
        if (!signal?.aborted) {
          const message = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
          if (fetchErr instanceof ApiError && (fetchErr.status === 401 || fetchErr.status === 403)) {
            setFetchFailure('no-access');
          } else {
            setFetchFailure('not-reachable');
          }
          setFetchErrorMessage(message);
        }
      } finally {
        if (!signal?.aborted) setFetching(false);
      }
    },
    [normalizedBaseUrl],
  );

  useEffect(() => {
    if (!localEnabled || !isAdmin || isControlled) return;
    const controller = new AbortController();
    void fetchUsers(controller.signal);
    return () => controller.abort();
  }, [fetchUsers, isAdmin, isControlled, localEnabled]);

  if (localEnabled === false) return null;

  const rows = users ?? fetchedUsers;
  const isSelf = (user: LocalUserListItem): boolean =>
    Boolean(currentUserId && (user.id === currentUserId || user.username === currentUserId));

  const clearNotices = (): void => {
    setError(null);
    setStatusMessage(null);
  };

  const refreshList = async (): Promise<void> => {
    clearNotices();
    if (onRefresh) {
      await onRefresh();
    } else if (!isControlled) {
      await fetchUsers();
    }
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    clearNotices();
    const username = createUsername.trim();
    if (!username) {
      setError('Username is required.');
      return;
    }
    if (createPassword.length < minPasswordLength) {
      setError(`Password must be at least ${minPasswordLength} characters.`);
      return;
    }

    const payload: CreateLocalUserPayload = {
      username,
      password: createPassword,
      displayName: createDisplayName.trim() || null,
      email: createEmail.trim() || null,
      role: createRole,
    };

    setBusy(true);
    try {
      if (onCreateUser) {
        const created = await onCreateUser(payload);
        if (!isControlled && created) {
          setFetchedUsers((prev) => [...prev, created]);
        }
      } else {
        const data = await apiJson<{ user: LocalUserListItem }>(normalizedBaseUrl, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (!isControlled && data.user) {
          setFetchedUsers((prev) => [...prev, data.user]);
        }
      }
      setCreateUsername('');
      setCreatePassword('');
      setCreateDisplayName('');
      setCreateEmail('');
      setCreateRole('user');
      setShowCreate(false);
      setStatusMessage(`Created user ${username}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (user: LocalUserListItem): void => {
    clearNotices();
    setEditingUser(user);
    setEditDisplayName(user.displayName ?? '');
    setEditEmail(user.email ?? '');
    setEditRole(user.role);
  };

  const applyUserUpdate = async (id: string, patch: UpdateLocalUserPayload): Promise<LocalUserListItem | void> => {
    if (onUpdateUser) {
      const updated = await onUpdateUser(id, patch);
      if (!isControlled && updated) {
        setFetchedUsers((prev) => prev.map((row) => (row.id === id ? updated : row)));
      }
      return updated;
    }
    const data = await apiJson<{ user: LocalUserListItem }>(`${normalizedBaseUrl}/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    if (!isControlled && data.user) {
      setFetchedUsers((prev) => prev.map((row) => (row.id === id ? data.user : row)));
    }
    return data.user;
  };

  const handleEditSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!editingUser) return;
    clearNotices();
    setBusy(true);
    try {
      const patch: UpdateLocalUserPayload = {
        displayName: editDisplayName.trim() || null,
        email: editEmail.trim() || null,
        role: isSelf(editingUser) ? editingUser.role : editRole,
      };
      await applyUserUpdate(editingUser.id, patch);
      setStatusMessage(`Updated user ${editingUser.username}.`);
      setEditingUser(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleActive = async (user: LocalUserListItem, nextActive: boolean): Promise<void> => {
    clearNotices();
    setBusy(true);
    try {
      await applyUserUpdate(user.id, { isActive: nextActive });
      if (!isControlled && !onUpdateUser) {
        setFetchedUsers((prev) => prev.map((row) => (row.id === user.id ? { ...row, isActive: nextActive } : row)));
      }
      setStatusMessage(`${nextActive ? 'Enabled' : 'Disabled'} user ${user.username}.`);
      setDisableTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResetSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!resetTarget) return;
    clearNotices();
    if (resetPasswordValue.length < minPasswordLength) {
      setError(`Password must be at least ${minPasswordLength} characters.`);
      return;
    }
    if (resetPasswordValue !== resetPasswordConfirm) {
      setError('New password and confirmation do not match.');
      return;
    }

    setBusy(true);
    try {
      if (onResetPassword) {
        await onResetPassword(resetTarget.id, { newPassword: resetPasswordValue });
      } else {
        await apiJson<{ ok: boolean }>(`${normalizedBaseUrl}/${encodeURIComponent(resetTarget.id)}/reset-password`, {
          method: 'POST',
          body: JSON.stringify({ newPassword: resetPasswordValue }),
        });
      }
      setStatusMessage(`Reset password for ${resetTarget.username}.`);
      setResetTarget(null);
      setResetPasswordValue('');
      setResetPasswordConfirm('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSelfPasswordSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    clearNotices();
    if (!currentPassword) {
      setError('Current password is required.');
      return;
    }
    if (newPassword.length < minPasswordLength) {
      setError(`New password must be at least ${minPasswordLength} characters.`);
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setError('New password and confirmation do not match.');
      return;
    }

    setBusy(true);
    try {
      if (onChangePassword) {
        await onChangePassword({ currentPassword, newPassword });
      } else {
        await apiJson<{ ok: boolean }>(`${normalizedBaseUrl}/password`, {
          method: 'POST',
          body: JSON.stringify({ currentPassword, newPassword }),
        });
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setStatusMessage(
        'Your password has been updated and active sessions were revoked. Sign in again with your new password.',
      );
      await onPasswordChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const columns: DataTableColumn<LocalUserListItem>[] = [
    {
      key: 'username',
      header: 'Username',
      sortable: true,
      className: 'min-w-0',
      render: (user) => (
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="break-words font-medium text-af-dark-primary dark:text-af-light-primary">
              {user.username}
            </span>
            {isSelf(user) ? (
              <StatusPill status="info" dot={false}>
                You
              </StatusPill>
            ) : null}
            {user.readOnly ? (
              <StatusPill status="info" dot={false}>
                Env (read-only)
              </StatusPill>
            ) : null}
          </div>
          {user.displayName || user.email ? (
            <div className="mt-1 space-y-0.5 text-xs text-af-dark-300 dark:text-af-light-300 md:hidden">
              {user.displayName ? (
                <div className="break-words text-af-dark-primary dark:text-af-light-primary">
                  {user.displayName}
                </div>
              ) : null}
              {user.email ? <div className="break-all">{user.email}</div> : null}
            </div>
          ) : null}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 sm:hidden">
            <StatusPill status={user.role === 'admin' ? 'info' : 'success'} dot={false}>
              {user.role}
            </StatusPill>
            <StatusPill status={user.isActive ? 'success' : 'warning'}>
              {user.isActive ? 'Active' : 'Disabled'}
            </StatusPill>
          </div>
        </div>
      ),
    },
    {
      key: 'displayName',
      header: 'Name / Email',
      className: 'hidden md:table-cell',
      render: (user) => (
        <div className="text-xs text-af-dark-300 dark:text-af-light-300">
          {user.displayName ? <div className="text-sm text-af-dark-primary dark:text-af-light-primary">{user.displayName}</div> : null}
          {user.email ? <div>{user.email}</div> : !user.displayName ? '—' : null}
        </div>
      ),
    },
    {
      key: 'role',
      header: 'Role',
      sortable: true,
      className: 'hidden sm:table-cell',
      render: (user) => (
        <StatusPill status={user.role === 'admin' ? 'info' : 'success'} dot={false}>
          {user.role}
        </StatusPill>
      ),
    },
    {
      key: 'isActive',
      header: 'Status',
      sortable: true,
      className: 'hidden sm:table-cell',
      render: (user) => (
        <StatusPill status={user.isActive ? 'success' : 'warning'}>
          {user.isActive ? 'Active' : 'Disabled'}
        </StatusPill>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      className: 'whitespace-normal',
      render: (user) => {
        const readOnly = Boolean(user.readOnly);
        const self = isSelf(user);
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy || readOnly}
              onClick={() => startEdit(user)}
              className={BTN_SECONDARY}
            >
              Edit
            </button>
            <button
              type="button"
              disabled={busy || readOnly || (user.isActive && self)}
              onClick={() => {
                if (user.isActive) {
                  setDisableTarget(user);
                } else {
                  void handleToggleActive(user, true);
                }
              }}
              className={BTN_SECONDARY}
            >
              {user.isActive ? 'Disable' : 'Enable'}
            </button>
            <button
              type="button"
              disabled={busy || readOnly}
              onClick={() => {
                clearNotices();
                setResetTarget(user);
                setResetPasswordValue('');
                setResetPasswordConfirm('');
              }}
              className={BTN_SECONDARY}
            >
              Reset password
            </button>
          </div>
        );
      },
    },
  ];

  return (
    <div data-panel="local-users" className={cx('space-y-6', className)}>
      {error ? (
        <p role="alert" className="rounded-af bg-af-status-error/15 px-3 py-2 text-sm text-af-status-error">
          {error}
        </p>
      ) : null}
      {statusMessage ? (
        <p role="status" className="rounded-af bg-af-status-success/15 px-3 py-2 text-sm text-af-status-success">
          {statusMessage}
        </p>
      ) : null}

      {isAdmin ? (
        <Section
          title="Local Users"
          description="Create, edit, disable, and reset passwords for database-backed local accounts."
        >
          <Toolbar
            actions={
              <>
                {onRefresh || !isControlled ? (
                  <button
                    type="button"
                    disabled={busy || fetching}
                    onClick={() => void refreshList()}
                    className={BTN_SECONDARY}
                  >
                    Refresh
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    clearNotices();
                    setShowCreate((open) => !open);
                  }}
                  className={BTN_PRIMARY}
                >
                  {showCreate ? 'Cancel' : 'Create user'}
                </button>
              </>
            }
          >
            <span className="text-xs text-af-dark-300 dark:text-af-light-300">
              {rows.length} account{rows.length === 1 ? '' : 's'}
            </span>
          </Toolbar>

          {showCreate ? (
            <Card title="New local user">
              <form onSubmit={(event) => void handleCreateSubmit(event)} className="grid gap-3 sm:grid-cols-2">
                <FormField label="Username" htmlFor={`${idPrefix}-create-username`} required>
                  <input
                    id={`${idPrefix}-create-username`}
                    type="text"
                    value={createUsername}
                    onChange={(event) => setCreateUsername(event.target.value)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  />
                </FormField>
                <FormField
                  label="Password"
                  htmlFor={`${idPrefix}-create-password`}
                  hint={`Minimum ${minPasswordLength} characters`}
                  required
                >
                  <input
                    id={`${idPrefix}-create-password`}
                    type="password"
                    value={createPassword}
                    onChange={(event) => setCreatePassword(event.target.value)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  />
                </FormField>
                <FormField label="Display name" htmlFor={`${idPrefix}-create-display-name`}>
                  <input
                    id={`${idPrefix}-create-display-name`}
                    type="text"
                    value={createDisplayName}
                    onChange={(event) => setCreateDisplayName(event.target.value)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  />
                </FormField>
                <FormField label="Email" htmlFor={`${idPrefix}-create-email`}>
                  <input
                    id={`${idPrefix}-create-email`}
                    type="email"
                    value={createEmail}
                    onChange={(event) => setCreateEmail(event.target.value)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  />
                </FormField>
                <FormField label="Role" htmlFor={`${idPrefix}-create-role`}>
                  <select
                    id={`${idPrefix}-create-role`}
                    value={createRole}
                    onChange={(event) => setCreateRole(event.target.value as LocalUserUiRole)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  >
                    <option value="user">user</option>
                    <option value="admin">admin</option>
                  </select>
                </FormField>
                <div className="flex items-end justify-end gap-2 sm:col-span-2">
                  <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                    Save user
                  </button>
                </div>
              </form>
            </Card>
          ) : null}

          {editingUser ? (
            <Card title={`Edit ${editingUser.username}`}>
              <form onSubmit={(event) => void handleEditSubmit(event)} className="grid gap-3 sm:grid-cols-2">
                <FormField label="Display name" htmlFor={`${idPrefix}-edit-display-name`}>
                  <input
                    id={`${idPrefix}-edit-display-name`}
                    type="text"
                    value={editDisplayName}
                    onChange={(event) => setEditDisplayName(event.target.value)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  />
                </FormField>
                <FormField label="Email" htmlFor={`${idPrefix}-edit-email`}>
                  <input
                    id={`${idPrefix}-edit-email`}
                    type="email"
                    value={editEmail}
                    onChange={(event) => setEditEmail(event.target.value)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  />
                </FormField>
                <FormField
                  label="Role"
                  htmlFor={`${idPrefix}-edit-role`}
                  hint={isSelf(editingUser) ? 'You cannot demote your own admin role.' : undefined}
                >
                  <select
                    id={`${idPrefix}-edit-role`}
                    value={editRole}
                    onChange={(event) => setEditRole(event.target.value as LocalUserUiRole)}
                    disabled={busy || isSelf(editingUser)}
                    className={INPUT_CLASS}
                  >
                    <option value="user">user</option>
                    <option value="admin">admin</option>
                  </select>
                </FormField>
                <div className="flex items-end justify-end gap-2 sm:col-span-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setEditingUser(null)}
                    className={BTN_SECONDARY}
                  >
                    Cancel
                  </button>
                  <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                    Save changes
                  </button>
                </div>
              </form>
            </Card>
          ) : null}

          {resetTarget ? (
            <Card title={`Reset password for ${resetTarget.username}`}>
              <form onSubmit={(event) => void handleResetSubmit(event)} className="grid gap-3 sm:grid-cols-2">
                <FormField
                  label="New password"
                  htmlFor={`${idPrefix}-reset-password`}
                  hint={`Minimum ${minPasswordLength} characters`}
                  required
                >
                  <input
                    id={`${idPrefix}-reset-password`}
                    type="password"
                    value={resetPasswordValue}
                    onChange={(event) => setResetPasswordValue(event.target.value)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  />
                </FormField>
                <FormField label="Confirm new password" htmlFor={`${idPrefix}-reset-password-confirm`} required>
                  <input
                    id={`${idPrefix}-reset-password-confirm`}
                    type="password"
                    value={resetPasswordConfirm}
                    onChange={(event) => setResetPasswordConfirm(event.target.value)}
                    disabled={busy}
                    className={INPUT_CLASS}
                  />
                </FormField>
                <div className="flex items-end justify-end gap-2 sm:col-span-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setResetTarget(null)}
                    className={BTN_SECONDARY}
                  >
                    Cancel
                  </button>
                  <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                    Confirm reset
                  </button>
                </div>
              </form>
            </Card>
          ) : null}

          {fetchFailure === 'no-access' ? (
            <RequestState
              state="no-access"
              noAccessTitle="Access denied"
              noAccessDescription={
                fetchErrorMessage || 'Administrator privileges are required to view local users.'
              }
            />
          ) : fetchFailure === 'not-reachable' ? (
            <RequestState
              state="error"
              errorTitle="Local users service not reachable"
              error={fetchErrorMessage || 'Unable to reach the local users endpoint.'}
              onRetry={() => void refreshList()}
            />
          ) : rows.length === 0 && !loading && !fetching ? (
            <RequestState
              state="empty"
              emptyTitle="No local users"
              emptyDescription="Create a local user account or configure LOCAL_ADMIN_* break-glass credentials."
            />
          ) : (
            <DataTable
              columns={columns}
              rows={rows}
              loading={Boolean(loading || fetching)}
              getRowKey={(row) => row.id}
            />
          )}
        </Section>
      ) : null}

      {canChangeOwnPassword ? (
        <Card title="Change my password" description="Update the password for your own local account.">
          <form onSubmit={(event) => void handleSelfPasswordSubmit(event)} className="grid gap-3 sm:grid-cols-3">
            <FormField label="Current password" htmlFor={`${idPrefix}-self-current-password`} required>
              <input
                id={`${idPrefix}-self-current-password`}
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                disabled={busy}
                className={INPUT_CLASS}
              />
            </FormField>
            <FormField
              label="New password"
              htmlFor={`${idPrefix}-self-new-password`}
              hint={`Minimum ${minPasswordLength} characters`}
              required
            >
              <input
                id={`${idPrefix}-self-new-password`}
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                disabled={busy}
                className={INPUT_CLASS}
              />
            </FormField>
            <FormField label="Confirm new password" htmlFor={`${idPrefix}-self-confirm-password`} required>
              <input
                id={`${idPrefix}-self-confirm-password`}
                type="password"
                autoComplete="new-password"
                value={confirmNewPassword}
                onChange={(event) => setConfirmNewPassword(event.target.value)}
                disabled={busy}
                className={INPUT_CLASS}
              />
            </FormField>
            <div className="flex justify-end sm:col-span-3">
              <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                Change password
              </button>
            </div>
          </form>
        </Card>
      ) : null}

      <ConfirmDialog
        open={disableTarget !== null}
        title="Disable local user?"
        confirmLabel="Disable"
        destructive
        busy={busy}
        onConfirm={() => {
          if (disableTarget) void handleToggleActive(disableTarget, false);
        }}
        onCancel={() => setDisableTarget(null)}
      >
        {disableTarget ? (
          <p>
            Disable <span className="font-medium">{disableTarget.username}</span>? They will no longer be able to sign in.
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}

export interface AuthenticationSectionProps
  extends Omit<LocalUsersPanelProps, 'canChangeOwnPassword'> {
  /** Whether OIDC sign-in is enabled. */
  oidcEnabled: boolean;
  /** Optional OIDC settings summary or controls rendered in the authentication card. */
  oidcSettings?: ReactNode;
  /** Current user's authentication method (`'local'` or `'oidc'`). OIDC users see no password form. */
  authMethod?: string | null;
  /** Optional current user label shown in the authentication overview. */
  currentUserLabel?: string;
  /** Override for showing the self-service password change form (suppressed for OIDC users). */
  canChangeOwnPassword?: boolean;
  /** Sign-in link href when unauthenticated and `localEnabled` is true. Defaults to `'/login'`. */
  loginHref?: string;
}

/**
 * Combines OIDC settings, local user administration, and self-service password
 * management. OIDC-authenticated users never see the local password form.
 */
export function AuthenticationSection({
  oidcEnabled,
  oidcSettings,
  authMethod,
  currentUserLabel,
  canChangeOwnPassword,
  loginHref = '/login',
  localEnabled,
  isAdmin,
  currentUserId,
  className,
  ...panelProps
}: AuthenticationSectionProps): ReactNode {
  const isOidcUser = Boolean(authMethod && authMethod !== 'local');
  const allowOwnPassword = !isOidcUser && (canChangeOwnPassword ?? Boolean(currentUserId));

  return (
    <div data-section="authentication" className={cx('space-y-6', className)}>
      <Section title="Authentication" description="Active sign-in methods for this service.">
        <Card>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <StatusPill status={localEnabled ? 'success' : 'warning'}>
                {localEnabled ? 'Local login enabled' : 'Local login disabled'}
              </StatusPill>
              <StatusPill status={oidcEnabled ? 'success' : 'info'}>
                {oidcEnabled ? 'OIDC enabled' : 'OIDC disabled'}
              </StatusPill>
              {currentUserLabel ? (
                <span className="text-af-dark-300 dark:text-af-light-300">{currentUserLabel}</span>
              ) : !currentUserId && localEnabled ? (
                <a
                  href={loginHref}
                  className="rounded-af bg-af-accent-filled px-3 py-1.5 text-xs font-medium text-af-light-primary hover:brightness-90"
                >
                  Sign in
                </a>
              ) : null}
            </div>
            {oidcSettings ? <div>{oidcSettings}</div> : null}
          </div>
        </Card>
      </Section>

      <LocalUsersPanel
        {...panelProps}
        localEnabled={localEnabled}
        isAdmin={isAdmin}
        currentUserId={currentUserId}
        canChangeOwnPassword={allowOwnPassword}
      />
    </div>
  );
}
