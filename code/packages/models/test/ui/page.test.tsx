// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  AddModelDialog,
  AddProviderDialog,
  DeleteProviderDialog,
  ModelSelect,
  ModelSettingsPage,
  TestConnectionButton,
  UpdateProviderDialog,
  createModelSettingsClient,
} from '../../src/ui/index.js';
import type { ModelSettingsOptions } from '../../src/http/index.js';
import { KEY, field, openaiRecord, params, req, setup } from '../http/fakes.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

async function mount(node: ReactNode): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  mounted.push({ root, container });
  await settle();
  return container;
}

// The page talks to the real handlers, so both halves of the contract are tested together.
function backend(overrides: Partial<ModelSettingsOptions> = {}, seed = [openaiRecord()]) {
  const ctx = setup(seed, overrides);
  const bodies: string[] = [];
  const fetchImpl = vi.fn(async (url: any, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const path = String(url);
    if (init.body) bodies.push(String(init.body));
    const request = req(method, path, init.body ? JSON.parse(String(init.body)) : undefined);
    const [, , , id, sub] = path.split('/');
    const h = ctx.handlers;
    if (!id) return (h.providers as any)[method](request);
    const table = sub === 'models' ? h.providerModels : sub === 'test' ? h.providerTest : h.provider;
    return (table as any)[method](request, params(id));
  });
  return { ...ctx, bodies, client: createModelSettingsClient({ fetch: fetchImpl as any }) };
}

const byText = (root: ParentNode, text: string) => {
  const found = [...root.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === text,
  );
  if (!found) throw new Error(`no button "${text}" in: ${root.textContent}`);
  return found;
};

const input = (root: ParentNode, label: string): HTMLInputElement => {
  const found = [...root.querySelectorAll('label')].find((l) => l.textContent?.replace('*', '').trim() === label);
  if (!found) throw new Error(`no field "${label}" in: ${root.textContent}`);
  return document.getElementById(found.htmlFor) as HTMLInputElement;
};

const click = async (el: HTMLElement) => {
  await act(async () => el.click());
  await settle();
};

