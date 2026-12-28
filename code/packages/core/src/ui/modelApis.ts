'use client';

import type { ModelRolesApi } from './model-roles-panel.js';
import { defineSettings, type SettingsSchema } from '../config/schema.js';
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

interface ProviderListReply {
providers: ProviderListItem[];
types?: { key: string; name: string; fields: Pick<SettingsSchema, 'definition'> }[];
}

export function providersApi(basePath = '/api/providers'): ProvidersPanelApi {
const base = basePath.replace(/\/+$/, '');
const path = (id: string): string => `${base}/${encodeURIComponent(id)}`;
// `createProviderRoutes` answers `{ providers, types }`; a plain list is read too.
let types: ProviderListReply['types'];
return {
list: async () => {
const reply = await request<ProviderListItem[] | ProviderListReply>(base);
if (Array.isArray(reply)) return reply;
types = reply?.types;
return reply?.providers;
},
types: async () => (types ?? []).map(type => ({ key: type.key, name: type.name, fields: defineSettings(type.fields.definition) })),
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
test: async (role, slot) => {
const result = await request<{ ok: boolean; message?: string; error?: string; latencyMs?: number }>(`${base}/test`, 'POST', { role, targets: slot.targets });
const { error, ...rest } = result;
return { ...rest, message: rest.message ?? error ?? '' };
},
};
}
