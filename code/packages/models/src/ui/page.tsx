'use client';

import { Card, EmptyState, Section } from '@agent-fabric/core/ui';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ModelKind, ProvidersResponse, ProviderView } from '../http/contract.js';
import { createModelSettingsClient, type ModelSettingsClient } from './client.js';
import { AddModelDialog, AddProviderDialog, DeleteProviderDialog, UpdateProviderDialog } from './dialogs.js';
import { BUTTON, errorMessage, PRIMARY } from './form.js';
import { TestConnectionButton } from './parts.js';

export interface ModelSettingsPageProps {
  /** Default: `createModelSettingsClient()` on `/api/providers`. */
  client?: ModelSettingsClient;
  title?: string;
  description?: string;
}

type Open = { dialog: 'add' } | { dialog: 'edit' | 'delete' | 'model'; provider: ProviderView } | null;

export function ModelSettingsPage({
  client: given,
  title = 'Model providers',
  description,
}: ModelSettingsPageProps): ReactNode {
  const client = useMemo(() => given ?? createModelSettingsClient(), [given]);
  const [data, setData] = useState<ProvidersResponse>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState<Open>(null);
  const close = useCallback(() => setOpen(null), []);

  const reload = useCallback(async () => {
    try {
      setData(await client.load());
      setError(undefined);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [client]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** A change, then the server's view of it. */
  const then = async (change: Promise<void>): Promise<void> => {
    await change;
    await reload();
  };

  const selected = open && open.dialog !== 'add' ? open.provider : null;
  const canWrite = data?.canWrite === true;

  const models = (provider: ProviderView, kind: ModelKind, label: string): ReactNode => {
    const list = kind === 'chat' ? provider.chatModels : provider.embeddingModels;
    if (list.length === 0) return null;
    return (
      <div>
        <h4 className="text-xs font-semibold text-af-dark-300 dark:text-af-light-300">{label}</h4>
        <ul className="mt-1 flex flex-wrap gap-2">
          {list.map((model) => (
            <li
              key={model.key}
              className="flex items-center gap-1 rounded-af border border-af-light-200 px-2 py-0.5 text-sm dark:border-af-dark-200"
            >
              <span className={model.key === 'error' ? 'text-af-status-error' : undefined}>{model.name}</span>
              {canWrite && model.key !== 'error' ? (
                <button
                  type="button"
                  aria-label={`Remove ${model.name}`}
                  onClick={async () => {
                    try {
                      await then(client.removeModel(provider.id, { type: kind, key: model.key }));
                    } catch (err) {
                      setError(errorMessage(err));
                    }
                  }}
                >
                  ×
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
    );
  };

  return (
    <Section
      title={title}
      description={description}
      actions={
        canWrite ? (
          <button type="button" className={PRIMARY} onClick={() => setOpen({ dialog: 'add' })}>
            Add provider
          </button>
        ) : undefined
      }
    >
      {error ? (
        <p role="alert" className="text-sm text-af-status-error">
          {error}
        </p>
      ) : null}
      {!data && !error ? <p role="status">Loading…</p> : null}
      {data && data.providers.length === 0 ? <EmptyState title="No providers yet" /> : null}
      {data?.providers.map((provider) => (
        <Card
          key={provider.id}
          title={provider.name}
          description={[
            provider.type,
            provider.key_prefix ? `key ending ${provider.key_prefix}` : null,
            provider.runtime ? `sessions ${provider.runtime.sessions} / ${provider.runtime.maxSessions}` : null,
          ]
            .filter(Boolean)
            .join(' · ')}
          footer={
            canWrite ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={BUTTON}
                  aria-label={`Add model to ${provider.name}`}
                  onClick={() => setOpen({ dialog: 'model', provider })}
                >
                  Add model
                </button>
                <button
                  type="button"
                  className={BUTTON}
                  aria-label={`Edit ${provider.name}`}
                  onClick={() => setOpen({ dialog: 'edit', provider })}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className={BUTTON}
                  aria-label={`Delete ${provider.name}`}
                  onClick={() => setOpen({ dialog: 'delete', provider })}
                >
                  Delete
                </button>
                {/* Remounted after an edit, so an old result is not shown for a new configuration. */}
                <TestConnectionButton
                  key={JSON.stringify(provider.config)}
                  onTest={() => client.testConnection(provider.id)}
                />
              </div>
            ) : undefined
          }
        >
          <div className="space-y-2">
            {models(provider, 'chat', 'Chat models')}
            {models(provider, 'embedding', 'Embedding models')}
          </div>
        </Card>
      ))}
      <AddProviderDialog
        open={open?.dialog === 'add'}
        providerTypes={data?.providerTypes ?? []}
        onSubmit={(input) => then(client.addProvider(input))}
        onClose={close}
      />
      <UpdateProviderDialog
        open={open?.dialog === 'edit'}
        provider={selected}
        onSubmit={(input) => then(client.updateProvider(selected!.id, input))}
        onClose={close}
      />
      <DeleteProviderDialog
        open={open?.dialog === 'delete'}
        provider={selected}
        onConfirm={() => then(client.deleteProvider(selected!.id))}
        onClose={close}
      />
      <AddModelDialog
        open={open?.dialog === 'model'}
        onSubmit={(input) => then(client.addModel(selected!.id, input))}
        onClose={close}
      />
    </Section>
  );
}
