'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { SettingsSchema } from '../config/schema.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { Dialog } from './dialog.js';
import { FieldRenderer } from './field-renderer.js';
import { Button, Input, Select } from './primitives.js';

export type ProviderModelType = 'chat' | 'embedding';

export interface ProviderListItem {
  id: string;
  type: string;
  name: string;
  config: Record<string, unknown>;
  chatModels?: readonly { key: string; name: string }[];
  embeddingModels?: readonly { key: string; name: string }[];
}

export interface ProviderTypeDefinition {
  key: string;
  name: string;
  fields: SettingsSchema;
}

export interface ProvidersPanelApi {
  list(): Promise<readonly ProviderListItem[]>;
  create(input: { type: string; name: string; config: Record<string, unknown> }): Promise<unknown>;
  update(id: string, input: { name: string; config: Record<string, unknown> }): Promise<unknown>;
  remove(id: string): Promise<unknown>;
  addModel(id: string, model: { key: string; name: string; type: ProviderModelType }): Promise<unknown>;
  removeModel(id: string, model: { key: string; type: ProviderModelType }): Promise<unknown>;
}

export interface ProvidersPanelProps {
  api: ProvidersPanelApi;
  types: readonly ProviderTypeDefinition[];
}

type Editor =
  | { kind: 'create'; type: string }
  | { kind: 'edit'; provider: ProviderListItem }
  | null;

export function ProvidersPanel({ api, types }: ProvidersPanelProps): ReactNode {
  const apiRef = useRef(api);
  apiRef.current = api;
  const loadSeqRef = useRef(0);

  const [providers, setProviders] = useState<ProviderListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor>(null);
  const [modelTarget, setModelTarget] = useState<ProviderListItem | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ProviderListItem | null>(null);
  const [modelRemoveTarget, setModelRemoveTarget] = useState<
    { provider: ProviderListItem; key: string; type: ProviderModelType } | null
  >(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = [...(await apiRef.current.list())];
      if (seq !== loadSeqRef.current) return;
      setProviders(list);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error && err.message ? err.message : 'Unable to load providers');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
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
    setError(null);
    try {
      await apiRef.current.remove(removeTarget.id);
      setRemoveTarget(null);
      await reload();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Unable to remove provider');
    } finally {
      setBusy(false);
    }
  };

  const confirmRemoveModel = async (): Promise<void> => {
    if (!modelRemoveTarget) return;
    setBusy(true);
    setError(null);
    try {
      await apiRef.current.removeModel(modelRemoveTarget.provider.id, {
        key: modelRemoveTarget.key,
        type: modelRemoveTarget.type,
      });
      setModelRemoveTarget(null);
      await reload();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Unable to remove model');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-panel="providers" className="space-y-4">
      {error && !removeTarget && !modelRemoveTarget ? <p role="alert">{error}</p> : null}
      <div className="flex items-center justify-between">
        <h2>Model providers</h2>
        <Button
          variant="primary"
          disabled={loading || types.length === 0}
          onClick={() => setEditor({ kind: 'create', type: types[0]?.key ?? '' })}
        >
          Add provider
        </Button>
      </div>
      {loading ? <p>Loading...</p> : null}
      {!loading && providers.length === 0 ? <p>No providers configured.</p> : null}
      <ul>
        {providers.map((provider) => {
          const models = [
            ...(provider.chatModels ?? []).map((m) => ({ ...m, type: 'chat' as const })),
            ...(provider.embeddingModels ?? []).map((m) => ({ ...m, type: 'embedding' as const })),
          ];
          return (
            <li key={provider.id} data-provider={provider.id}>
              <div>
                <strong>{provider.name}</strong>
                <Button onClick={() => setEditor({ kind: 'edit', provider })}>Edit</Button>
                <Button onClick={() => setModelTarget(provider)}>Add model</Button>
                <Button onClick={() => setRemoveTarget(provider)}>Remove provider</Button>
              </div>
              <ul>
                {models.map((model) => (
                  <li key={`${model.type}:${model.key}`}>
                    {model.name} ({model.type})
                    <Button
                      onClick={() =>
                        setModelRemoveTarget({ provider, key: model.key, type: model.type })
                      }
                    >
                      Remove model
                    </Button>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>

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
        onCancel={() => setRemoveTarget(null)}
      >
        {removeTarget ? <p>Remove {removeTarget.name}?</p> : null}
        {error ? <p role="alert">{error}</p> : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={modelRemoveTarget !== null}
        title="Remove model?"
        confirmLabel="Remove"
        destructive
        busy={busy}
        onConfirm={() => void confirmRemoveModel()}
        onCancel={() => setModelRemoveTarget(null)}
      >
        {modelRemoveTarget ? (
          <p>Remove {modelRemoveTarget.key} from {modelRemoveTarget.provider.name}?</p>
        ) : null}
        {error ? <p role="alert">{error}</p> : null}
      </ConfirmDialog>
    </div>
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
          <option value="chat">chat</option>
          <option value="embedding">embedding</option>
        </Select>
        {error ? <p role="alert">{error}</p> : null}
        <Button type="submit" variant="primary" busy={busy}>Save model</Button>
      </form>
    </Dialog>
  );
}
