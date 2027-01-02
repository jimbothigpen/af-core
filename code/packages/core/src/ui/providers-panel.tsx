'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { defineSettings, type SettingsSchema } from '../config/schema.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { Dialog } from './dialog.js';
import { FieldRenderer } from './field-renderer.js';
import { Button, Input, RequestState, Section, Select, Toolbar } from './primitives.js';

export type ProviderModelType = 'chat' | 'embedding' | 'reranker' | 'decision' | 'stt' | 'tts' | 'ocr' | 'pii_guard';

const modelKinds: readonly ProviderModelType[] = ['chat', 'embedding', 'reranker', 'decision', 'stt', 'tts', 'ocr', 'pii_guard'];

const defaultProviderTypes: readonly ProviderTypeDefinition[] = [{
key: 'openai',
name: 'OpenAI-compatible',
fields: defineSettings({
  baseURL: { type: 'string', label: 'Base URL', description: 'API base URL' },
  apiKey: { type: 'string', label: 'API key', secret: true },
}),
}];

export function providerModels(provider: ProviderListItem): { key: string; name: string; type: ProviderModelType }[] {
return modelKinds.flatMap(type => (provider.models?.[type] ?? provider[`${type}Models`] ?? []).map(model => ({ ...model, type })));
}

export interface ProviderListItem {
  id: string;
  type: string;
  name: string;
  config: Record<string, unknown>;
  /** Models of every kind, as `createProviderRoutes` lists them. */
  models?: Partial<Record<ProviderModelType, readonly { key: string; name: string }[]>>;
  chatModels?: readonly { key: string; name: string }[];
  embeddingModels?: readonly { key: string; name: string }[];
  rerankerModels?: readonly { key: string; name: string }[];
  decisionModels?: readonly { key: string; name: string }[];
  sttModels?: readonly { key: string; name: string }[];
  ttsModels?: readonly { key: string; name: string }[];
  ocrModels?: readonly { key: string; name: string }[];
  pii_guardModels?: readonly { key: string; name: string }[];
}

export interface ProviderTypeDefinition {
  key: string;
  name: string;
  fields: SettingsSchema;
}

export interface ProvidersPanelApi {
  list(): Promise<readonly ProviderListItem[]>;
  /** The provider types of the server, read after `list`. */
  types?(): Promise<readonly ProviderTypeDefinition[]>;
  create(input: { type: string; name: string; config: Record<string, unknown> }): Promise<unknown>;
  update(id: string, input: { name: string; config: Record<string, unknown> }): Promise<unknown>;
  remove(id: string): Promise<unknown>;
  addModel(id: string, model: { key: string; name: string; type: ProviderModelType }): Promise<unknown>;
  removeModel(id: string, model: { key: string; type: ProviderModelType }): Promise<unknown>;
}

export interface ProvidersPanelProps {
  api: ProvidersPanelApi;
  types?: readonly ProviderTypeDefinition[];
}

type Editor =
  | { kind: 'create'; type: string }
  | { kind: 'edit'; provider: ProviderListItem }
  | null;

