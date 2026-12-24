// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AppShell,
  Card,
  DataTable,
  EmptyState,
  FormField,
  PageHeader,
  PageLayout,
  Section,
  SuiteShell,
  ThemeProvider,
  Toolbar,
  createIconSvg,
  useSuiteSession,
} from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

function click(element: Element | null): void {
  if (!(element instanceof HTMLElement)) throw new Error('element not found');
  act(() => element.click());
}

const SAMPLE_NAV = [
  { id: 'home', label: 'Home', href: '/', icon: 'H' },
  { id: 'docs', label: 'Docs', href: '/docs', icon: 'D' },
];

describe('SuiteShell', () => {
  it('renders brand block with canonical suite SVG icon, nav items, and ThemeToggleButton', () => {
    const html = renderToStaticMarkup(
      <ThemeProvider defaultMode="light">
        <SuiteShell
          service={{ slug: 'af-rsch', name: 'af-rsch', version: '0.1.12' }}
          nav={SAMPLE_NAV}
          activeId="home"
          user={null}
        >
          <p>workspace</p>
        </SuiteShell>
      </ThemeProvider>,
    );

    const expectedUri = `data:image/svg+xml;utf8,${encodeURIComponent(createIconSvg('af-rsch', { size: 28 }))}`;
    expect(html).toContain(expectedUri);
    expect(html).toContain('af-rsch');
    expect(html).toContain('v0.1.12');
    expect(html).toContain('Home');
    expect(html).toContain('Docs');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="Toggle theme"');
    expect(html).toContain('workspace');
    expect(html).not.toContain('aria-label="Sign out"');
  });

  it('supports a custom service.icon glyph', () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-custom', name: 'Custom', version: 'v1.2.3', icon: '★' }}
          nav={SAMPLE_NAV}
          user={null}
        >
          <div>body</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    expect(html).toContain('★');
    expect(html).toContain('Custom');
    expect(html).toContain('v1.2.3');
    expect(html).not.toContain('vv1.2.3');
  });

  it('renders signed-in footer with user label, role badge, settings button, theme toggle, and sign-out', () => {
    const onOpenSettings = vi.fn();
    const container = mount(
      <ThemeProvider defaultMode="dark">
        <SuiteShell
          service={{ slug: 'af-wiki', name: 'af-wiki', version: '0.1.12' }}
          nav={SAMPLE_NAV}
          user={{ label: 'Ada Lovelace', role: 'admin' }}
          onOpenSettings={onOpenSettings}
        >
          <div>wiki</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    expect(container.textContent).toContain('Ada Lovelace');
    expect(container.textContent).toContain('admin');
    const settingsBtn = container.querySelector('button[aria-label="Settings"]');
    expect(settingsBtn).not.toBeNull();
    click(settingsBtn);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    expect(container.querySelector('button[aria-label="Toggle theme"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Sign out"]')).not.toBeNull();
  });

  it('renders settingsHref as a link when onOpenSettings is absent', () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-task', name: 'af-task', version: '0.1.12' }}
          nav={SAMPLE_NAV}
          user={{ label: 'User' }}
          settingsHref="/settings"
        >
          <div>tasks</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    expect(html).toContain('<a href="/settings" aria-label="Settings"');
    expect(html).toContain('aria-label="Sign out"');
  });

  it('POSTs to logoutUrl with credentials same-origin when Sign out is clicked without onLogout', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const container = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.1.12' }}
          nav={SAMPLE_NAV}
          user={{ label: 'Ada' }}
          logoutUrl="/custom/logout"
        >
          <div>content</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    const signOutBtn = container.querySelector('button[aria-label="Sign out"]');
    expect(signOutBtn).not.toBeNull();
    await act(async () => {
      (signOutBtn as HTMLButtonElement).click();
    });

    expect(fetchSpy).toHaveBeenCalledWith('/custom/logout', {
      method: 'POST',
      credentials: 'same-origin',
    });
  });

  it('CORE-030: invokes onLogoutComplete or reloads on ok default logout, and skips reload on failure', async () => {
    const reloadSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });

    try {
      const fetchOk = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchOk);
      const onLogoutComplete = vi.fn();

      const c1 = mount(
        <ThemeProvider>
          <SuiteShell
            service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.2.0' }}
            nav={SAMPLE_NAV}
            user={{ label: 'Ada' }}
            onLogoutComplete={onLogoutComplete}
          >
            <div>content</div>
          </SuiteShell>
        </ThemeProvider>,
      );
      await act(async () => {
        (c1.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement).click();
      });
      expect(onLogoutComplete).toHaveBeenCalledTimes(1);
      expect(reloadSpy).not.toHaveBeenCalled();

      const c2 = mount(
        <ThemeProvider>
          <SuiteShell
            service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.2.0' }}
            nav={SAMPLE_NAV}
            user={{ label: 'Ada' }}
          >
            <div>content</div>
          </SuiteShell>
        </ThemeProvider>,
      );
      await act(async () => {
        (c2.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement).click();
      });
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      const fetchFail = vi.fn(async () => new Response(null, { status: 403 }));
      vi.stubGlobal('fetch', fetchFail);
      const onLogoutFail = vi.fn();
      const c3 = mount(
        <ThemeProvider>
          <SuiteShell
            service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.2.0' }}
            nav={SAMPLE_NAV}
            user={{ label: 'Ada' }}
            onLogoutComplete={onLogoutFail}
          >
            <div>content</div>
          </SuiteShell>
        </ThemeProvider>,
      );
      await act(async () => {
        (c3.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement).click();
      });
      expect(onLogoutFail).not.toHaveBeenCalled();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('uses /api/auth/logout by default and prefers custom onLogout when provided', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const c1 = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-keys', name: 'af-keys', version: '0.1.12' }}
          nav={SAMPLE_NAV}
          user={{ label: 'Ada' }}
        >
          <div>keys</div>
        </SuiteShell>
      </ThemeProvider>,
    );
    await act(async () => {
      (c1.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement).click();
    });
    expect(fetchSpy).toHaveBeenCalledWith('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
    });

    const onLogout = vi.fn();
    const c2 = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-keys', name: 'af-keys', version: '0.1.12' }}
          nav={SAMPLE_NAV}
          user={{ label: 'Ada' }}
          onLogout={onLogout}
        >
          <div>keys</div>
        </SuiteShell>
      </ThemeProvider>,
    );
    await act(async () => {
      (c2.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement).click();
    });
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('toggles collapsed state in uncontrolled mode with defaultCollapsed', () => {
    const container = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-schd', name: 'af-schd', version: '0.1.12' }}
          nav={SAMPLE_NAV}
          user={{ label: 'Ada', role: 'operator' }}
          defaultCollapsed={false}
        >
          <div>schd</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    const aside = container.querySelector('aside');
    expect(aside?.getAttribute('data-collapsed')).toBe('false');
    click(container.querySelector('button[aria-label="Collapse sidebar"]'));
    expect(aside?.getAttribute('data-collapsed')).toBe('true');
    expect(container.querySelector('button[aria-label="Expand sidebar"]')).not.toBeNull();
  });
});