async function type(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

const dialog = (root: ParentNode) => root.querySelector('[role="dialog"]') as HTMLElement;

describe('ModelSettingsPage', () => {
  it('shows a card per provider with models, key ending and runtime, and never the key', async () => {
    const { client } = backend({ runtime: () => ({ sessions: 1, maxSessions: 4 }) });
    const page = await mount(<ModelSettingsPage client={client} />);
    expect(page.textContent).toContain('Gateway');
    expect(page.textContent).toContain('Model 1');
    expect(page.textContent).toContain('WXYZ');
    expect(page.textContent).toContain('1 / 4');
    expect(page.innerHTML).not.toContain(KEY);
  });

  it('keeps the stored key on save, and shows "enter the key again" after an address change', async () => {
    const { client, store, bodies } = backend();
    const page = await mount(<ModelSettingsPage client={client} />);
    await click(byText(page, 'Edit Gateway'));
    expect(input(dialog(page), 'API Key').value).toBe('********');
    await type(input(dialog(page), 'Name'), 'Renamed');
    await click(byText(dialog(page), 'Save'));
    expect(dialog(page)).toBeNull();
    expect(store.get('p1')).toMatchObject({ name: 'Renamed', config: { apiKey: KEY } });
    expect(bodies.join()).not.toContain(KEY);

    await click(byText(page, 'Edit Renamed'));
    await type(input(dialog(page), 'Base URL'), 'https://other.example.test/v1');
    await click(byText(dialog(page), 'Save'));
    expect(dialog(page).textContent).toContain('enter the key again');
    expect(store.get('p1')!.config.baseURL).toBe('https://llm.example.test/v1');
  });

  it('adds a provider with extra dot-path fields, leaving empty ones out', async () => {
    const { client, registry } = backend({ extra: () => [field('roles.pm.model'), field('roles.worker.model')] }, []);
    const page = await mount(<ModelSettingsPage client={client} />);
    await click(byText(page, 'Add provider'));
    await type(input(dialog(page), 'Type') as any, 'openai');
    await type(input(dialog(page), 'Name'), 'Local');
    await type(input(dialog(page), 'Base URL'), 'http://localhost:8080/v1');
    await type(input(dialog(page), 'roles.pm.model'), 'qwen');
    await click(byText(dialog(page), 'Add'));
    expect(registry.addProvider).toHaveBeenCalledWith('openai', 'Local', {
      baseURL: 'http://localhost:8080/v1',
      roles: { pm: { model: 'qwen' } },
    });
    expect(page.textContent).toContain('Local');
  });

  it('shows a whole-map error from validateExtra', async () => {
    const { client } = backend({ validateExtra: () => [{ field: 'roles', message: 'a pm role is required' }] });
    const page = await mount(<ModelSettingsPage client={client} />);
    await click(byText(page, 'Edit Gateway'));
    await click(byText(dialog(page), 'Save'));
    expect(dialog(page).textContent).toContain('a pm role is required');
  });

  it('adds and removes a model, and deletes the provider after confirmation', async () => {
    const { client, store } = backend();
    const page = await mount(<ModelSettingsPage client={client} />);
    await click(byText(page, 'Add model to Gateway'));
    await type(input(dialog(page), 'Model key'), 'm2');
    await click(byText(dialog(page), 'Add'));
    expect(store.get('p1')!.chatModels.map((m) => m.key)).toEqual(['m1', 'm2']);
    await click(byText(page, 'Remove Model 1'));
    expect(store.get('p1')!.chatModels.map((m) => m.key)).toEqual(['m2']);
    await click(byText(page, 'Delete Gateway'));
    expect(store.size).toBe(1);
    await click(byText(dialog(page), 'Delete'));
    expect(store.size).toBe(0);
  });

  it('shows the model count and a sample after Test connection', async () => {
    const { client } = backend({ test: async () => ({ ok: true, modelsCount: 7, sample: 'Hello there' }) });
    const page = await mount(<ModelSettingsPage client={client} />);
    await click(byText(page, 'Test connection'));
    expect(page.textContent).toContain('7 models');
    expect(page.textContent).toContain('Hello there');
  });

  it('offers no write controls to a user who cannot write', async () => {
    const { client } = backend({ auth: () => ({ ok: true, isAdmin: false, userId: 'u', tenantId: 't' }) });
    const page = await mount(<ModelSettingsPage client={client} />);
    expect(page.textContent).toContain('Gateway');
    expect(page.querySelectorAll('button')).toHaveLength(0);
  });

  it('shows a load failure', async () => {
    const client = createModelSettingsClient({
      fetch: (async () => new Response('{"error":"Unauthorized"}', { status: 401 })) as any,
    });
    const page = await mount(<ModelSettingsPage client={client} />);
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('Unauthorized');
  });
});

describe('client and standalone parts', () => {
  it('sends the service headers with every request', async () => {
    const fetch = vi.fn(async () => new Response('{"providers":[],"providerTypes":[],"canWrite":true}'));
    await createModelSettingsClient({ basePath: '/x/providers', fetch: fetch as any, headers: () => ({ 'x-csrf': 't' }) }).load();
    expect(fetch).toHaveBeenCalledWith('/x/providers', expect.objectContaining({ headers: { 'x-csrf': 't' } }));
  });

  it('ModelSelect groups models by provider and reports both ids', async () => {
    const onChange = vi.fn();
    const root = await mount(
      <ModelSelect
        label="Chat model"
        type="chat"
        providers={[{ id: 'p1', name: 'A', chatModels: [{ key: 'm:1', name: 'M' }], embeddingModels: [] }]}
        value={null}
        onChange={onChange}
      />,
    );
    const select = root.querySelector('select')!;
    expect(select.querySelector('optgroup')!.label).toBe('A');
    await type(select, select.querySelectorAll('option')[1]!.value);
    expect(onChange).toHaveBeenCalledWith({ providerId: 'p1', key: 'm:1' });
  });

  it('exports each dialog and renders nothing when closed', async () => {
    const noop = async () => {};
    const root = await mount(
      <>
        <AddProviderDialog open={false} providerTypes={[]} onSubmit={noop} onClose={noop} />
        <UpdateProviderDialog open={false} provider={null} onSubmit={noop} onClose={noop} />
        <DeleteProviderDialog open={false} provider={null} onConfirm={noop} onClose={noop} />
        <AddModelDialog open={false} onSubmit={noop} onClose={noop} />
        <TestConnectionButton onTest={async () => ({ ok: false, error: 'no route' })} />
      </>,
    );
    expect(dialog(root)).toBeNull();
    await click(byText(root, 'Test connection'));
    expect(root.textContent).toContain('no route');
  });
});
