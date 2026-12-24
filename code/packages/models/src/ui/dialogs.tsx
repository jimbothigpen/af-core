'use client';

import { ConfirmDialog, FormField } from '@agent-fabric/core/ui';
import { useId, useState, type ReactNode } from 'react';
import type { ModelKind, ProviderTypeView, ProviderView } from '../http/contract.js';
import { ConfigFields, CONTROL, errorMessage, FormDialog, TextField, useConfigValues } from './form.js';

export interface AddProviderDialogProps {
  open: boolean;
  providerTypes: readonly ProviderTypeView[];
  onSubmit(input: { type: string; name: string; config: Record<string, any> }): Promise<void>;
  onClose(): void;
}

function AddProviderForm({ providerTypes, onSubmit, onClose }: Omit<AddProviderDialogProps, 'open'>): ReactNode {
  const id = useId();
  const [type, setType] = useState(providerTypes[0]?.key ?? '');
  const [name, setName] = useState('');
  const fields = providerTypes.find((t) => t.key === type)?.fields ?? [];
  const values = useConfigValues(fields);
  return (
    <FormDialog
      title="Add provider"
      submitLabel="Add"
      shownFields={['type', 'name', ...fields.map((f) => f.key)]}
      onSubmit={() => onSubmit({ type, name, config: values.config() })}
      onClose={onClose}
    >
      {(errors) => (
        <>
          <FormField label="Type" htmlFor={id} error={errors.type}>
            <select
              id={id}
              className={CONTROL}
              value={type}
              onChange={(e) => {
                setType(e.target.value);
                values.reset();
              }}
            >
              {providerTypes.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.name}
                </option>
              ))}
            </select>
          </FormField>
          <TextField label="Name" value={name} onChange={setName} required error={errors.name} />
          <ConfigFields fields={fields} values={values} errors={errors} />
        </>
      )}
    </FormDialog>
  );
}

export function AddProviderDialog({ open, ...props }: AddProviderDialogProps): ReactNode {
  return open ? <AddProviderForm {...props} /> : null;
}

export interface UpdateProviderDialogProps {
  open: boolean;
  /** As returned by `GET`: secrets already redacted. */
  provider: ProviderView | null;
  onSubmit(input: { name: string; config: Record<string, any> }): Promise<void>;
  onClose(): void;
}

function UpdateProviderForm({
  provider,
  onSubmit,
  onClose,
}: Omit<UpdateProviderDialogProps, 'open' | 'provider'> & { provider: ProviderView }): ReactNode {
  const [name, setName] = useState(provider.name);
  const fields = provider.fields ?? [];
  const values = useConfigValues(fields, provider.config ?? {});
  return (
    <FormDialog
      title={`Edit ${provider.name}`}
      submitLabel="Save"
      shownFields={['name', ...fields.map((f) => f.key)]}
      onSubmit={() => onSubmit({ name, config: values.config() })}
      onClose={onClose}
    >
      {(errors) => (
        <>
          <TextField label="Name" value={name} onChange={setName} required error={errors.name} />
          <ConfigFields fields={fields} values={values} errors={errors} />
        </>
      )}
    </FormDialog>
  );
}

export function UpdateProviderDialog({ open, provider, ...props }: UpdateProviderDialogProps): ReactNode {
  return open && provider ? <UpdateProviderForm key={provider.id} provider={provider} {...props} /> : null;
}

export interface DeleteProviderDialogProps {
  open: boolean;
  provider: ProviderView | null;
  onConfirm(): Promise<void>;
  onClose(): void;
}

function DeleteProviderConfirm({
  provider,
  onConfirm,
  onClose,
}: Omit<DeleteProviderDialogProps, 'open' | 'provider'> & { provider: ProviderView }): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <ConfirmDialog
      open
      destructive
      busy={busy}
      title={`Delete ${provider.name}?`}
      confirmLabel="Delete"
      onCancel={onClose}
      onConfirm={async () => {
        setBusy(true);
        try {
          await onConfirm();
          onClose();
        } catch (err) {
          setError(errorMessage(err));
          setBusy(false);
        }
      }}
    >
      The provider and its models are removed.
      {error ? (
        <p role="alert" className="text-af-status-error">
          {error}
        </p>
      ) : null}
    </ConfirmDialog>
  );
}

export function DeleteProviderDialog({ open, provider, ...props }: DeleteProviderDialogProps): ReactNode {
  return open && provider ? <DeleteProviderConfirm provider={provider} {...props} /> : null;
}

export interface AddModelDialogProps {
  open: boolean;
  onSubmit(input: { type: ModelKind; key: string; name?: string }): Promise<void>;
  onClose(): void;
}

function AddModelForm({ onSubmit, onClose }: Omit<AddModelDialogProps, 'open'>): ReactNode {
  const id = useId();
  const [type, setType] = useState<ModelKind>('chat');
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  return (
    <FormDialog
      title="Add model"
      submitLabel="Add"
      shownFields={['type', 'key', 'name']}
      onSubmit={() => onSubmit({ type, key, ...(name && { name }) })}
      onClose={onClose}
    >
      {(errors) => (
        <>
          <FormField label="Kind" htmlFor={id} error={errors.type}>
            <select id={id} className={CONTROL} value={type} onChange={(e) => setType(e.target.value as ModelKind)}>
              <option value="chat">Chat</option>
              <option value="embedding">Embedding</option>
            </select>
          </FormField>
          <TextField label="Model key" value={key} onChange={setKey} required error={errors.key} />
          <TextField label="Display name" value={name} onChange={setName} error={errors.name} />
        </>
      )}
    </FormDialog>
  );
}

export function AddModelDialog({ open, ...props }: AddModelDialogProps): ReactNode {
  return open ? <AddModelForm {...props} /> : null;
}
