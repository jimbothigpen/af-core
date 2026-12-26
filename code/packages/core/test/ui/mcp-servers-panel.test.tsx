// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { McpServersPanel, type McpServer, type McpServersApi } from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];
afterEach(() => {
for (const { root, container } of mounted.splice(0)) {
act(() => root.unmount());
container.remove();
}
});
const server: McpServer = {
id: 's1', name: 'Research', url: 'https://mcp.example.test', enabled: true,
scope: 'user', defaultEnabled: true, userDefaultEnabled: null, effectiveDefault: true,
authHeaderName: 'Authorization', hasAuthHeader: true, allowedTools: [], allowedGroups: [],
timeoutMs: 30000, isOwner: true, canEdit: true,
};
function makeApi(rows: McpServer[] = [server]) {
return {
list: vi.fn(async () => rows), create: vi.fn(async () => undefined),
update: vi.fn(async () => undefined), remove: vi.fn(async () => undefined),
test: vi.fn(async () => ({ ok: true, message: 'Connected', tools: [
{ name: 'search', description: 'Search documents', isReadOnly: true },
{ name: 'write', description: 'Write documents', isReadOnly: false },
] })),
} satisfies McpServersApi;
}
async function mount(api = makeApi(), isAdmin = false, onChanged = vi.fn()) {
const container = document.createElement('div');
document.body.appendChild(container);
const root = createRoot(container);
mounted.push({ root, container });
await act(async () => root.render(<McpServersPanel api={api} isAdmin={isAdmin} onChanged={onChanged} />));
return { container, api, onChanged };
}
function button(root: ParentNode, text: string) {
const result = [...root.querySelectorAll('button')].find(el => el.textContent?.trim() === text);
if (!result) throw new Error(`Missing button: ${text}`);
return result;
}
async function click(root: ParentNode, text: string) {
await act(async () => button(root, text).click());
}
async function input(root: ParentNode, name: string, value: string) {
const el = root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
await act(async () => {
Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
el.dispatchEvent(new Event('input', { bubbles: true }));
});
}

describe('McpServersPanel', () => {
it.each([false, true])('shows scope choices only to admins: %s', async isAdmin => {
const { container } = await mount(makeApi(), isAdmin);
expect(container.textContent).toContain('Research');
await click(container, 'Add server');
const options = [...container.querySelectorAll('select[name="scope"] option')].map(el => (el as HTMLOptionElement).value);
expect(options).toEqual(isAdmin ? ['user', 'global_required', 'global_optional'] : []);
});

it('tests new values, chooses tools and creates with onChanged', async () => {
const { container, api, onChanged } = await mount();
await click(container, 'Add server');
await input(container, 'name', 'New server');
await input(container, 'url', 'https://new.example.test/mcp');
await input(container, 'authHeaderValue', 'new-secret');
expect(container.querySelector('[data-tools]')).toBeNull();
await click(container, 'Test connection');
expect(api.test).toHaveBeenCalledWith(expect.objectContaining({ name: 'New server', url: 'https://new.example.test/mcp', authHeaderValue: 'new-secret' }));
expect(container.textContent).toContain('Search documents');
expect(container.textContent).toContain('Read-only');
await act(async () => container.querySelector<HTMLInputElement>('input[value="search"]')!.click());
await click(container, 'Save server');
expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ scope: 'user', allowedTools: ['search'], authHeaderValue: 'new-secret' }));
expect(onChanged).toHaveBeenCalledTimes(1);
expect(container.querySelector('input[type="password"]')).toBeNull();
});

it('tests a saved id and preserves the header when editing without a new value', async () => {
const { container, api, onChanged } = await mount();
await click(container, 'Test');
expect(api.test).toHaveBeenCalledWith({ id: 's1' });
await click(container, 'Edit');
expect(container.querySelector<HTMLInputElement>('input[name="authHeaderValue"]')!.value).toBe('');
expect(container.textContent).toContain('Leave blank to keep');
await input(container, 'name', 'Renamed');
await click(container, 'Save server');
const [id, patch] = api.update.mock.calls[0] as unknown as [string, Record<string, unknown>];
expect(id).toBe('s1');
expect(patch.name).toBe('Renamed');
expect(patch).not.toHaveProperty('authHeaderValue');
expect(patch.allowedTools).toEqual([]);
expect(onChanged).toHaveBeenCalledTimes(1);
});

it('requires a second click to remove and permits cancellation', async () => {
const { container, api, onChanged } = await mount();
await click(container, 'Remove');
expect(api.remove).not.toHaveBeenCalled();
await click(container, 'Cancel');
expect(api.remove).not.toHaveBeenCalled();
await click(container, 'Remove');
await click(container.querySelector('[role="dialog"]')!, 'Remove');
expect(api.remove).toHaveBeenCalledWith('s1');
expect(onChanged).toHaveBeenCalledTimes(1);
});

it('honors canEdit and ownership without exposing global scope controls to users', async () => {
const { container, api } = await mount(makeApi([{ ...server, scope: 'global_required', canEdit: false, isOwner: false }]));
expect(container.querySelector('select[name="scope"]')).toBeNull();
expect([...container.querySelectorAll('button')].some(el => el.textContent === 'Edit')).toBe(false);
expect([...container.querySelectorAll('button')].some(el => el.textContent === 'Remove')).toBe(false);
expect(api.update).not.toHaveBeenCalled();
});

it('shows API failures and does not signal changes on failure', async () => {
const api = makeApi();
api.remove.mockRejectedValueOnce(new Error('Denied'));
const { container, onChanged } = await mount(api);
await click(container, 'Remove');
await click(container.querySelector('[role="dialog"]')!, 'Remove');
expect(container.querySelector('[role="alert"]')?.textContent).toContain('Denied');
expect(onChanged).not.toHaveBeenCalled();
});

it('does not reload on inline api object re-renders and works with a fetch-backed route handler', async () => {
const rows: typeof server[] = [];
const listCalls = vi.fn();
const handler = async (req: Request): Promise<Response> => {
const url = new URL(req.url);
if (req.method === 'GET' && url.pathname === '/api/mcp-servers') {
listCalls();
return Response.json({ items: rows });
}
if (req.method === 'POST' && url.pathname === '/api/mcp-servers') {
const body = (await req.json()) as { name: string; url: string };
const created = { ...server, id: 's-route', name: body.name, url: body.url };
rows.push(created);
return Response.json(created, { status: 201 });
}
return new Response(null, { status: 404 });
};
const fetchApi = {
list: async () => (await (await handler(new Request('http://localhost/api/mcp-servers'))).json()).items,
create: async (body: unknown) => {
await handler(new Request('http://localhost/api/mcp-servers', {
method: 'POST',
headers: { 'content-type': 'application/json' },
body: JSON.stringify(body),
}));
},
update: async () => {},
remove: async () => {},
test: async () => ({ ok: true, message: 'OK', tools: [] }),
};
const { container } = await mount({ ...fetchApi } as unknown as ReturnType<typeof makeApi>);
expect(listCalls).toHaveBeenCalledTimes(1);
await click(container, 'Add server');
await input(container, 'name', 'Route MCP');
await input(container, 'url', 'https://mcp.example.com');
await click(container, 'Save server');
expect(container.textContent).toContain('Route MCP');
});
});
