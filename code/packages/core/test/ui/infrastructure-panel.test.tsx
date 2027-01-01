// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
InfrastructurePanel,
infraSettingsApi,
type InfraSettingsApi,
type InfraSettingsSnapshot,
} from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];
afterEach(() => {
for (const { root, container } of mounted.splice(0)) {
act(() => root.unmount());
container.remove();
}
vi.unstubAllGlobals();
});

const snapshot: InfraSettingsSnapshot = {
locked: false,
status: {
database: { ok: true },
redis: { ok: false, error: 'connection refused' },
storage: { ok: true },
},
config: {
database: {
url: '********',
password: '********',
poolSize: 5,
},
redis: { url: 'redis://cache:6379' },
s3: {
bucket: 'files',
region: 'eu-west-1',
accessKeyId: 'AKIAEXAMPLE',
secretAccessKey: '********',
},
},
};

function makeApi(overrides: Partial<InfraSettingsApi> = {}) {
return {
get: vi.fn(async () => snapshot),
update: vi.fn(async (patch: Record<string, unknown>) => ({
...snapshot,
config: patch,
locked: false,
restartRequired: true,
})),
test: vi.fn(async () => ({ ok: true, latencyMs: 3 })),
...overrides,
} satisfies InfraSettingsApi;
}

async function mount(api: InfraSettingsApi = makeApi()) {
const container = document.createElement('div');
document.body.appendChild(container);
const root = createRoot(container);
mounted.push({ root, container });
await act(async () => root.render(<InfrastructurePanel api={api} />));
return { container, api };
}

function button(root: ParentNode, text: string) {
const result = [...root.querySelectorAll('button')].find((el) => el.textContent?.trim() === text);
if (!result) throw new Error(`Missing button: ${text}`);
return result;
}

async function click(root: ParentNode, text: string) {
await act(async () => button(root, text).click());
}

function input(root: ParentNode, name: string) {
const el = root.querySelector<HTMLInputElement>(`input[name="${name}"]`);
if (!el) throw new Error(`Missing input: ${name}`);
return el;
}

async function type(root: ParentNode, name: string, value: string) {
const el = input(root, name);
await act(async () => {
Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
el.dispatchEvent(new Event('input', { bubbles: true }));
});
}

describe('infraSettingsApi', () => {
it('uses the route methods, paths and bodies, including a custom base', async () => {
const fetchMock = vi.fn(async () => Response.json(snapshot));
vi.stubGlobal('fetch', fetchMock);
const api = infraSettingsApi('/custom/infra/');
expect(await api.get()).toEqual(snapshot);
await api.update({ redis: { url: 'redis://new:6379' } });
await api.test('redis', { url: 'redis://new:6379' });
await infraSettingsApi().test('postgres');
expect(fetchMock.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
'/custom/infra', '/custom/infra', '/custom/infra/test', '/api/infra-settings/test',
]);
const options = fetchMock.mock.calls.map((call) => (call as unknown[])[1] as RequestInit);
expect(options.map((option) => option.method)).toEqual(['GET', 'PATCH', 'POST', 'POST']);
expect(options.every((option) => option.credentials === 'same-origin')).toBe(true);
expect(JSON.parse(options[1]!.body as string)).toEqual({ redis: { url: 'redis://new:6379' } });
expect(JSON.parse(options[2]!.body as string)).toEqual({ target: 'redis', config: { url: 'redis://new:6379' } });
expect(JSON.parse(options[3]!.body as string)).toEqual({ target: 'postgres' });
});

it('preserves the lock error code even when its message does not name the environment setting', async () => {
vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'infra_config_locked', message: 'Read only' }, { status: 403 })));
await expect(infraSettingsApi().update({})).rejects.toMatchObject({ code: 'infra_config_locked', message: 'Read only' });
});
});