describe('useSuiteSession', () => {
  it('hydrates user from /api/auth/session and supports refresh', async () => {
    let call = 0;
    const fetchSpy = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({ user: { label: 'Ada', role: 'admin' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ user: { label: 'Grace', role: 'viewer' } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchSpy);

    let latest: ReturnType<typeof useSuiteSession> | undefined;
    function Probe() {
      latest = useSuiteSession();
      return <span>{latest.user?.label ?? 'none'}</span>;
    }

    const container = mount(<Probe />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/auth/session',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
    expect(latest?.loading).toBe(false);
    expect(latest?.error).toBeNull();
    expect(latest?.user).toEqual({ label: 'Ada', role: 'admin' });
    expect(container.textContent).toBe('Ada');

    await act(async () => {
      await latest?.refresh();
    });
    expect(latest?.user).toEqual({ label: 'Grace', role: 'viewer' });
    expect(container.textContent).toBe('Grace');
  });

  it('treats 401 as signed out without error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 })),
    );

    let latest: ReturnType<typeof useSuiteSession> | undefined;
    function Probe() {
      latest = useSuiteSession('/api/auth/session');
      return null;
    }

    mount(<Probe />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(latest?.loading).toBe(false);
    expect(latest?.user).toBeNull();
    expect(latest?.error).toBeNull();
  });
});

describe('AppShell deprecation warning', () => {
  it('emits a one-time console.warn when legacy layout slots are passed', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    renderToStaticMarkup(
      <AppShell items={SAMPLE_NAV} header="Legacy Header">
        <p>one</p>
      </AppShell>,
    );
    renderToStaticMarkup(
      <AppShell items={SAMPLE_NAV} sidebarFooter={<span>footer</span>} topbar={<span>top</span>}>
        <p>two</p>
      </AppShell>,
    );

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('SuiteShell');
  });
});

describe('Content-area primitives', () => {
  it('PageLayout renders max-w-7xl container and optional w-96 assistantPanel', () => {
    const plain = renderToStaticMarkup(
      <PageLayout>
        <p>Main</p>
      </PageLayout>,
    );
    expect(plain).toContain('max-w-7xl');
    expect(plain).toContain('Main');
    expect(plain).not.toContain('w-96');

    const withAssistant = renderToStaticMarkup(
      <PageLayout assistantPanel={<p>Panel</p>}>
        <p>Main</p>
      </PageLayout>,
    );
    expect(withAssistant).toContain('max-w-7xl');
    expect(withAssistant).toContain('w-96');
    expect(withAssistant).toContain('Panel');
  });

  it('PageHeader, Section, Card, Toolbar, EmptyState, and FormField render expected semantics', () => {
    const html = renderToStaticMarkup(
      <>
        <PageHeader title="Title" description="Subtitle" actions={<button type="button">New</button>} />
        <Section title="Overview" description="Details" actions={<span>Action</span>}>
          <Toolbar actions={<button type="button">Filter</button>}>
            <span>Search</span>
          </Toolbar>
          <Card title="Metrics" description="Last 24h" footer={<span>Updated now</span>}>
            <EmptyState icon="∅" title="Nothing yet" description="Create a record" action={<button type="button">Add</button>} />
          </Card>
          <FormField label="Name" htmlFor="name-input" hint="Required field" required>
            <input id="name-input" />
          </FormField>
          <FormField label="Email" error="Invalid email">
            <input />
          </FormField>
        </Section>
      </>,
    );

    expect(html).toContain('Title');
    expect(html).toContain('Subtitle');
    expect(html).toContain('Overview');
    expect(html).toContain('Filter');
    expect(html).toContain('Metrics');
    expect(html).toContain('Updated now');
    expect(html).toContain('Nothing yet');
    expect(html).toContain('Create a record');
    expect(html).toContain('for="name-input"');
    expect(html).toContain('Required field');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Invalid email');
  });

  it('DataTable renders loading, empty, and sortable rows', () => {
    const loadingHtml = renderToStaticMarkup(
      <DataTable columns={[{ key: 'name', header: 'Name' }]} rows={[]} loading />,
    );
    expect(loadingHtml).toContain('Loading');

    const emptyHtml = renderToStaticMarkup(
      <DataTable columns={[{ key: 'name', header: 'Name' }]} rows={[]} emptyMessage="No rows found" />,
    );
    expect(emptyHtml).toContain('No rows found');

    interface Row {
      id: string;
      name: string;
      score: number;
    }
    const rows: Row[] = [
      { id: '1', name: 'Beta', score: 10 },
      { id: '2', name: 'Alpha', score: 30 },
    ];
    const container = mount(
      <DataTable<Row>
        columns={[
          { key: 'name', header: 'Name', sortable: true },
          { key: 'score', header: 'Score', sortable: true },
        ]}
        rows={rows}
        getRowKey={(row) => row.id}
      />,
    );

    const firstRowBefore = container.querySelector('tbody tr')?.textContent;
    expect(firstRowBefore).toContain('Beta');

    const sortButtons = container.querySelectorAll('thead button');
    click(sortButtons[0] ?? null);
    const firstRowAsc = container.querySelector('tbody tr')?.textContent;
    expect(firstRowAsc).toContain('Alpha');

    click(sortButtons[0] ?? null);
    const firstRowDesc = container.querySelector('tbody tr')?.textContent;
    expect(firstRowDesc).toContain('Beta');
  });
});
