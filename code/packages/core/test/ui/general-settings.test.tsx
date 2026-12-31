// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { defineSettings } from '../../src/config/schema.js';
import { GeneralSettingsPanel, settingsApi, standardSettingsSections } from '../../src/ui/index.js';
import { omittedParts } from './omitted-parts.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const schema = defineSettings({
  title: { type: 'string', default: 'Wiki' },
  region: { type: 'string', env: 'WIKI_REGION' },
  port: { type: 'int', restart: true },
  token: { type: 'string', secret: true },
  extra: { type: 'json' },
});

function answer(values: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    fields: schema.keys.map((key) => ({
      key,
      type: schema.get(key)!.type,
      locked: key === 'region',
      restart: key === 'port',
      ...(key === 'region' ? { env: 'WIKI_REGION' } : {}),
    })),
    values: { title: 'Wiki', region: 'us', port: 80, token: '********', extra: { a: 1 }, ...values },
    sources: { title: 'default', region: 'environment', port: 'saved', token: 'saved', extra: 'saved' },
    ...extra,
  };
}

async function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(node));
  await act(async () => {});
  return host;
}
function type(host: HTMLElement, name: string, value: string) {
  const element = host.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  act(() => {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit(host: HTMLElement) {
  await act(async () => host.querySelector('form')!.requestSubmit());
  await act(async () => {});
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

it('shows values with their origin and saves only what was changed', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(json(answer()))
    .mockResolvedValueOnce(json(answer({ title: 'Docs', port: 81 }, { restartRequired: ['port'] })));
  vi.stubGlobal('fetch', fetch);
  const host = await mount(<GeneralSettingsPanel schema={schema} />);
  expect(host.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe('Wiki');
  expect(host.querySelector<HTMLInputElement>('[name="region"]')!.disabled).toBe(true);
  expect(host.textContent).toContain('Set by the environment variable WIKI_REGION');
  expect(host.textContent).toContain('Takes effect after a restart');
  expect(host.innerHTML).not.toContain('top-secret');

  type(host, 'title', 'Docs');
  type(host, 'port', '81');
  await submit(host);
  expect(fetch.mock.calls[1]![0]).toBe('/api/settings');
  expect(fetch.mock.calls[1]![1].method).toBe('PATCH');
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ title: 'Docs', port: 81 });
  expect(host.querySelector('[role="status"]')!.textContent).toContain('Restart the service to apply: port');
});

it('sends an entered secret, refuses broken JSON and shows a refusal', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(json(answer()))
    .mockResolvedValueOnce(json({ error: 'config_locked', message: 'Locked now' }, 409));
  vi.stubGlobal('fetch', fetch);
  const host = await mount(<GeneralSettingsPanel schema={schema} />);
  type(host, 'extra', '{broken');
  await submit(host);
  expect(host.textContent).toContain('extra is not valid JSON');
  expect(fetch).toHaveBeenCalledTimes(1);
  type(host, 'extra', '{"a":1}');
  type(host, 'token', 'new-secret');
  await submit(host);
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ token: 'new-secret' });
  expect(host.textContent).toContain('Locked now');
});

it('shows why the values could not be loaded', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: 'forbidden', message: 'Admin right required' }, 403)));
  const host = await mount(<GeneralSettingsPanel schema={schema} api={settingsApi('/x/settings/')} />);
  expect(host.textContent).toContain('Admin right required');
  expect(host.querySelector('form')).toBeNull();
});

it('shows human-readable labels (from schema or key) with the key small below the field', async () => {
  const labeledSchema = defineSettings({
    title: { type: 'string', label: 'Site title', default: 'Wiki' },
    'agent.decisions.retentionDays': { type: 'int', default: 90, description: 'Days to keep decisions.' },
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({
    fields: [
      { key: 'title', type: 'string', label: 'Site title', locked: false, restart: false },
      { key: 'agent.decisions.retentionDays', type: 'int', locked: false, restart: false, description: 'Days to keep decisions.' },
    ],
    values: { title: 'Wiki', 'agent.decisions.retentionDays': 90 },
    sources: { title: 'default', 'agent.decisions.retentionDays': 'default' },
  })));
  const host = await mount(<GeneralSettingsPanel schema={labeledSchema} />);
  const labels = Array.from(host.querySelectorAll('label')).map((el) => el.textContent?.trim());
  expect(labels).toEqual(['Site title', 'Decisions retention days']);
  expect(host.querySelector('[data-field="agent.decisions.retentionDays"] code')?.textContent).toBe('agent.decisions.retentionDays');
  expect(host.querySelector('[data-field="title"] code')?.textContent).toBe('title');
});

it('adds a General section for admins only, and none without own settings', () => {
  const admin = { isAdmin: true } as never;
  const ids = (input: Partial<Parameters<typeof standardSettingsSections>[0]> & Pick<Parameters<typeof standardSettingsSections>[0], 'authentication'>) => standardSettingsSections({ ...omittedParts, agents: true, ...input }).map((s) => s.id);
  expect(ids({ authentication: admin, general: { schema } })).toEqual(['general', 'auth', 'agents']);
  expect(ids({ authentication: admin })).toEqual(['auth', 'agents']);
  expect(ids({ authentication: admin, general: { schema: defineSettings({}) } })).toEqual(['auth', 'agents']);
  expect(ids({ authentication: { isAdmin: false } as never, general: { schema } })).toEqual(['auth']);
  expect(standardSettingsSections({ ...omittedParts, agents: true, authentication: admin, general: { unavailable: 'Off' } })[0]).toMatchObject({
    id: 'general', title: 'General', canEdit: false, lockedReason: 'Off',
  });
});
