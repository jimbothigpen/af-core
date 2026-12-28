'use client';

import type { McpServerItem } from '../mcp/serverRoutes.js';
import type { McpServersApi } from './mcp-servers-panel.js';
import { readApiError } from './read-api-error.js';

/** Client of the addresses served by `createMcpServerRoutes`, for `McpServersPanel`. */
export function mcpServersApi(basePath = '/api/mcp-servers'): McpServersApi {
  const base = basePath.replace(/\/+$/, '');
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method,
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(await readApiError(response));
    return (await response.json()) as T;
  }
  const at = (id: string): string => `/${encodeURIComponent(id)}`;
  return {
    list: async () => (await request<{ items: McpServerItem[] }>('GET', '')).items,
    create: (input) => request('POST', '', input),
    update: (id, patch) => request('PATCH', at(id), patch),
    remove: (id) => request('DELETE', at(id)),
    test: (target) => request('POST', '/test', target),
  };
}
