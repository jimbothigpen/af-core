'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ConfirmDialog } from './confirm-dialog.js';
import { cx } from './cx.js';
import { Card, FormField, RequestState, Section, Toolbar } from './primitives.js';
import { StatusPill } from './status-pill.js';

export type McpServerScope = 'global_required' | 'global_optional' | 'user';

export interface McpServer {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  scope: McpServerScope;
  defaultEnabled: boolean;
  userDefaultEnabled: boolean | null;
  effectiveDefault: boolean;
  authHeaderName: string;
  hasAuthHeader: boolean;
  allowedTools: string[];
  allowedGroups: string[];
  timeoutMs: number;
  isOwner: boolean;
  canEdit: boolean;
}

export interface McpTestedTool {
  name: string;
  description: string;
  isReadOnly: boolean;
}

export interface McpTestResult {
  ok: boolean;
  message: string;
  tools: McpTestedTool[];
}

export interface McpServerInput {
  name: string;
  url: string;
  scope?: McpServerScope;
  enabled?: boolean;
  defaultEnabled?: boolean;
  userDefaultEnabled?: boolean | null;
  allowedGroups?: string[];
  authHeaderName?: string;
  authHeaderValue?: string;
  timeoutMs?: number;
  allowedTools?: string[];
}

export type McpServerUpdate = Partial<McpServerInput>;

export interface McpServersApi {
  list(): Promise<McpServer[]>;
  getUsedBy?(): string[];
  create(input: McpServerInput): Promise<unknown>;
  update(id: string, patch: McpServerUpdate): Promise<unknown>;
  remove(id: string): Promise<unknown>;
  test(target: { id: string } | McpServerInput): Promise<McpTestResult>;
}

export interface McpServersPanelProps {
  api: McpServersApi;
  isAdmin: boolean;
  usedBy?: string[];
  onChanged?(): Promise<void> | void;
  className?: string;
}

const INPUT_CLASS =
  'w-full rounded-af border border-af-light-300 bg-af-light-primary px-3 py-1.5 text-sm text-af-dark-primary dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-primary';

const BTN_PRIMARY =
  'rounded-af bg-af-accent-filled px-3 py-1.5 text-sm font-medium text-white hover:brightness-90 disabled:opacity-60';

const BTN_SECONDARY =
  'rounded-af border border-af-light-300 px-2.5 py-1 text-xs font-medium text-af-dark-primary hover:border-af-accent-500 disabled:opacity-50 dark:border-af-dark-300 dark:text-af-light-primary';

const SCOPE_LABEL: Record<McpServerScope, string> = {
  global_required: 'Global (required)',
  global_optional: 'Global (optional)',
  user: 'Personal',
};

interface FormState {
  name: string;
  url: string;
  scope: McpServerScope;
  enabled: boolean;
  defaultEnabled: boolean;
  allowedGroups: string;
  authHeaderName: string;
  authHeaderValue: string;
  timeoutMs: string;
  allowedTools: string[];
  toolMode: 'all' | 'selected';
}

interface EditBaseline {
  url: string;
  authHeaderName: string;
  timeoutMs: string;
}

const emptyForm = (): FormState => ({
  name: '',
  url: '',
  scope: 'user',
  enabled: true,
  defaultEnabled: true,
  allowedGroups: '',
  authHeaderName: '',
  authHeaderValue: '',
  timeoutMs: '30000',
  allowedTools: [],
  toolMode: 'all',
});

