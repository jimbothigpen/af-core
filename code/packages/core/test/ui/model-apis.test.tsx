// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { modelRolesApi, providersApi, standardSettingsSections } from '../../src/ui/index.js';
import { omittedParts } from './omitted-parts.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

it('uses the shared HTTP routes, encoded IDs and apiError messages', async () => {
const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
vi.stubGlobal('fetch', fetcher);
const api = providersApi('/custom/providers/');
await api.update('a/b', { name: 'Local', config: { apiKey: '********' } });
expect(fetcher.mock.calls[0]![0]).toBe('/custom/providers/a%2Fb');
expect(fetcher.mock.calls[0]![1]).toMatchObject({ method: 'PATCH', credentials: 'same-origin' });
await api.addModel('p', { key: 'voice', name: 'Voice', type: 'tts' });
expect(fetcher.mock.calls[1]![0]).toBe('/custom/providers/p/models');
fetcher.mockResolvedValueOnce(Response.json({ message: 'Admin required' }, { status: 403 }));
await expect(modelRolesApi().load()).rejects.toThrow('Admin required');
});

it('renders default sections, filters model kinds, locks environment roles and shows failed tests', async () => {
const slot = { enabled: true, targets: [{ providerId: 'local', modelKey: 'chat' }], failOpen: false };
vi.stubGlobal('fetch', vi.fn(async (url: string) => {
if (url === '/api/providers') return Response.json([{ id: 'local', type: 'openai', name: 'Local', config: { apiKey: '********' }, chatModels: [{ key: 'chat', name: 'Chat' }], embeddingModels: [{ key: 'vec', name: 'Vectors' }] }]);
if (url === '/api/model-roles/test') return Response.json({ message: 'Local fake unavailable' }, { status: 503 });
return Response.json({ definitions: [{ key: 'agent', name: 'Agent', category: 'chat', description: 'Runs agents.' }, { key: 'embedding', name: 'Embedding', category: 'retrieval', description: 'Search vectors.' }], roles: { agent: slot, embedding: { ...slot, source: 'env', envVar: 'AF_ROLE_EMBEDDING' } } });
}));
const sections = standardSettingsSections({ ...omittedParts, agents: true, authentication: { localEnabled: true, oidcEnabled: false, isAdmin: true }, providers: true, modelRoles: true, own: [{ id: 'own', title: 'Own', render: () => null }], audit: { unavailable: 'Unavailable' } });
expect(sections.map(s => s.id)).toEqual(['auth', 'providers', 'models', 'agents', 'own', 'audit']);
const container = document.createElement('div');
document.body.append(container);
const root = createRoot(container);
try {
await act(async () => { root.render(<>{sections.find(s => s.id === 'providers')!.render({ canEdit: true })}{sections.find(s => s.id === 'models')!.render({ canEdit: true })}</>); });
const agent = container.querySelector('[data-role-key="agent"]')!;
const embedding = container.querySelector('[data-role-key="embedding"]')!;
expect(agent.querySelector('select')?.textContent).toContain('Chat');
expect(agent.querySelector('select')?.textContent).not.toContain('Vectors');
expect(embedding.querySelector('select')?.textContent).toContain('Vectors');
expect(embedding.querySelector('input')?.disabled).toBe(true);
expect(container.textContent).toContain('Runs agents.');
expect(container.innerHTML).not.toContain('apiKey');
const choice = agent.querySelector('select')!;
await act(async () => { choice.value = 'local::chat'; choice.dispatchEvent(new Event('change', { bubbles: true })); });
expect(choice.value).toBe('local::chat');
expect(agent.querySelectorAll('ol li')).toHaveLength(1);
await act(async () => { Array.from(agent.querySelectorAll('button')).find(b => b.textContent === 'Test')!.click(); });
expect(agent.textContent).toContain('Local fake unavailable');
} finally { act(() => root.unmount()); container.remove(); }
});
