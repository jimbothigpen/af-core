/**
 * Wire shapes and ports of the shared model settings, used by both `./http`
 * and `./ui`. No runtime imports: the UI bundle must stay free of Node code.
 */

import type { Model, UIConfigField } from '../types.js';

/** What a stored secret looks like outside the server. */
export const REDACTED = '********';

export type ModelKind = 'chat' | 'embedding';

/** A configured provider as the service stores it, secrets included. */
export interface ProviderRecord {
  id: string;
  name: string;
  type: string;
  config: Record<string, any>;
  chatModels: Model[];
  embeddingModels: Model[];
}

/**
 * The service's provider store. `getActiveProviders` must return `type` and the
 * unredacted `config`; `modelRegistryPort()` adapts a shared `ModelRegistry`.
 */
export interface ModelSettingsRegistry {
  getActiveProviders(): ProviderRecord[] | Promise<ProviderRecord[]>;
  addProvider(type: string, name: string, config: Record<string, any>): unknown;
  updateProvider(id: string, name: string, config: Record<string, any>): unknown;
  removeProvider(id: string): unknown;
  addProviderModel(id: string, type: ModelKind, model: Model): unknown;
  removeProviderModel(id: string, type: ModelKind, modelKey: string): unknown;
}

/** `fields` of type `password` mark the secrets; a `key` may be a dot path. */
export interface SecretsPort {
  redact(config: Record<string, any>, fields: readonly UIConfigField[]): Record<string, any>;
  merge(
    stored: Record<string, any>,
    incoming: Record<string, any>,
    fields: readonly UIConfigField[],
  ): Record<string, any>;
}

export interface AuthResult {
  ok: boolean;
  isAdmin: boolean;
  /** When a boolean, it alone decides writes and `/test`; otherwise `isAdmin` does. */
  operator?: boolean;
  userId: string;
  tenantId: string;
  /** Ordered role names, if the service has them per request. */
  roles?: readonly string[];
}

export interface FieldError {
  /** Dot path of a field, or of a whole map such as a role map. */
  field: string;
  message: string;
}

export interface ProviderRuntime {
  sessions: number;
  maxSessions: number;
}

export interface TestResult {
  ok: boolean;
  modelsCount?: number;
  sample?: string;
  /** The model answered, but with no visible text. */
  reasoningOnly?: boolean;
  error?: string;
}

/** A provider as `GET /api/providers` returns it. `config`, `fields` and `key_prefix` are for writers only. */
export interface ProviderView {
  id: string;
  name: string;
  type?: string;
  chatModels: Model[];
  embeddingModels: Model[];
  config?: Record<string, any>;
  fields?: UIConfigField[];
  /** Last 4 characters of a key of 20 or more. */
  key_prefix?: string;
  runtime?: ProviderRuntime;
}

export interface ProviderTypeView {
  key: string;
  name: string;
  fields: UIConfigField[];
}

export interface ProvidersResponse {
  providers: ProviderView[];
  providerTypes: ProviderTypeView[];
  canWrite: boolean;
}
