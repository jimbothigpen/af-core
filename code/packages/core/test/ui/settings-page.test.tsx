// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import {
  SettingsPage,
  standardSettingsSections,
  type AuditApi,
  type AuthenticationSectionProps,
  type McpServersApi,
  type ModelRolesApi,
  type ProvidersPanelApi,
  type SettingsSection,
} from '../../src/ui/index.js';
import { omittedParts } from './omitted-parts.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

function makeSections(overrides?: Partial<SettingsSection>[]): SettingsSection[] {
  const base: SettingsSection[] = [
    {
      id: 'general',
      title: 'General',
      render: () => (
        <div>
          <p>General settings content</p>
          <input aria-label="Workspace name" defaultValue="Default" />
        </div>
      ),
    },
    {
      id: 'security',
      title: 'Security',
      render: ({ canEdit }) => (
        <div>
          <p>Security settings content</p>
          <button type="button">{canEdit ? 'Rotate key' : 'Key rotation locked'}</button>
        </div>
      ),
    },
    {
      id: 'billing',
      title: 'Billing',
      canEdit: false,
      lockedReason: 'Managed by organization administrator.',
      render: ({ canEdit, lockedReason }) => (
        <div>
          <p data-testid="billing-edit-flag">{String(canEdit)}</p>
          <p data-testid="billing-reason-prop">{lockedReason}</p>
          <input aria-label="Billing email" defaultValue="ops@example.com" />
          <button type="button">Save billing</button>
        </div>
      ),
    },
  ];

  if (!overrides) return base;
  return base.map((section, index) => ({ ...section, ...overrides[index] }));
}

beforeEach(() => {
  window.history.replaceState(null, '', '/settings');
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  window.history.replaceState(null, '', '/settings');
});

