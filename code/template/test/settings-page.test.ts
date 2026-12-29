// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
}));

vi.mock('next/navigation.js', () => ({
  usePathname: () => '/',
}));

vi.mock('@/lib/auth', () => ({
  getCurrentPublicUser: vi.fn(async () => null),
  getCurrentSessionAuthMethod: vi.fn(async () => null),
  toSuiteUser: vi.fn(() => null),
  isLocalLoginEnabled: vi.fn(() => true),
  isTemplateOidcEnabled: vi.fn(() => false),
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

import { SettingsPanel } from '../src/components/settings-panel';
import SettingsRoutePage from '../src/app/settings/page';
import AssistantRoutePage from '../src/app/assistant/page';
import RootLayout from '../src/app/layout';
import { getCurrentPublicUser } from '@/lib/auth';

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
  });
}

describe('core-602 template settings, assistant AuthGate, and single Settings nav entry', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.history.replaceState(null, '', '/settings');
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/auth/session')) {
        return new Response(JSON.stringify({ authenticated: false }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/auth/capabilities')) {
        return new Response(JSON.stringify({ local: true, oidc: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/keys')) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/audit')) {
        return new Response(JSON.stringify({ items: [], nextCursor: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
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
    window.history.replaceState(null, '', '/');
  });

  it('renders SettingsPage with sign-in, API keys, audit list, and agents sections with direct ?section= links', async () => {
    const adminUser = {
      id: 'user-1',
      username: 'alice',
      displayName: 'Alice Admin',
      email: 'alice@example.test',
      role: 'admin' as const,
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const container = mount(
      createElement(SettingsPanel, {
        service: 'af-template',
        version: '0.2.1',
        localEnabled: true,
        oidcEnabled: false,
        user: adminUser,
      }),
    );

    expect(container.querySelector('[data-component="settings-page"]')).not.toBeNull();

    const navButtons = Array.from(container.querySelectorAll('nav[aria-label="Settings sections"] button'));
    expect(navButtons.map((button) => button.textContent?.replace('Locked', '').trim())).toEqual([
      'General', 'Sign-in', 'Preferences', 'API keys', 'Providers', 'Models', 'Agents', 'MCP servers', 'Audit log',
    ]);
    act(() => navButtons[1]!.click());
    expect(container.textContent).toContain('Signed in as Alice Admin (admin)');
    const mcpButton = navButtons.find((entry) => entry.textContent?.startsWith('MCP servers'));
    act(() => mcpButton!.click());
    expect(container.querySelector('[data-locked="true"]')).toBeNull();
    act(() => navButtons[1]!.click());

    // Default section: sign-in / authentication
    expect(container.querySelector('[data-section="authentication"]')).not.toBeNull();

    // Direct link to API keys section
    window.history.replaceState(null, '', '/settings?section=api-keys');
    const apiKeysContainer = mount(
      createElement(SettingsPanel, {
        service: 'af-template',
        version: '0.2.1',
        localEnabled: true,
        oidcEnabled: false,
        user: adminUser,
      }),
    );
    await flushMicrotasks();
    expect(apiKeysContainer.textContent).toContain('API keys');
    expect(apiKeysContainer.querySelector('[data-section="authentication"]')).toBeNull();

    // Direct link to audit list section
    window.history.replaceState(null, '', '/settings?section=audit');
    const auditContainer = mount(
      createElement(SettingsPanel, {
        service: 'af-template',
        version: '0.2.1',
        localEnabled: true,
        oidcEnabled: false,
        user: adminUser,
      }),
    );
    await flushMicrotasks();
    expect(auditContainer.textContent).toContain('Audit');
    expect(auditContainer.querySelector('[data-section="authentication"]')).toBeNull();

    // Direct link to agents section
    window.history.replaceState(null, '', '/settings?section=agents');
    const agentsContainer = mount(
      createElement(SettingsPanel, {
        service: 'af-template',
        version: '0.2.1',
        localEnabled: true,
        oidcEnabled: false,
        user: adminUser,
      }),
    );
    expect(agentsContainer.querySelector('nav [aria-current="page"]')?.textContent).toBe('Agents');
  });

  it('shows in template Settings that no agent uses MCP servers yet', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/mcp-servers')) {
        return new Response(JSON.stringify({ items: [], nextCursor: null, usedBy: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/auth/session')) {
        return new Response(JSON.stringify({ authenticated: false }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    window.history.replaceState(null, '', '/settings?section=mcp-servers');
    const container = mount(
      createElement(SettingsPanel, {
        service: 'af-template',
        version: '0.2.1',
        localEnabled: true,
        oidcEnabled: false,
        user: {
          id: 'user-1',
          username: 'alice',
          displayName: 'Alice Admin',
          email: 'alice@example.test',
          role: 'admin' as const,
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    );
    await flushMicrotasks();
    expect(container.querySelector('[data-panel="mcp-servers"]')).not.toBeNull();
    expect(container.textContent).toContain('No agent of this service uses MCP servers yet. Servers you add here are saved for later.');
  });

  it('gates /settings behind AuthGate so unauthenticated visitors do not see SettingsPage', async () => {
    const element = await SettingsRoutePage();
    const container = mount(element);
    await flushMicrotasks();

    expect(container.querySelector('[data-component="settings-page"]')).toBeNull();
    expect(container.textContent).toContain('Checking session');
  });

  it('gates /assistant behind AuthGate so unauthenticated visitors do not see the assistant', async () => {
    const container = mount(createElement(AssistantRoutePage));
    await flushMicrotasks();

    expect(container.textContent).not.toContain('Only administrators');
    expect(container.textContent).toContain('Checking session');
  });

  it('renders exactly one Settings entry in the root layout shell', async () => {
    vi.mocked(getCurrentPublicUser).mockResolvedValueOnce({
      id: 'user-1',
      username: 'alice',
      displayName: 'Alice User',
      email: 'alice@example.test',
      role: 'user',
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const element = await RootLayout({ children: createElement('div', null, 'body') });
    const html = renderToStaticMarkup(element);
    const settingsMatches = html.match(/href="\/settings"/g) ?? [];
    expect(settingsMatches.length).toBe(1);
  });

  it('hides Audit Log from non-admins and hides password change for OIDC users', async () => {
    const regularUser = {
      id: 'u-regular',
      username: 'regular',
      role: 'user' as const,
      isActive: true,
      tenantId: 'default',
      email: 'regular@example.com',
      displayName: 'Regular User',
    };
    window.history.replaceState(null, '', '/settings?section=auth');
    const container = mount(
      createElement(SettingsPanel, {
        service: 'af-template',
        version: '0.2.1',
        localEnabled: true,
        oidcEnabled: true,
        user: regularUser,
        authMethod: 'oidc',
      }),
    );
    await flushMicrotasks();
    const navButtons = Array.from(container.querySelectorAll('aside nav button, [role="tablist"] button'));
    expect(navButtons.map((b) => b.textContent?.trim())).not.toContain('Audit Log');
    expect(container.textContent).not.toContain('Change my password');
  });
});
