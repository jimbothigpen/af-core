'use client';

import type { Preferences } from '../auth/preferencesRoutes.js';
import { readApiError } from './read-api-error.js';

export interface PreferencesApi {
  get(): Promise<Preferences>;
  /** Merges `patch` into the stored preferences; `null` removes a key. */
  update(patch: Record<string, unknown>): Promise<Preferences>;
}

/** Client of the addresses served by `createPreferencesRoutes`. */
export function preferencesApi(path = '/api/user/preferences'): PreferencesApi {
  async function request(init: RequestInit): Promise<Preferences> {
    const response = await fetch(path, {
      ...init,
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
    });
    if (!response.ok) throw new Error(await readApiError(response));
    const body = (await response.json()) as { preferences?: unknown } | null;
    if (typeof body?.preferences !== 'object' || body.preferences === null) {
      throw new Error('Unexpected reply from the preferences');
    }
    return body.preferences as Preferences;
  }
  return {
    get: () => request({ method: 'GET' }),
    update: (patch) => request({ method: 'PATCH', body: JSON.stringify(patch) }),
  };
}
