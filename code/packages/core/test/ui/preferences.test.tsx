// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  PreferencesPanel,
  ThemeProvider,
  ThemeToggleButton,
  standardSettingsSections,
} from '../../src/ui/index.js';
import { omittedParts } from './omitted-parts.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

/** The server: one stored object, spoken to like the preferences route. */
let stored: Record<string, unknown>;
let writes: unknown[];
let session: unknown;

beforeEach(() => {
  stored = {};
  writes = [];
  session = { authenticated: true, user: { id: 'u1', label: 'u1', role: 'user', authMethod: 'session', tenantId: 'default' } };
  window.localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/session') return Response.json(session);
    if (url !== '/api/user/preferences') return new Response('{}', { status: 404 });
    if (init?.method === 'PATCH') {
      const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push(patch);
      stored = { ...stored, ...patch };
    }
    return Response.json({ preferences: stored });
  }));
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
});

async function mount(node: ReactNode): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => root.render(node));
  return container;
}

const switcher = (
  <ThemeProvider preferencesPath="/api/user/preferences">
    <ThemeToggleButton />
  </ThemeProvider>
);
const mode = (container: HTMLElement) => container.querySelector('button')!.getAttribute('data-mode');
const press = async (button: Element) => act(async () => { (button as HTMLButtonElement).click(); });

const choose = async (select: HTMLSelectElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
});

describe('theme switch', () => {
  it('saves to the preferences, and a second browser shows the same theme', async () => {
    const first = await mount(switcher);
    await press(first.querySelector('button')!);
    expect(writes).toEqual([{ theme: 'dark' }]);

    window.localStorage.clear(); // another browser
    const second = await mount(switcher);
    expect(mode(second)).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(window.localStorage.getItem('af-theme')).toBe('dark');
    expect(writes).toHaveLength(1);
  });

  it('lets the stored theme win over the value of the browser', async () => {
    window.localStorage.setItem('af-theme', 'dark');
    stored = { theme: 'light' };
    expect(mode(await mount(switcher))).toBe('light');
  });

  it('keeps the browser value without a session, and asks nothing without a path', async () => {
    window.localStorage.setItem('af-theme', 'dark');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    expect(mode(await mount(switcher))).toBe('dark');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    expect(mode(await mount(switcher))).toBe('dark');
    vi.mocked(fetch).mockClear();
    await mount(<ThemeProvider><ThemeToggleButton /></ThemeProvider>);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('PreferencesPanel', () => {
  it('shows the stored values and saves only what was changed', async () => {
    stored = { language: 'de', instructions: 'Be brief.', voice: { name: 'alloy', readAloud: false } };
    const box = await mount(
      <ThemeProvider preferencesPath="/api/user/preferences"><PreferencesPanel /></ThemeProvider>,
    );
    const area = box.querySelector('textarea')!;
    expect(area.value).toBe('Be brief.');
    const theme = box.querySelector<HTMLSelectElement>('select[name="theme"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(theme, 'dark');
      theme.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await press(box.querySelector('[role="switch"]')!);
    await press(box.querySelector('button[type="submit"]')!);
    expect(writes).toEqual([{ theme: 'dark', voice: { readAloud: true } }]);
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('shows, saves and clears the measurement units under Personalization', async () => {
    stored = { measurementUnits: 'imperial', instructions: 'Be brief.' };
    const box = await mount(<PreferencesPanel />);
    const group = [...box.querySelectorAll('fieldset')].find(
      (set) => set.querySelector('legend')?.textContent === 'Personalization',
    )!;
    expect(group).toBeDefined();
    expect(group.textContent).toContain('Measurement units');
    expect(group.textContent).toContain('Instructions for the agents');
    expect(group.querySelector('textarea')!.value).toBe('Be brief.');
    const units = group.querySelector<HTMLSelectElement>('select[name="measurementUnits"]')!;
    expect(units.value).toBe('imperial');
    expect([...units.options].map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Default'], ['metric', 'Metric'], ['imperial', 'Imperial'],
    ]);
    const save = box.querySelector('button[type="submit"]')!;
    await choose(units, 'metric');
    await press(save);
    expect(units.value).toBe('metric');
    await choose(units, '');
    await press(save);
    expect(units.value).toBe('');
    expect(writes).toEqual([{ measurementUnits: 'metric' }, { measurementUnits: null }]);
  });

  it('is the section "Preferences" of the settings page', () => {
    const sections = standardSettingsSections({
      ...omittedParts,
      agents: true,
      authentication: { unavailable: 'none' },
      preferences: true,
    });
    expect(sections.find((s) => s.id === 'preferences')?.title).toBe('Preferences');
  });

  it('asks the preferences nothing before sign-in, neither to load nor to save', async () => {
    session = { authenticated: false, user: null };
    const page = await mount(switcher);
    await press(page.querySelector('button')!);
    expect(mode(page)).toBe('dark');
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => url);
    expect(asked).toContain('/api/auth/session');
    expect(asked).not.toContain('/api/user/preferences');
  });

  it('saves after a sign-in that did not reload the page', async () => {
    session = { authenticated: false, user: null };
    const page = await mount(switcher);
    session = { authenticated: true, user: { id: 'u1', label: 'u1', role: 'user', authMethod: 'session', tenantId: 'default' } };
    await press(page.querySelector('button')!);
    expect(writes).toEqual([{ theme: 'dark' }]);
  });
});
