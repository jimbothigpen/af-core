// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { mockGetCurrentPublicUser, mockGetCurrentSessionAuthMethod } = vi.hoisted(() => ({
  mockGetCurrentPublicUser: vi.fn(async (): Promise<{
    id: string;
    username: string;
    displayName: string;
    email: string;
    role: 'admin' | 'user';
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
  } | null> => null),
  mockGetCurrentSessionAuthMethod: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: () => undefined,
    getAll: () => [],
  })),
}));

vi.mock('next/font/google', () => ({
  Montserrat: () => ({ variable: '--font-montserrat' }),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/navigation.js', () => ({
  usePathname: () => '/',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/lib/auth', () => ({
  getCurrentPublicUser: mockGetCurrentPublicUser,
  getCurrentSessionAuthMethod: mockGetCurrentSessionAuthMethod,
  isLocalLoginEnabled: vi.fn(() => true),
  isTemplateOidcEnabled: vi.fn(() => false),
}));

vi.mock('@/lib/models', () => ({
  hasAgentModel: vi.fn(async () => true),
}));

vi.mock('@/lib/server', () => ({
  config: {
    service: 'af-template',
    version: '0.4.9',
    publicUrl: 'http://localhost:3000',
    dbBackend: 'sqlite',
    isProduction: false,
  },
}));

import RootLayout from '../src/app/layout';
import HomePage from '../src/app/page';
import SettingsRoutePage from '../src/app/settings/page';
import AssistantRoutePage from '../src/app/assistant/page';
import UsersReferencePage from '../src/app/users/page';
import LoginPage from '../src/app/login/page';

const APP_DIR = resolve(import.meta.dirname, '../src/app');

function collectPageFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectPageFiles(fullPath));
    } else if (entry.isFile() && entry.name === 'page.tsx') {
      results.push(fullPath);
    }
  }
  return results.sort();
}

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

describe('template pages AuthGate and signed-out menu visibility', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockGetCurrentPublicUser.mockReset();
    mockGetCurrentPublicUser.mockResolvedValue(null);
    mockGetCurrentSessionAuthMethod.mockReset();
    mockGetCurrentSessionAuthMethod.mockResolvedValue(null);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/auth/session') || url.includes('/api/auth/local-users')) {
        return new Response(JSON.stringify({ authenticated: false }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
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

  it('requires every page.tsx under src/app except login (and dev-only states) to contain <AuthGate>', () => {
    const pages = collectPageFiles(APP_DIR).filter((filePath) => {
      const rel = relative(APP_DIR, filePath).replaceAll('\\', '/');
      if (rel === 'login/page.tsx') return false;
      // `states` is a development-only reference page (404 unless AF_TEMPLATE_STATES_PAGE is set), so it is left out.
      if (rel === 'states/page.tsx') return false;
      return true;
    });

    expect(pages.length).toBeGreaterThan(0);

    for (const filePath of pages) {
      const rel = relative(APP_DIR, filePath).replaceAll('\\', '/');
      const source = readFileSync(filePath, 'utf8');
      expect(source, `${rel} must gate its content with <AuthGate>`).toContain('<AuthGate>');
    }
  });

  it('renders no menu link on any page when signed out, and renders menu links when signed in', async () => {
    const signedOutPages = [
      await HomePage(),
      await SettingsRoutePage(),
      createElement(AssistantRoutePage),
      createElement(UsersReferencePage),
      await LoginPage({}),
    ];

    for (const pageElement of signedOutPages) {
      const layoutElement = await RootLayout({ children: pageElement });
      const container = mount(layoutElement);
      await flushMicrotasks();

      expect(container.querySelector('nav')).toBeNull();
      expect(container.querySelectorAll('a[href="/"], a[href="/settings"], a[href="/assistant"]')).toHaveLength(0);

      const entry = mounted.pop();
      if (entry) {
        act(() => {
          entry.root.unmount();
        });
        entry.container.remove();
      }
    }

    mockGetCurrentPublicUser.mockResolvedValue({
      id: 'user-1',
      username: 'alice',
      displayName: 'Alice Admin',
      email: 'alice@example.test',
      role: 'admin',
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const signedInLayout = await RootLayout({
      children: createElement('main', null, 'signed in'),
    });
    const signedInContainer = mount(signedInLayout);
    await flushMicrotasks();

    expect(signedInContainer.querySelector('a[href="/"]')).not.toBeNull();
    expect(signedInContainer.querySelector('a[href="/settings"]')).not.toBeNull();
  });
});
