/**
 * `@agent-fabric/models/ui` — the shared model settings page. It holds data and
 * callbacks only; secrets reach it as `********` or `key_prefix`.
 */

export { ModelSettingsPage } from './page.js';
export type { ModelSettingsPageProps } from './page.js';
export { AddModelDialog, AddProviderDialog, DeleteProviderDialog, UpdateProviderDialog } from './dialogs.js';
export type {
  AddModelDialogProps,
  AddProviderDialogProps,
  DeleteProviderDialogProps,
  UpdateProviderDialogProps,
} from './dialogs.js';
export { ModelSelect, TestConnectionButton } from './parts.js';
export type { ModelSelectProps, TestConnectionButtonProps } from './parts.js';
export { createModelSettingsClient, ModelSettingsError } from './client.js';
export type { ModelSettingsClient, ModelSettingsClientOptions } from './client.js';
export type {
  FieldError,
  ProviderRuntime,
  ProvidersResponse,
  ProviderTypeView,
  ProviderView,
  TestResult,
} from '../http/contract.js';