export function ProvidersPanel({ api, types: ownTypes }: ProvidersPanelProps): ReactNode {
  const apiRef = useRef(api);
  apiRef.current = api;
  const loadSeqRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const [serverTypes, setServerTypes] = useState<readonly ProviderTypeDefinition[]>([]);
  const types = ownTypes ?? (serverTypes.length > 0 ? serverTypes : defaultProviderTypes);

  const [providers, setProviders] = useState<ProviderListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor>(null);
  const [modelTarget, setModelTarget] = useState<ProviderListItem | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ProviderListItem | null>(null);
  const [modelRemoveTarget, setModelRemoveTarget] = useState<
    { provider: ProviderListItem; key: string; type: ProviderModelType } | null
  >(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    if (!hasLoadedRef.current) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    setLoadError(null);
    try {
      const raw = await apiRef.current.list();
      const named = await apiRef.current.types?.();
      if (seq !== loadSeqRef.current) return;
      setServerTypes(named ?? []);
      if (!Array.isArray(raw)) {
        throw new Error('Unexpected reply from the providers list');
      }
      hasLoadedRef.current = true;
      setProviders([...raw]);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(err instanceof Error && err.message ? err.message : 'Unable to load providers');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void reload();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [reload]);

  const editorType = editor?.kind === 'edit' ? editor.provider.type : editor?.type ?? '';
  const typeDef = types.find((t) => t.key === editorType);
  const initialValues = editor?.kind === 'edit' ? editor.provider.config : undefined;
  const editorName = editor?.kind === 'edit' ? editor.provider.name : '';

  const saveProvider = async (payload: Record<string, unknown>, name: string): Promise<void> => {
    if (!editor || !typeDef) return;
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Name is required.');
    if (editor.kind === 'create') {
      await apiRef.current.create({ type: editor.type, name: trimmed, config: payload });
    } else {
      await apiRef.current.update(editor.provider.id, { name: trimmed, config: payload });
    }
    setEditor(null);
    await reload();
  };

  const saveModel = async (model: { key: string; name: string; type: ProviderModelType }): Promise<void> => {
    if (!modelTarget) return;
    await apiRef.current.addModel(modelTarget.id, model);
    setModelTarget(null);
    await reload();
  };

  const confirmRemove = async (): Promise<void> => {
    if (!removeTarget) return;
    setBusy(true);
    setRemoveError(null);
    try {
      await apiRef.current.remove(removeTarget.id);
      setRemoveTarget(null);
      setRemoveError(null);
      await reload();
    } catch (err) {
      setRemoveError(err instanceof Error && err.message ? err.message : 'Unable to remove provider');
    } finally {
      setBusy(false);
    }
  };

  const confirmRemoveModel = async (): Promise<void> => {
    if (!modelRemoveTarget) return;
    setBusy(true);
    setRemoveError(null);
    try {
      await apiRef.current.removeModel(modelRemoveTarget.provider.id, {
        key: modelRemoveTarget.key,
        type: modelRemoveTarget.type,
      });
      setModelRemoveTarget(null);
      setRemoveError(null);
      await reload();
    } catch (err) {
      setRemoveError(err instanceof Error && err.message ? err.message : 'Unable to remove model');
    } finally {
      setBusy(false);
    }
  };

  const showInitialState = !hasLoadedRef.current && (loading || Boolean(loadError));

  return (
    <Section title="Model providers" data-panel="providers">
      <Toolbar
        actions={
          <Button
            variant="primary"
            disabled={loading || refreshing || types.length === 0}
            onClick={() => setEditor({ kind: 'create', type: types[0]?.key ?? '' })}
          >
            Add provider
          </Button>
        }
      />

      {showInitialState ? (
        <RequestState loading={loading} error={loadError} onRetry={() => void reload()} />
      ) : (
        <>
          {loadError ? (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-af border border-af-status-error/40 bg-af-status-error/10 px-3 py-2 text-sm text-af-status-error">
              <span>{loadError}</span>
              <Button variant="secondary" size="sm" onClick={() => void reload()}>Retry</Button>
            </div>
          ) : null}

          {providers.length === 0 ? (
            <RequestState
              empty
              emptyTitle="No providers configured."
              emptyDescription="Add a model provider to get started."
            />
          ) : (
            <ul className="space-y-3">
              {providers.map((provider) => {
                const models = providerModels(provider);
                return (
                  <li
                    key={provider.id}
                    data-provider={provider.id}
                    className="space-y-3 rounded-af border border-af-light-200 p-4 dark:border-af-dark-200"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <strong className="font-medium text-af-dark-primary dark:text-af-light-primary">
                        {provider.name}
                      </strong>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button variant="secondary" size="sm" onClick={() => setEditor({ kind: 'edit', provider })}>
                          Edit
                        </Button>
                        <Button variant="secondary" size="sm" onClick={() => setModelTarget(provider)}>
                          Add model
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            setRemoveError(null);
                            setRemoveTarget(provider);
                          }}
                        >
                          Remove provider
                        </Button>
                      </div>
                    </div>
                    {models.length > 0 ? (
                      <ul className="space-y-2">
                        {models.map((model) => (
                          <li
                            key={`${model.type}:${model.key}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-af border border-af-light-200 bg-af-light-primary px-3 py-2 text-sm dark:border-af-dark-200 dark:bg-af-dark-primary"
                          >
                            <span>
                              {model.name}{' '}
                              <span className="text-xs text-af-dark-300 dark:text-af-light-300">
                                ({model.type})
                              </span>
                            </span>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                setRemoveError(null);
                                setModelRemoveTarget({ provider, key: model.key, type: model.type });
                              }}
                            >
                              Remove model
                            </Button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      <ProviderEditorDialog
        key={editor ? (editor.kind === 'edit' ? `edit-${editor.provider.id}` : 'create') : 'closed'}
        editor={editor}
        types={types}
        typeDef={typeDef}
        name={editorName}
        values={initialValues}
        onClose={() => setEditor(null)}
        onTypeChange={(type) => setEditor({ kind: 'create', type })}
        onSave={saveProvider}
      />

      {modelTarget ? (
        <ModelDialog
          key={modelTarget.id}
          onClose={() => setModelTarget(null)}
          onSave={saveModel}
        />
      ) : null}

      <ConfirmDialog
        open={removeTarget !== null}
        title="Remove provider?"
        confirmLabel="Remove"
        destructive
        busy={busy}
        onConfirm={() => void confirmRemove()}
        onCancel={() => {
          setRemoveTarget(null);
          setRemoveError(null);
        }}
      >
        {removeTarget ? <p>Remove {removeTarget.name}?</p> : null}
        {removeError ? <p role="alert">{removeError}</p> : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={modelRemoveTarget !== null}
        title="Remove model?"
        confirmLabel="Remove"
        destructive
        busy={busy}
        onConfirm={() => void confirmRemoveModel()}
        onCancel={() => {
          setModelRemoveTarget(null);
          setRemoveError(null);
        }}
      >
        {modelRemoveTarget ? (
          <p>Remove {modelRemoveTarget.key} from {modelRemoveTarget.provider.name}?</p>
        ) : null}
        {removeError ? <p role="alert">{removeError}</p> : null}
      </ConfirmDialog>
    </Section>
  );
}

function ProviderEditorDialog({
  editor,
  types,
  typeDef,
  name: initialName,
  values,
  onClose,
  onTypeChange,
  onSave,
}: {
  editor: Editor;
  types: readonly ProviderTypeDefinition[];
  typeDef: ProviderTypeDefinition | undefined;
  name: string;
  values?: Record<string, unknown>;
  onClose(): void;
  onTypeChange(type: string): void;
  onSave(payload: Record<string, unknown>, name: string): Promise<void>;
}): ReactNode {
  const [name, setName] = useState(initialName);
  const selectedType = editor?.kind === 'edit' ? editor.provider.type : editor?.type ?? '';
  const shownTypeDef = typeDef;
  const open = editor !== null;
  return (
    <Dialog open={open} onClose={onClose} title={editor?.kind === 'edit' ? 'Edit provider' : 'Add provider'}>
      {shownTypeDef ? (
        <div className="space-y-4">
          {editor?.kind === 'create' && types.length > 1 ? (
            <Select
              name="provider-type"
              label="Type"
              value={selectedType}
              onChange={(event) => onTypeChange(event.target.value)}
            >
              {types.map((t) => (
                <option key={t.key} value={t.key}>{t.name}</option>
              ))}
            </Select>
          ) : null}
          <Input
            name="provider-name"
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <FieldRenderer
            key={shownTypeDef.key}
            schema={shownTypeDef.fields}
            values={values}
            saveLabel="Save provider"
            onSave={(payload) => onSave(payload, name)}
          />
        </div>
      ) : editor ? (
        <div className="space-y-4">
          <p>Provider type {selectedType} is not available here.</p>
          <div className="flex justify-end">
            <Button onClick={onClose}>Close</Button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}

function ModelDialog({
  onClose,
  onSave,
}: {
  onClose(): void;
  onSave(model: { key: string; name: string; type: ProviderModelType }): Promise<void>;
}): ReactNode {
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<ProviderModelType>('chat');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setError(null);
    if (!key.trim() || !name.trim()) {
      setError('Key and name are required.');
      return;
    }
    setBusy(true);
    try {
      await onSave({ key: key.trim(), name: name.trim(), type });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title="Add model">
      <form onSubmit={(event) => void submit(event)} className="space-y-4">
        <Input name="model-key" label="Key" value={key} onChange={(e) => setKey(e.target.value)} />
        <Input name="model-name" label="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <Select
          name="model-type"
          label="Type"
          value={type}
          onChange={(e) => setType(e.target.value as ProviderModelType)}
        >
          {modelKinds.map(kind => <option key={kind} value={kind}>{kind}</option>)}
        </Select>
        {error ? <p role="alert">{error}</p> : null}
        <Button type="submit" variant="primary" busy={busy}>Save model</Button>
      </form>
    </Dialog>
  );
}
