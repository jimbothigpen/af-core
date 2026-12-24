import type { FieldError, ModelKind, ProvidersResponse, TestResult } from '../http/contract.js';

/** The data and callbacks the settings page runs on. */
export interface ModelSettingsClient {
  load(): Promise<ProvidersResponse>;
  addProvider(input: { type: string; name: string; config: Record<string, any> }): Promise<void>;
  updateProvider(id: string, input: { name: string; config: Record<string, any> }): Promise<void>;
  deleteProvider(id: string): Promise<void>;
  addModel(id: string, input: { type: ModelKind; key: string; name?: string }): Promise<void>;
  removeModel(id: string, input: { type: ModelKind; key: string }): Promise<void>;
  testConnection(id: string): Promise<TestResult>;
}

export class ModelSettingsError extends Error {
  constructor(
    message: string,
    readonly fields: FieldError[] = [],
  ) {
    super(message);
    this.name = 'ModelSettingsError';
  }
}

export interface ModelSettingsClientOptions {
  /** Where the providers routes are mounted; default `/api/providers`. */
  basePath?: string;
  fetch?: typeof fetch;
  /** Added to every request, e.g. the service's CSRF header. */
  headers?: () => Record<string, string>;
}

export function createModelSettingsClient(options: ModelSettingsClientOptions = {}): ModelSettingsClient {
  const base = options.basePath ?? '/api/providers';

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const send = options.fetch ?? globalThis.fetch;
    const response = await send(`${base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers?.(),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = (await response.json().catch(() => undefined)) as any;
    if (!response.ok) {
      throw new ModelSettingsError(payload?.error ?? `Request failed (HTTP ${response.status})`, payload?.fields);
    }
    return payload as T;
  }

  const at = (id: string) => `/${encodeURIComponent(id)}`;

  return {
    load: () => call('GET', ''),
    addProvider: async (input) => void (await call('POST', '', input)),
    updateProvider: async (id, input) => void (await call('PATCH', at(id), input)),
    deleteProvider: async (id) => void (await call('DELETE', at(id))),
    addModel: async (id, input) => void (await call('POST', `${at(id)}/models`, input)),
    removeModel: async (id, input) => void (await call('DELETE', `${at(id)}/models`, input)),
    testConnection: (id) => call('POST', `${at(id)}/test`),
  };
}