export function McpServersPanel({ api, isAdmin, usedBy, onChanged, className }: McpServersPanelProps): ReactNode {
  const idPrefix = useId();
  const apiRef = useRef(api);
  apiRef.current = api;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const loadSeqRef = useRef(0);
  const testSeqRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const editBaselineRef = useRef<EditBaseline | null>(null);

  const [servers, setServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState<boolean>(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingHasAuthHeader, setEditingHasAuthHeader] = useState<boolean>(false);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [testResult, setTestResult] = useState<McpTestResult | null>(null);
  const [testing, setTesting] = useState<boolean>(false);

  const [rowResults, setRowResults] = useState<Record<string, McpTestResult>>({});
  const [removing, setRemoving] = useState<McpServer | null>(null);

  const loadServers = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    if (!hasLoadedRef.current) {
      setLoading(true);
    }
    setLoadError(null);
    try {
      const rows = await apiRef.current.list();
      if (seq !== loadSeqRef.current) return;
      if (!Array.isArray(rows)) {
        throw new Error('Unexpected reply from the MCP servers list');
      }
      hasLoadedRef.current = true;
      setServers(rows);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(err instanceof Error && err.message ? err.message : 'Unable to load MCP servers');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadServers();
    return () => {
      loadSeqRef.current += 1;
      testSeqRef.current += 1;
    };
  }, [loadServers]);

  const clearNotices = (): void => {
    setError(null);
    setStatusMessage(null);
  };

  const notifyChanged = async (): Promise<void> => {
    try {
      await onChangedRef.current?.();
    } catch {
      setError('Saved, but the page could not be refreshed.');
    }
    await loadServers();
  };

  const openCreate = (): void => {
    clearNotices();
    testSeqRef.current += 1;
    editBaselineRef.current = null;
    setEditingId(null);
    setEditingHasAuthHeader(false);
    setForm(emptyForm());
    setTestResult(null);
    setTesting(false);
    setFormOpen(true);
  };

  const openEdit = (server: McpServer): void => {
    clearNotices();
    testSeqRef.current += 1;
    editBaselineRef.current = {
      url: server.url,
      authHeaderName: server.authHeaderName,
      timeoutMs: String(server.timeoutMs),
    };
    setEditingId(server.id);
    setEditingHasAuthHeader(server.hasAuthHeader);
    setForm({
      name: server.name,
      url: server.url,
      scope: server.scope,
      enabled: server.enabled,
      defaultEnabled: server.defaultEnabled,
      allowedGroups: server.allowedGroups.join(', '),
      authHeaderName: server.authHeaderName,
      authHeaderValue: '',
      timeoutMs: String(server.timeoutMs),
      allowedTools: [...server.allowedTools],
      toolMode: server.allowedTools.length === 0 ? 'all' : 'selected',
    });
    setTestResult(null);
    setTesting(false);
    setFormOpen(true);
  };

  const closeForm = (): void => {
    testSeqRef.current += 1;
    editBaselineRef.current = null;
    setFormOpen(false);
    setEditingId(null);
    setForm(emptyForm());
    setTestResult(null);
    setTesting(false);
  };

  const updateConnectionField = (patch: Partial<Pick<FormState, 'url' | 'authHeaderName' | 'authHeaderValue' | 'timeoutMs'>>): void => {
    testSeqRef.current += 1;
    setTestResult(null);
    setTesting(false);
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const buildInput = (): McpServerInput => {
    const input: McpServerInput = {
      name: form.name.trim(),
      url: form.url.trim(),
      enabled: form.enabled,
      allowedGroups: form.allowedGroups.split(',').map((group) => group.trim()).filter(Boolean),
      authHeaderName: form.authHeaderName.trim(),
      timeoutMs: Number(form.timeoutMs) || 30000,
      allowedTools: form.toolMode === 'all' ? [] : form.allowedTools,
    };
    if (isAdmin) {
      input.scope = form.scope;
      input.defaultEnabled = form.defaultEnabled;
    } else if (!editingId) {
      input.scope = 'user';
    }
    if (form.authHeaderValue !== '') {
      input.authHeaderValue = form.authHeaderValue;
    }
    return input;
  };

  const handleTestForm = async (): Promise<void> => {
    clearNotices();
    const baseline = editBaselineRef.current;
    let target: { id: string } | McpServerInput;
    if (editingId && baseline) {
      const unchanged =
        form.url.trim() === baseline.url &&
        form.authHeaderName.trim() === baseline.authHeaderName &&
        form.timeoutMs.trim() === baseline.timeoutMs &&
        form.authHeaderValue === '';
      if (unchanged) {
        target = { id: editingId };
      } else if (editingHasAuthHeader && form.authHeaderValue === '') {
        setError('Enter the header value again to test changed values.');
        return;
      } else {
        target = buildInput();
      }
    } else {
      target = buildInput();
    }

    const seq = ++testSeqRef.current;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await apiRef.current.test(target);
      if (seq !== testSeqRef.current) return;
      setTestResult(result);
    } catch (err) {
      if (seq !== testSeqRef.current) return;
      setError(err instanceof Error && err.message ? err.message : 'Unable to test MCP server');
    } finally {
      if (seq === testSeqRef.current) {
        setTesting(false);
      }
    }
  };

  const handleTestRow = async (server: McpServer): Promise<void> => {
    clearNotices();
    setTesting(true);
    try {
      const result = await apiRef.current.test({ id: server.id });
      setRowResults((prev) => ({ ...prev, [server.id]: result }));
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Unable to test MCP server');
    } finally {
      setTesting(false);
    }
  };

  const handleToggleDefault = async (
    server: McpServer,
    patch: Pick<McpServerUpdate, 'defaultEnabled' | 'userDefaultEnabled'>,
  ): Promise<void> => {
    clearNotices();
    setBusy(true);
    try {
      await apiRef.current.update(server.id, patch);
      await notifyChanged();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Unable to update server default');
    } finally {
      setBusy(false);
    }
  };

  const toggleTool = (tools: string[], name: string, checked: boolean): string[] =>
    checked ? Array.from(new Set([...tools, name])) : tools.filter((tool) => tool !== name);

  const handleSave = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    clearNotices();
    if (!form.name.trim() || !form.url.trim()) {
      setError('Name and URL are required.');
      return;
    }
    if (form.toolMode === 'selected' && form.allowedTools.length === 0) {
      setError('Select at least one tool or choose All tools.');
      return;
    }
    setBusy(true);
    try {
      const input = buildInput();
      if (editingId) {
        const patch: McpServerUpdate = { ...input };
        if (form.authHeaderValue === '') delete patch.authHeaderValue;
        await apiRef.current.update(editingId, patch);
        setStatusMessage(`Updated server ${input.name}.`);
      } else {
        await apiRef.current.create(input);
        setStatusMessage(`Added server ${input.name}.`);
      }
      closeForm();
      await notifyChanged();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Unable to save MCP server');
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (): Promise<void> => {
    if (!removing) return;
    const target = removing;
    clearNotices();
    setBusy(true);
    try {
      await apiRef.current.remove(target.id);
      setStatusMessage(`Removed server ${target.name}.`);
      setRemoving(null);
      await notifyChanged();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Unable to remove MCP server');
      setRemoving(null);
    } finally {
      setBusy(false);
    }
  };

  const offeredNames = new Set((testResult?.tools ?? []).map((t) => t.name));
  const extraAllowedTools = form.allowedTools.filter((name) => !offeredNames.has(name));
  const showToolsSection = testResult !== null || form.allowedTools.length > 0;
  const showInitialState = !hasLoadedRef.current && (loading || Boolean(loadError));
  const consumers = usedBy ?? api.getUsedBy?.() ?? [];

  return (
    <div data-panel="mcp-servers" className={cx('space-y-6', className)}>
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

      <Section title="MCP Servers" description="External Model Context Protocol servers available to this workspace.">
        <Toolbar
          actions={
            <button type="button" disabled={busy} onClick={formOpen ? closeForm : openCreate} className={BTN_PRIMARY}>
              {formOpen ? 'Cancel' : 'Add server'}
            </button>
          }
        >
          <span className="text-xs text-af-dark-300 dark:text-af-light-300">
            {servers.length} server{servers.length === 1 ? '' : 's'}
          </span>
        </Toolbar>

        <p className="text-sm text-af-dark-300 dark:text-af-light-300">
          {consumers.length > 0
            ? `Used by: ${consumers.join(', ')}.`
            : 'No agent of this service uses MCP servers yet. Servers you add here are saved for later.'}
        </p>

        {formOpen ? (
          <Card title={editingId ? 'Edit MCP server' : 'New MCP server'}>
            <form onSubmit={(event) => void handleSave(event)} className="grid gap-3 sm:grid-cols-2">
              <FormField label="Name" htmlFor={`${idPrefix}-name`} required>
                <input
                  id={`${idPrefix}-name`}
                  name="name"
                  type="text"
                  value={form.name}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                  disabled={busy}
                  className={INPUT_CLASS}
                />
              </FormField>
              <FormField label="URL" htmlFor={`${idPrefix}-url`} required>
                <input
                  id={`${idPrefix}-url`}
                  name="url"
                  type="url"
                  value={form.url}
                  onChange={(event) => updateConnectionField({ url: event.target.value })}
                  disabled={busy}
                  className={INPUT_CLASS}
                />
              </FormField>
              {isAdmin ? (
                <FormField label="Scope" htmlFor={`${idPrefix}-scope`}>
                  <select
                    id={`${idPrefix}-scope`}
                    name="scope"
                    value={form.scope}
                    onChange={(event) => setForm({ ...form, scope: event.target.value as McpServerScope })}
                    disabled={busy}
                    className={INPUT_CLASS}
                  >
                    <option value="user">Personal</option>
                    <option value="global_required">Global (required)</option>
                    <option value="global_optional">Global (optional)</option>
                  </select>
                </FormField>
              ) : null}
              <FormField label="Timeout (ms)" htmlFor={`${idPrefix}-timeout`}>
                <input
                  id={`${idPrefix}-timeout`}
                  name="timeoutMs"
                  type="number"
                  min={1}
                  value={form.timeoutMs}
                  onChange={(event) => updateConnectionField({ timeoutMs: event.target.value })}
                  disabled={busy}
                  className={INPUT_CLASS}
                />
              </FormField>
              <FormField label="Allowed groups" htmlFor={`${idPrefix}-groups`} hint="Comma-separated group names; empty allows every group.">
                <input
                  id={`${idPrefix}-groups`}
                  name="allowedGroups"
                  type="text"
                  value={form.allowedGroups}
                  onChange={(event) => setForm({ ...form, allowedGroups: event.target.value })}
                  disabled={busy}
                  className={INPUT_CLASS}
                />
              </FormField>
              <FormField label="Auth header name" htmlFor={`${idPrefix}-auth-header-name`}>
                <input
                  id={`${idPrefix}-auth-header-name`}
                  name="authHeaderName"
                  type="text"
                  value={form.authHeaderName}
                  onChange={(event) => updateConnectionField({ authHeaderName: event.target.value })}
                  disabled={busy}
                  className={INPUT_CLASS}
                />
              </FormField>
              <FormField
                label="Auth header value"
                htmlFor={`${idPrefix}-auth-header-value`}
                hint={
                  editingId && editingHasAuthHeader
                    ? 'Leave blank to keep the existing header value.'
                    : 'The header value is stored securely and never shown again.'
                }
              >
                <input
                  id={`${idPrefix}-auth-header-value`}
                  name="authHeaderValue"
                  type="password"
                  autoComplete="off"
                  value={form.authHeaderValue}
                  placeholder={editingId && editingHasAuthHeader ? 'Leave blank to keep existing value' : ''}
                  onChange={(event) => updateConnectionField({ authHeaderValue: event.target.value })}
                  disabled={busy}
                  className={INPUT_CLASS}
                />
              </FormField>
              <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    name="enabled"
                    checked={form.enabled}
                    disabled={busy}
                    onChange={(event) => setForm({ ...form, enabled: event.target.checked })}
                  />
                  Enabled
                </label>
                {isAdmin ? (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      name="defaultEnabled"
                      checked={form.defaultEnabled}
                      disabled={busy}
                      onChange={(event) => setForm({ ...form, defaultEnabled: event.target.checked })}
                    />
                    Enabled by default
                  </label>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                <button
                  type="button"
                  disabled={busy || testing}
                  onClick={() => void handleTestForm()}
                  className={BTN_SECONDARY}
                >
                  {testing ? 'Testing…' : 'Test connection'}
                </button>
                <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                  Save server
                </button>
              </div>
              <fieldset className="space-y-2 sm:col-span-2" disabled={busy}>
                <legend className="text-sm font-medium">Allowed tools</legend>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="toolMode"
                    value="all"
                    checked={form.toolMode === 'all'}
                    onChange={() => setForm({ ...form, toolMode: 'all' })}
                  />
                  All tools
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="toolMode"
                    value="selected"
                    checked={form.toolMode === 'selected'}
                    onChange={() => setForm({ ...form, toolMode: 'selected' })}
                  />
                  Only selected tools
                </label>
                <p className="text-xs text-af-dark-300 dark:text-af-light-300">
                  Only selected tools requires at least one tick. Test the connection to discover tools.
                </p>
              </fieldset>
              {showToolsSection ? (
                <div data-tools className="space-y-2 sm:col-span-2">
                  {testResult ? (
                    <p className={testResult.ok ? 'text-sm text-af-status-success' : 'text-sm text-af-status-error'}>
                      {testResult.message}
                    </p>
                  ) : null}
                  {(testResult && testResult.tools.length > 0) || extraAllowedTools.length > 0 ? (
                    <div className="space-y-1.5">
                      <p className="text-xs text-af-dark-300 dark:text-af-light-300">
                        Select tools to allow. Ticking a tool chooses Only selected tools.
                      </p>
                      {(testResult?.tools ?? []).map((tool) => (
                        <label key={tool.name} className="flex items-start gap-2 text-sm">
                          <input
                            type="checkbox"
                            value={tool.name}
                            checked={form.toolMode === 'selected' && form.allowedTools.includes(tool.name)}
                            onChange={(event) =>
                              setForm({ ...form, toolMode: 'selected', allowedTools: toggleTool(form.toolMode === 'all' ? [] : form.allowedTools, tool.name, event.target.checked) })
                            }
                            disabled={busy}
                          />
                          <span>
                            <span className="font-medium">{tool.name}</span>
                            {tool.isReadOnly ? <StatusPill status="info" dot={false}>Read-only</StatusPill> : null}
                            <span className="block text-xs text-af-dark-300 dark:text-af-light-300">{tool.description}</span>
                          </span>
                        </label>
                      ))}
                      {extraAllowedTools.map((toolName) => (
                        <label key={toolName} className="flex items-start gap-2 text-sm">
                          <input
                            type="checkbox"
                            value={toolName}
                            checked={form.toolMode === 'selected' && form.allowedTools.includes(toolName)}
                            onChange={(event) =>
                              setForm({ ...form, toolMode: 'selected', allowedTools: toggleTool(form.toolMode === 'all' ? [] : form.allowedTools, toolName, event.target.checked) })
                            }
                            disabled={busy}
                          />
                          <span>
                            <span className="font-medium">{toolName}</span>
                            {testResult ? (
                              <span className="ml-1.5 text-xs text-af-dark-300 dark:text-af-light-300">
                                not offered by the server
                              </span>
                            ) : null}
                          </span>
                        </label>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </form>
          </Card>
        ) : null}

        {showInitialState ? (
          loadError ? (
            <RequestState
              state="error"
              errorTitle="Unable to load MCP servers"
              error={loadError}
              onRetry={() => void loadServers()}
            />
          ) : (
            <RequestState state="loading" />
          )
        ) : (
          <>
            {loadError ? (
              <div role="alert" className="flex items-center justify-between gap-3 rounded-af border border-af-status-error/40 bg-af-status-error/10 px-3 py-2 text-sm text-af-status-error">
                <span>{loadError}</span>
                <button type="button" onClick={() => void loadServers()} className={BTN_SECONDARY}>
                  Retry
                </button>
              </div>
            ) : null}
            {servers.length === 0 ? (
              <RequestState
                state="empty"
                emptyTitle="No MCP servers"
                emptyDescription="Add an external MCP server to make its tools available."
              />
            ) : (
              <ul className="space-y-3">
                {servers.map((server) => {
                  const rowResult = rowResults[server.id];
                  const showDefaultSwitch =
                    server.scope === 'global_optional' || (server.scope === 'user' && server.isOwner);
                  const defaultChecked =
                    server.scope === 'global_optional'
                      ? (server.userDefaultEnabled ?? server.effectiveDefault)
                      : server.defaultEnabled;
                  return (
                    <li key={server.id} className="rounded-af border border-af-light-300 p-4 dark:border-af-dark-300">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-af-dark-primary dark:text-af-light-primary">{server.name}</span>
                            <StatusPill status={server.enabled ? 'success' : 'warning'}>
                              {server.enabled ? 'Enabled' : 'Disabled'}
                            </StatusPill>
                            <StatusPill status="info" dot={false}>
                              {isAdmin ? SCOPE_LABEL[server.scope] : server.scope === 'user' ? 'Personal' : 'Shared'}
                            </StatusPill>
                            {server.hasAuthHeader ? (
                              <StatusPill status="info" dot={false}>
                                Auth header set
                              </StatusPill>
                            ) : null}
                          </div>
                          {server.canEdit ? (
                            <div className="text-xs text-af-dark-300 dark:text-af-light-300">{server.url}</div>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {showDefaultSwitch ? (
                            <label className="flex items-center gap-1.5 text-xs">
                              <input
                                type="checkbox"
                                checked={defaultChecked}
                                disabled={busy}
                                onChange={(event) => {
                                  const checked = event.target.checked;
                                  void handleToggleDefault(
                                    server,
                                    server.scope === 'global_optional'
                                      ? { userDefaultEnabled: checked }
                                      : { defaultEnabled: checked },
                                  );
                                }}
                              />
                              Default on
                            </label>
                          ) : null}
                          {server.canEdit ? (
                            <>
                              <button type="button" disabled={busy || testing} onClick={() => void handleTestRow(server)} className={BTN_SECONDARY}>
                                Test
                              </button>
                              <button type="button" disabled={busy} onClick={() => openEdit(server)} className={BTN_SECONDARY}>
                                Edit
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  clearNotices();
                                  setRemoving(server);
                                }}
                                className={BTN_SECONDARY}
                              >
                                Remove
                              </button>
                            </>
                          ) : null}
                        </div>
                      </div>
                      {rowResult ? (
                        <div className="mt-3 space-y-1 text-sm">
                          <p className={rowResult.ok ? 'text-af-status-success' : 'text-af-status-error'}>{rowResult.message}</p>
                          {rowResult.tools.map((tool) => (
                            <div key={tool.name} className="text-xs text-af-dark-300 dark:text-af-light-300">
                              <span className="font-medium text-af-dark-primary dark:text-af-light-primary">{tool.name}</span>
                              {tool.isReadOnly ? ' · Read-only' : ''} · {tool.description}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}

        <ConfirmDialog
          open={removing !== null}
          title="Remove MCP server?"
          confirmLabel="Remove"
          destructive
          busy={busy}
          onConfirm={() => void handleRemove()}
          onCancel={() => setRemoving(null)}
        >
          {removing ? (
            <p>
              Remove <span className="font-medium">{removing.name}</span>? Its tools will no longer be available.
            </p>
          ) : null}
        </ConfirmDialog>
      </Section>
    </div>
  );
}
