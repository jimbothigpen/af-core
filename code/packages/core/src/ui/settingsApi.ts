'use client';

import type { SettingsPayload, SettingsUpdatePayload } from '../config/settingsRoutes.js';
import { readApiError } from './read-api-error.js';

export interface SettingsApi {
  load(): Promise<SettingsPayload>;
  /** Saves the sent keys, all or none. */
  save(values: Record<string, unknown>): Promise<SettingsUpdatePayload>;
}

/** Client of the addresses served by `createSettingsRoutes`. */
export function settingsApi(basePath = '/api/settings'): SettingsApi {
  const url = basePath.replace(/\/+$/, '');
  async function request<T>(method: string, body?: unknown): Promise<T> {
    const response = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(await readApiError(response));
    return (await response.json()) as T;
  }
  return {
    load: () => request('GET'),
    save: (values) => request('PATCH', values),
  };
}