describe('InfrastructurePanel', () => {
it('loads the config and shows database, Redis and object storage status', async () => {
const { container, api } = await mount();

expect(api.get).toHaveBeenCalledTimes(1);
expect(container.querySelector('[data-infra-status="database"]')?.textContent).toContain('Healthy');
expect(container.querySelector('[data-infra-status="redis"]')?.textContent).toContain('Unavailable');
expect(container.querySelector('[data-infra-status="redis"]')?.textContent).toContain('connection refused');
expect(container.querySelector('[data-infra-status="storage"]')?.textContent).toContain('Healthy');
expect(input(container, 'database.poolSize').value).toBe('5');
expect(input(container, 'redis.url').value).toBe('redis://cache:6379');
expect(input(container, 's3.bucket').value).toBe('files');
});

it('keeps `********` for unchanged secrets when saving edits', async () => {
const { container, api } = await mount();

await type(container, 'database.poolSize', '10');
await click(container, 'Save infrastructure');

expect(api.update).toHaveBeenCalledTimes(1);
const patch = vi.mocked(api.update).mock.calls[0]![0] as Record<string, Record<string, unknown>>;
expect(patch.database!.poolSize).toBe(10);
expect(patch.database!.password).toBe('********');
expect(patch.database!.url).toBe('********');
expect(patch.s3!.secretAccessKey).toBe('********');
expect(container.textContent).toContain('Restart the service to apply the new settings.');
});

it('disables saving while the configuration is locked but still allows tests', async () => {
const api = makeApi({ get: vi.fn(async () => ({ ...snapshot, locked: true })) });
const { container } = await mount(api);

const save = button(container, 'Save infrastructure') as HTMLButtonElement;
expect(save.disabled).toBe(true);
expect(input(container, 'database.poolSize').disabled).toBe(true);
expect(container.textContent).toContain('INFRA_CONFIG_LOCKED');

const testButton = container.querySelector<HTMLButtonElement>('button[data-test-target="postgres"]')!;
expect(testButton.disabled).toBe(false);
await act(async () => testButton.click());
expect(api.test).toHaveBeenCalledTimes(1);
});

it('locks saving after the API refuses with INFRA_CONFIG_LOCKED', async () => {
const api = makeApi({
update: vi.fn(async () => {
throw new Error('Infrastructure configuration is locked by INFRA_CONFIG_LOCKED');
}),
});
const { container } = await mount(api);

await click(container, 'Save infrastructure');

expect(container.textContent).toContain('INFRA_CONFIG_LOCKED');
expect((button(container, 'Save infrastructure') as HTMLButtonElement).disabled).toBe(true);
});

it('tests each target with the current field values', async () => {
const api = makeApi({
test: vi.fn(async (target: string) =>
target === 'redis' ? { ok: false, error: 'unreachable' } : { ok: true, latencyMs: 4 },
),
});
const { container } = await mount(api);

await type(container, 'database.url', 'postgres://db.example.test/app');
await act(async () => container.querySelector<HTMLButtonElement>('button[data-test-target="postgres"]')!.click());
await act(async () => container.querySelector<HTMLButtonElement>('button[data-test-target="redis"]')!.click());
await act(async () => container.querySelector<HTMLButtonElement>('button[data-test-target="s3"]')!.click());

expect(api.test).toHaveBeenNthCalledWith(1, 'postgres', expect.objectContaining({
url: 'postgres://db.example.test/app',
password: '********',
}));
expect(api.test).toHaveBeenNthCalledWith(2, 'redis', expect.objectContaining({ url: 'redis://cache:6379' }));
expect(api.test).toHaveBeenNthCalledWith(3, 's3', expect.objectContaining({
bucket: 'files',
secretAccessKey: '********',
}));

expect(container.querySelector('[data-infra-test="postgres"]')?.textContent).toContain('Connected');
expect(container.querySelector('[data-infra-test="redis"]')?.textContent).toContain('unreachable');
});

it('shows no database card when the server hides it', async () => {
const { database: _database, ...config } = snapshot.config;
const api = makeApi({ get: vi.fn(async () => ({ ...snapshot, config, hidden: ['database'] })) });
const { container } = await mount(api);

expect(container.querySelector('[data-infra-status="database"]')).toBeNull();
expect(container.querySelector('[data-test-target="postgres"]')).toBeNull();
expect(input(container, 'redis.url').disabled).toBe(false);
});

it('shows a read-only database card with a test and leaves it out of a save', async () => {
const api = makeApi({
get: vi.fn(async () => ({ ...snapshot, config: { ...snapshot.config, dbBackend: 'postgres' }, readOnly: ['database'] })),
});
const { container } = await mount(api);

expect(input(container, 'database.poolSize').disabled).toBe(true);
expect(input(container, 'redis.url').disabled).toBe(false);
await act(async () => container.querySelector<HTMLButtonElement>('[data-test-target="postgres"]')!.click());
expect(api.test).toHaveBeenCalledWith('postgres', expect.anything());
await click(container, 'Save infrastructure');
expect(Object.keys(vi.mocked(api.update).mock.calls[0]![0])).toEqual(['redis', 's3']);
});
});

describe('InfrastructurePanel warnings', () => {
  it('shows the warnings of the server', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const warning = 'The database is SQLite on local disk.';
    await act(async () => {
      root.render(<InfrastructurePanel api={makeApi({ get: vi.fn(async () => ({ ...snapshot, warnings: [warning] })) })} />);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(warning);
  });
});