describe('SettingsPage', () => {
  it('shows a local-state warning above the sections', () => {
    const warning = 'SQLite data is ephemeral; mount a volume to retain it.';
    const container = mount(<SettingsPage sections={makeSections()} warning={warning} />);
    expect(container.querySelector('[data-component="settings-warning"]')?.textContent).toBe(warning);
    expect(container.querySelector('[data-component="settings-warning"]')?.getAttribute('role')).toBe('alert');
  });

  it('omits the warning when none is supplied', () => {
    const container = mount(<SettingsPage sections={makeSections()} />);
    expect(container.querySelector('[data-component="settings-warning"]')).toBeNull();
  });

  it('opens the requested section directly from ?section=id query parameter', () => {
    window.history.replaceState(null, '', '/settings?section=security');

    const container = mount(<SettingsPage sections={makeSections()} />);
    expect(container.textContent).toContain('Security settings content');
    expect(container.textContent).not.toContain('General settings content');

    const securityBtn = Array.from(container.querySelectorAll('nav button')).find(
      (btn) => btn.textContent === 'Security',
    );
    expect(securityBtn?.getAttribute('aria-current')).toBe('page');
  });

  it('updates ?section=id on click and follows browser back button via popstate', () => {
    window.history.replaceState(null, '', '/settings?tenant=acme&section=general');
    const pushSpy = vi.spyOn(window.history, 'pushState');

    const container = mount(<SettingsPage sections={makeSections()} />);
    expect(container.textContent).toContain('General settings content');

    const securityBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('nav button')).find(
      (btn) => btn.textContent === 'Security',
    )!;
    act(() => {
      securityBtn.click();
    });

    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?tenant=acme&section=security');
    expect(container.textContent).toContain('Security settings content');
    expect(container.textContent).not.toContain('General settings content');

    // Simulate browser Back button: URL reverts and popstate fires
    act(() => {
      window.history.replaceState(null, '', '/settings?tenant=acme&section=general');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(container.textContent).toContain('General settings content');
    expect(container.textContent).not.toContain('Security settings content');

    pushSpy.mockRestore();
  });

  it('falls back to the first section when ?section is unknown or absent', () => {
    window.history.replaceState(null, '', '/settings?section=does-not-exist');

    const container = mount(<SettingsPage sections={makeSections()} />);
    expect(container.textContent).toContain('General settings content');
    expect(container.textContent).not.toContain('Security settings content');

    const generalBtn = Array.from(container.querySelectorAll('nav button')).find(
      (btn) => btn.textContent === 'General',
    );
    expect(generalBtn?.getAttribute('aria-current')).toBe('page');
  });

  it('renders locked sections as read-only with lockedReason and disabled controls', () => {
    window.history.replaceState(null, '', '/settings?section=billing');

    const container = mount(<SettingsPage sections={makeSections()} />);
    expect(container.textContent).toContain('Managed by organization administrator.');
    expect(container.querySelector('[data-testid="billing-edit-flag"]')?.textContent).toBe('false');

    const fieldset = container.querySelector('fieldset');
    expect(fieldset).not.toBeNull();
    expect(fieldset?.disabled).toBe(true);

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Billing email"]')!;
    const button = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Save billing',
    )!;
    expect(input.matches(':disabled')).toBe(true);
    expect(button.matches(':disabled')).toBe(true);
  });

  it('places the section list on top on small screens before switching to row layout', () => {
    const container = mount(<SettingsPage sections={makeSections()} />);
    const rootEl = container.querySelector('[data-component="settings-page"]')!;
    const layout = rootEl.querySelector('[data-layout="settings-layout"]')!;
    const nav = layout.querySelector('nav')!;
    const panel = layout.querySelector('[data-section-panel="true"]')!;

    // Small-screen column layout with nav first in DOM order
    expect(layout.className).toContain('flex-col');
    expect(layout.className).toMatch(/\b(md|lg):flex-row\b/);
    expect(nav.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('hydrates at ?section=security after SSR without window with no recoverable hydration error', () => {
    const sections = makeSections();
    let html = '';
    vi.stubGlobal('window', undefined);
    try {
      html = renderToString(<SettingsPage sections={sections} />);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(html).toContain('General settings content');

    window.history.replaceState(null, '', '/settings?section=security');
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);

    const onRecoverableError = vi.fn();
    let root!: Root;
    act(() => {
      root = hydrateRoot(container, <SettingsPage sections={sections} />, {
        onRecoverableError,
      });
    });
    mounted.push({ root, container });

    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Security settings content');
    expect(container.textContent).not.toContain('General settings content');
  });
});

function standardAuth(isAdmin: boolean): AuthenticationSectionProps {
  return {
    localEnabled: true,
    isAdmin,
    oidcEnabled: false,
    currentUserId: 'user-1',
    canChangeOwnPassword: false,
  };
}

describe('standardSettingsSections', () => {
  it('returns every section with fixed ids, titles and order', () => {
    const sections = standardSettingsSections({
      ...omittedParts,
      authentication: standardAuth(true),
      agents: true,
      apiKeys: { scopes: [] },
      modelRoles: { api: {} as ModelRolesApi, categoryLabels: {} },
      providers: { api: {} as ProvidersPanelApi, types: [] },
      mcpServers: { api: {} as McpServersApi, isAdmin: true },
      infrastructure: true,
      audit: { api: {} as AuditApi },
      own: [{ id: 'service', title: 'Service', render: () => null }],
    });

    expect(sections.map((section) => section.id)).toEqual([
      'auth',
      'api-keys',
      'providers',
      'models',
      'agents',
      'mcp-servers',
      'infrastructure',
      'service',
      'audit',
    ]);
    expect(sections.map((section) => section.title)).toEqual([
      'Sign-in',
      'API keys',
      'Providers',
      'Models',
      'Agents',
      'MCP servers',
      'Infrastructure',
      'Service',
      'Audit log',
    ]);
  });

  it('leaves out parts that name an approved exception', () => {
    const sections = standardSettingsSections({
      ...omittedParts,
      authentication: standardAuth(true),
      apiKeys: { scopes: [] },
      agents: true,
    });

    expect(sections.map((section) => section.id)).toEqual(['auth', 'api-keys', 'agents']);
  });

  it('shows an unavailable part locked with its reason', () => {
    const reason = 'Model roles are not configured for this service.';
    const sections = standardSettingsSections({
      ...omittedParts,
      authentication: standardAuth(true),
      modelRoles: { unavailable: reason },
    });

    const models = sections.find((section) => section.id === 'models');
    expect(models?.title).toBe('Models');
    expect(models?.canEdit).toBe(false);
    expect(models?.lockedReason).toBe(reason);

    window.history.replaceState(null, '', '/settings?section=models');
    const container = mount(<SettingsPage sections={sections} />);
    expect(container.textContent).toContain(reason);
    expect(container.querySelector('[data-locked="true"]')?.textContent).toContain(reason);
    expect(container.querySelector('fieldset')?.disabled).toBe(true);
  });

  it('leaves out admin-only sections for non-admin viewers', () => {
    const sections = standardSettingsSections({
      ...omittedParts,
      authentication: standardAuth(false),
      apiKeys: { scopes: [] },
      modelRoles: { api: {} as ModelRolesApi, categoryLabels: {} },
      providers: { api: {} as ProvidersPanelApi, types: [] },
      mcpServers: { api: {} as McpServersApi, isAdmin: false },
      infrastructure: true,
      audit: { api: {} as AuditApi },
      own: [{ id: 'service', title: 'Service', render: () => null }],
    });

    expect(sections.map((section) => section.id)).toEqual([
      'auth',
      'api-keys',
      'mcp-servers',
      'service',
    ]);
  });

  it('treats an unavailable authentication part as non-admin', () => {
    const sections = standardSettingsSections({
      ...omittedParts,
      authentication: { unavailable: 'Sign-in is not configured.' },
      modelRoles: { api: {} as ModelRolesApi, categoryLabels: {} },
      providers: { api: {} as ProvidersPanelApi, types: [] },
      audit: { api: {} as AuditApi },
    });

    expect(sections.map((section) => section.id)).toEqual(['auth']);
  });
});

describe('standardSettingsSections infrastructure', () => {
  it('takes `true` to use the default InfrastructurePanel API', () => {
    const sections = standardSettingsSections({ ...omittedParts, authentication: standardAuth(true), infrastructure: true });
    const section = sections.find((entry) => entry.id === 'infrastructure')!;
    expect(section.title).toBe('Infrastructure');
    const element = section.render({ canEdit: true }) as { props: { api?: unknown }; type: { name: string } };
    expect(element.type.name).toBe('InfrastructurePanel');
    expect(element.props.api).toBeUndefined();
  });

  it('keeps an unavailable infrastructure section locked for admins', () => {
    const sections = standardSettingsSections({
      ...omittedParts,
      authentication: standardAuth(true),
      infrastructure: { unavailable: 'Managed externally.' },
    });
    expect(sections.find((entry) => entry.id === 'infrastructure')).toMatchObject({
      canEdit: false,
      lockedReason: 'Managed externally.',
    });
  });
});

describe('standardSettingsSections mcpServers', () => {
  it('takes `true` for the panel over core\'s own addresses', () => {
    const sections = standardSettingsSections({
      ...omittedParts,
      authentication: { unavailable: 'none' },
      mcpServers: true,
    });
    expect(sections.map((section) => section.id)).toContain('mcp-servers');
    const section = sections.find((entry) => entry.id === 'mcp-servers')!;
    const element = section.render({} as never) as { props: { isAdmin: boolean; api: { list: unknown } } };
    expect(element.props.isAdmin).toBe(false);
    expect(typeof element.props.api.list).toBe('function');
  });
});
