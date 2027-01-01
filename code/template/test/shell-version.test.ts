// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { mockGetCurrentPublicUser } = vi.hoisted(() => ({
  mockGetCurrentPublicUser: vi.fn(async (): Promise<{ id: string; displayName?: string; role?: string } | null> => null),
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: () => undefined,
    getAll: () => [],
  })),
}));

// Next resolves `@agent-fabric/core/next` to this build in a server component such as the layout.
vi.mock('@agent-fabric/core/next', () => import('@agent-fabric/core/next/server'));

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
}));

vi.mock('next/navigation.js', () => ({
  usePathname: () => '/',
}));

vi.mock('@/lib/auth', () => ({
  getCurrentPublicUser: mockGetCurrentPublicUser,
}));

vi.mock('@/lib/server', () => ({
  config: {
    service: 'af-template',
    version: '0.2.1',
    publicUrl: 'http://localhost:3000',
    dbBackend: 'sqlite',
    isProduction: false,
  },
}));

import packageJson from '../package.json';
import RootLayout, { metadata, viewport } from '../src/app/layout';
import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted.push({ root, container });
  return container;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('shell version visibility', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockGetCurrentPublicUser.mockReset();
    mockGetCurrentPublicUser.mockResolvedValue(null);

    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/health')) {
        return new Response(JSON.stringify({ status: 'ok', version: '0.2.1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    for (const { root, container } of mounted.splice(0)) {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
    globalThis.fetch = originalFetch;
  });

  it('uses core metadata and viewport defaults', () => {
    expect(metadata).toEqual(serviceMetadata('af-template', { description: 'Agent Fabric service' }));
    expect(viewport).toEqual(serviceViewport());
  });

  it('renders canonical navigation icons and content frame', async () => {
    mockGetCurrentPublicUser.mockResolvedValueOnce({ id: 'user-1', displayName: 'Alice User', role: 'user' });
    const container = mount(await RootLayout({ children: createElement('div', null, 'body') }));
    expect(container.querySelector('a[href="/"] svg[width="18"][height="18"]')).not.toBeNull();
    // Every signed-in person reaches the Assistant; the user here has role 'user'.
    expect(container.querySelector('a[href="/assistant"]')).not.toBeNull();
    expect(container.querySelector('[data-service-frame="true"][data-wide="false"]')).not.toBeNull();
  });

  it('does not call /api/health or render version when signed out', async () => {
    const element = await RootLayout({
      children: createElement('main', null, 'signed out body'),
    });
    const container = mount(element);
    await flushMicrotasks();

    const healthCalls = fetchMock.mock.calls.filter(([input]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      return url.includes('/api/health');
    });
    expect(healthCalls).toHaveLength(0);
    expect(container.textContent).not.toContain('0.2.1');
  });

  it('renders version and readable user without fetching health when signed in', async () => {
    mockGetCurrentPublicUser.mockResolvedValue({ id: 'user-1', displayName: 'Alice Admin', role: 'admin' });

    const element = await RootLayout({
      children: createElement('main', null, 'signed in body'),
    });
    const container = mount(element);
    await flushMicrotasks();

    const healthCalls = fetchMock.mock.calls.filter(([input]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      return url.includes('/api/health');
    });
    expect(healthCalls).toHaveLength(0);
    expect(container.textContent).toContain('Alice Admin');
    expect(container.textContent).toContain(`v${packageJson.version}`);
  });

  it('shows in the footer the version /api/health reports, which the service does not set', async () => {
    vi.stubEnv('SERVICE_VERSION', '7.7.7');
    mockGetCurrentPublicUser.mockResolvedValue({ id: 'user-1', displayName: 'Alice Admin', role: 'admin' });
    const { GET } = await import('../src/app/api/health/route');
    const health = (await (await GET()).json()) as { version: string };

    const container = mount(await RootLayout({ children: createElement('main', null, 'body') }));
    await flushMicrotasks();

    expect(health.version).toBe('7.7.7');
    expect(container.textContent).toContain('v7.7.7');
    expect(container.textContent).not.toContain('v0.2.1');
    vi.unstubAllEnvs();
  });
});
