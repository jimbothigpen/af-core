'use client';

import type { BuiltInAgentUpdate, BuiltInAgentView } from '../agent/definitions.js';
import { readApiError } from './read-api-error.js';

export interface AgentsApi {
  list(): Promise<BuiltInAgentView[]>;
  update(key: string, patch: BuiltInAgentUpdate): Promise<BuiltInAgentView>;
}

/** Client of the addresses served by `createAgentDefinitionRoutes`. */
export function agentsApi(basePath = '/api/agents'): AgentsApi {
  const base = basePath.replace(/\/+$/, '');
  async function request<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetch(url, {
      ...init,
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
    });
    if (!response.ok) throw new Error(await readApiError(response));
    return (await response.json()) as T;
  }
  return {
    list: async () => (await request<{ agents: BuiltInAgentView[] }>(base, { method: 'GET' })).agents,
    update: (key, patch) =>
      request(`${base}/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  };
}
