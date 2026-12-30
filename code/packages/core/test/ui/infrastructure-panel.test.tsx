// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
InfrastructurePanel,
type InfraSettingsApi,
type InfraSettingsSnapshot,
} from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];
afterEach(() => {
for (const { root, container } of mounted.splice(0)) {
act(() => root.unmount());
container.remove();
}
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
url: 'postgres://app:pw-in-url@db.example.test:5432/app',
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
const patch = api.update.mock.calls[0][0] as Record<string, Record<string, unknown>>;
expect(patch.database.poolSize).toBe(10);
expect(patch.database.password).toBe('********');
expect(patch.s3.secretAccessKey).toBe('********');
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
});
