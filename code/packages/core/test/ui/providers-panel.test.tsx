// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { defineSettings } from '../../src/config/index.js';
import { ProvidersPanel, type ProvidersPanelApi, type ProviderListItem } from '../../src/ui/index.js';

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});
const types = [{ key: 'custom', name: 'Custom', fields: defineSettings({
  endpoint: { type: 'string' }, token: { type: 'string', secret: true },
}) }];
const provider: ProviderListItem = {
  id: 'p1', type: 'custom', name: 'First', config: { endpoint: 'https://example.com', token: '********' },
  chatModels: [{ key: 'm1', name: 'Model one' }], embeddingModels: [],
};
function apiFor(rows: ProviderListItem[] = [provider]): ProvidersPanelApi {
  return {
    list: vi.fn().mockResolvedValue(rows), create: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined),
    addModel: vi.fn().mockResolvedValue(undefined), removeModel: vi.fn().mockResolvedValue(undefined),
  };
}
async function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(node));
  return host;
}
async function click(label: string, scope: ParentNode = document) {
  const button = Array.from(scope.querySelectorAll('button')).find((b) => b.textContent === label)!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
}
function input(name: string, value: string) {
  const el = document.querySelector<HTMLInputElement | HTMLSelectElement>(`dialog [name="${name}"]`)!;
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

it('adds a provider with typed config and closes the shared dialog', async () => {
  const api = apiFor([]);
  await mount(<ProvidersPanel api={api} types={types} />);
  await click('Add provider');
  input('provider-name', 'Second'); input('endpoint', 'https://new.example'); input('token', 'new-secret');
  await click('Save provider');
  expect(api.create).toHaveBeenCalledWith({ type: 'custom', name: 'Second', config: { endpoint: 'https://new.example', token: 'new-secret' } });
  expect(document.querySelector('dialog')).toBeNull();
});
it('changes a provider without revealing or sending the saved secret', async () => {
  const api = apiFor();
  await mount(<ProvidersPanel api={api} types={types} />);
  await click('Edit');
  expect(document.querySelector('[data-secret-status]')?.textContent).toBe('set');
  expect(document.querySelector<HTMLInputElement>('[name="token"]')!.value).toBe('');
  expect(document.body.innerHTML).not.toContain('********');
  input('provider-name', 'Renamed');
  await click('Save provider');
  expect(api.update).toHaveBeenCalledWith('p1', { name: 'Renamed', config: { endpoint: 'https://example.com' } });
});
it('confirms provider removal before calling the api', async () => {
  const api = apiFor();
  await mount(<ProvidersPanel api={api} types={types} />);
  await click('Remove provider');
  expect(api.remove).not.toHaveBeenCalled();
  await click('Remove', document.querySelector('dialog')!);
  expect(api.remove).toHaveBeenCalledWith('p1');
});
it('adds an embedding model and confirms model removal with key and type', async () => {
  const api = apiFor();
  await mount(<ProvidersPanel api={api} types={types} />);
  await click('Add model');
  input('model-key', 'embed1'); input('model-name', 'Embedding'); input('model-type', 'embedding');
  await click('Save model');
  expect(api.addModel).toHaveBeenCalledWith('p1', { key: 'embed1', name: 'Embedding', type: 'embedding' });
  await click('Remove model');
  expect(api.removeModel).not.toHaveBeenCalled();
  await click('Remove', document.querySelector('dialog')!);
  expect(api.removeModel).toHaveBeenCalledWith('p1', { key: 'm1', type: 'chat' });
});
it('keeps name and secret input inside the dialog after a failed save, then retries', async () => {
  const api = apiFor([]);
  vi.mocked(api.create).mockRejectedValueOnce(new Error('Save failed'));
  await mount(<ProvidersPanel api={api} types={types} />);
  await click('Add provider'); input('provider-name', 'Keep me'); input('token', 'keep-secret');
  await click('Save provider');
  expect(document.querySelector('dialog [role="alert"]')?.textContent).toContain('Save failed');
  expect(document.querySelector<HTMLInputElement>('[name="provider-name"]')!.value).toBe('Keep me');
  expect(document.querySelector<HTMLInputElement>('[name="token"]')!.value).toBe('keep-secret');
  await click('Save provider');
  expect(api.create).toHaveBeenLastCalledWith({ type: 'custom', name: 'Keep me', config: { token: 'keep-secret' } });
});
it('switches provider schema without submitting config from the previous type', async () => {
  const api = apiFor([]);
  const other = { key: 'other', name: 'Other', fields: defineSettings({ enabled: { type: 'boolean', default: true } }) };
  await mount(<ProvidersPanel api={api} types={[...types, other]} />);
  await click('Add provider');
  input('provider-name', 'Second'); input('token', 'discard-me'); input('provider-type', 'other');
  expect(document.querySelector('[name="token"]')).toBeNull();
  await click('Save provider');
  expect(api.create).toHaveBeenCalledWith({ type: 'other', name: 'Second', config: { enabled: true } });
});
it('sends a replacement secret only after it is entered', async () => {
  const api = apiFor();
  await mount(<ProvidersPanel api={api} types={types} />);
  await click('Edit'); input('token', 'replacement');
  await click('Save provider');
  expect(api.update).toHaveBeenCalledWith('p1', { name: 'First', config: { endpoint: 'https://example.com', token: 'replacement' } });
});
it('retains model input after an add failure', async () => {
  const api = apiFor();
  vi.mocked(api.addModel).mockRejectedValueOnce(new Error('Model rejected'));
  await mount(<ProvidersPanel api={api} types={types} />);
  await click('Add model'); input('model-key', 'bad'); input('model-name', 'Retry');
  await click('Save model');
  expect(document.querySelector('dialog [role="alert"]')?.textContent).toBe('Model rejected');
  expect(document.querySelector<HTMLInputElement>('[name="model-key"]')!.value).toBe('bad');
});
it('does not reload on inline api object re-renders and works with a fetch-backed route handler', async () => {
  const rows: any[] = [];
  const listCalls = vi.fn();
  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/api/providers') {
      listCalls();
      return Response.json({ items: rows });
    }
    if (req.method === 'POST' && url.pathname === '/api/providers') {
      const body = (await req.json()) as { type: string; name: string; config: Record<string, unknown> };
      rows.push({
        id: 'p-route',
        type: body.type,
        name: body.name,
        config: { token: { set: Boolean(body.config.token) } },
        chatModels: [],
        embeddingModels: [],
      });
      return Response.json(rows[0], { status: 201 });
    }
    return new Response(null, { status: 404 });
  };
  const makeFetchApi = () => ({
    list: async () => (await (await handler(new Request('http://localhost/api/providers'))).json()).items,
    create: async (input: unknown) => {
      await handler(new Request('http://localhost/api/providers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }));
    },
    update: async () => {},
    remove: async () => {},
    addModel: async () => {},
    removeModel: async () => {},
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => { root.render(<ProvidersPanel api={makeFetchApi()} types={types} />); });
  await act(async () => { root.render(<ProvidersPanel api={makeFetchApi()} types={types} />); });
  expect(listCalls).toHaveBeenCalledTimes(1);
  await click('Add provider');
  input('provider-name', 'Route Provider');
  input('token', 'sec-1');
  await click('Save provider');
  expect(document.body.textContent).toContain('Route Provider');
});

it('shows load error with Retry without empty message, handles unknown provider type, and clears removal error on cancel', async () => {
  const api = apiFor([{ id: 'p-unk', type: 'missing-type', name: 'Mystery', config: {} }]);
  vi.mocked(api.list).mockRejectedValueOnce(new Error('Load failed'));
  await mount(<ProvidersPanel api={api} types={types} />);
  expect(document.body.textContent).toContain('Load failed');
  expect(document.body.textContent).not.toContain('No providers configured.');
  await click('Retry');
  expect(document.body.textContent).toContain('Mystery');

  await click('Edit');
  expect(document.body.textContent).toContain('Provider type missing-type is not available here.');
  await click('Close');
  expect(document.querySelector('dialog')).toBeNull();

  vi.mocked(api.remove).mockRejectedValueOnce(new Error('Cannot remove'));
  await click('Remove provider');
  await click('Remove', document.querySelector('dialog')!);
  expect(document.querySelector('dialog [role="alert"]')?.textContent).toContain('Cannot remove');
  await click('Cancel', document.querySelector('dialog')!);
  await click('Remove provider');
  expect(document.querySelector('dialog [role="alert"]')).toBeNull();
});

it('rejects non-array list reply in ProvidersPanel', async () => {
  const api = apiFor();
  vi.mocked(api.list).mockResolvedValueOnce({} as unknown as any[]);
  await mount(<ProvidersPanel api={api} types={types} />);
  expect(document.body.textContent).toContain('Unexpected reply from the providers list');
  expect(document.body.textContent).not.toContain('No providers configured.');
});

it('takes the types and the models of every kind from the server', async () => {
  const api = apiFor([{ ...provider, chatModels: [], models: { tts: [{ key: 'voice', name: 'Voice' }] } }]);
  api.types = vi.fn().mockResolvedValue(types);
  const host = await mount(<ProvidersPanel api={api} />);
  expect(host.textContent).toContain('Voice (tts)');
  await click('Add provider', host);
  expect(document.querySelector('dialog [name="endpoint"]')).toBeTruthy();
});

it('names the address field baseURL, as the provider adapters read it', async () => {
  const host = await mount(<ProvidersPanel api={apiFor([])} />);
  await click('Add provider', host);
  expect(document.querySelector('dialog [name="baseURL"]')).toBeTruthy();
});

it('spaces provider cards, header actions, and model rows like other core settings lists', async () => {
  const host = await mount(<ProvidersPanel api={apiFor()} types={types} />);
  const list = host.querySelector('ul');
  expect(list?.className).toContain('space-y-3');

  const card = host.querySelector<HTMLLIElement>('li[data-provider="p1"]');
  expect(card?.className).toContain('space-y-3');
  expect(card?.className).toContain('rounded-af');
  expect(card?.className).toContain('border');
  expect(card?.className).toContain('p-4');

  const header = card?.firstElementChild as HTMLElement | null;
  expect(header?.className).toContain('flex');
  expect(header?.className).toContain('justify-between');
  expect(header?.className).toContain('gap-3');

  const actions = header?.querySelector('div');
  expect(actions?.className).toContain('flex');
  expect(actions?.className).toContain('gap-2');

  const modelsList = card?.querySelector('ul');
  expect(modelsList?.className).toContain('space-y-2');

  const modelRow = modelsList?.querySelector('li');
  expect(modelRow?.className).toContain('flex');
  expect(modelRow?.className).toContain('justify-between');
  expect(modelRow?.className).toContain('gap-2');
  expect(modelRow?.className).toContain('px-3');
  expect(modelRow?.className).toContain('py-2');
});
