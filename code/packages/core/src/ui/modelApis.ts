'use client';

import type { ModelRolesApi } from './model-roles-panel.js';
import type { ProviderListItem, ProvidersPanelApi } from './providers-panel.js';
import { readApiError } from './read-api-error.js';

async function request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
const response = await fetch(url, {
method,
credentials: 'same-origin',
headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
if (!response.ok) throw new Error(await readApiError(response));
if (response.status === 204) return undefined as T;
return await response.json() as T;
}

export function providersApi(basePath = '/api/providers'): ProvidersPanelApi {
const base = basePath.replace(/\/+$/, '');
const path = (id: string): string => `${base}/${encodeURIComponent(id)}`;
return {
list: () => request<ProviderListItem[]>(base),
create: (input) => request(base, 'POST', input),
update: (id, input) => request(path(id), 'PATCH', input),
remove: (id) => request(path(id), 'DELETE'),
addModel: (id, model) => request(`${path(id)}/models`, 'POST', model),
removeModel: (id, model) => request(`${path(id)}/models`, 'DELETE', model),
};
}

export function modelRolesApi(basePath = '/api/model-roles'): ModelRolesApi {
const base = basePath.replace(/\/+$/, '');
return {
load: () => request(base),
save: async (roles) => { await request(base, 'PUT', { roles }); },
test: (key, slot) => request(`${base}/test`, 'POST', { key, slot }),
};
}
