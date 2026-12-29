// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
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
  userLabel,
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

  it('follows the provider sign-out address that logoutUrl returns', async () => {
    const assign = vi.fn();
    const reload = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...originalLocation, assign, reload } });
    try {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ redirectTo: 'https://idp.example.test/logout' })));
      const container = mount(
        <ThemeProvider>
          <SuiteShell service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.2.0' }} nav={SAMPLE_NAV} user={{ label: 'Ada' }}>
            <div>content</div>
          </SuiteShell>
        </ThemeProvider>,
      );
      await act(async () => {
        (container.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement).click();
      });
      expect(assign).toHaveBeenCalledWith('https://idp.example.test/logout');
      expect(reload).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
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

  it('shows role="alert" next to Sign out and keeps the page unchanged on 503, network fault, and clears on 204', async () => {
    const reloadSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });

    try {
      // 1. 503 Service Unavailable
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('Service Unavailable', { status: 503 })),
      );
      const onLogoutComplete503 = vi.fn();
      const c503 = mount(
        <ThemeProvider>
          <SuiteShell
            service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.2.0' }}
            nav={SAMPLE_NAV}
            user={{ label: 'Ada' }}
            onLogoutComplete={onLogoutComplete503}
            health={null}
          >
            <div>content</div>
          </SuiteShell>
        </ThemeProvider>,
      );
      const btn503 = c503.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement;
      await act(async () => {
        btn503.click();
      });
      expect(onLogoutComplete503).not.toHaveBeenCalled();
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(btn503.disabled).toBe(false);
      const alert503 = btn503.parentElement?.querySelector('[role="alert"]');
      expect(alert503).not.toBeNull();
      expect(alert503?.textContent).toMatch(/sign-out failed/i);
      expect(alert503?.textContent).toMatch(/still signed in/i);
      expect(alert503?.textContent).toMatch(/try again/i);

      // 2. Network fault
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('Failed to fetch');
        }),
      );
      const cNet = mount(
        <ThemeProvider>
          <SuiteShell
            service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.2.0' }}
            nav={SAMPLE_NAV}
            user={{ label: 'Ada' }}
            health={null}
          >
            <div>content</div>
          </SuiteShell>
        </ThemeProvider>,
      );
      const btnNet = cNet.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement;
      await act(async () => {
        btnNet.click();
      });
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(btnNet.disabled).toBe(false);
      const alertNet = btnNet.parentElement?.querySelector('[role="alert"]');
      expect(alertNet).not.toBeNull();
      expect(alertNet?.textContent).toMatch(/sign-out failed/i);
      expect(alertNet?.textContent).toMatch(/still signed in/i);
      expect(alertNet?.textContent).toMatch(/try again/i);

      // 3. 204 clears the alert and completes sign-out
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status: 204 })),
      );
      await act(async () => {
        btnNet.click();
      });
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(btnNet.parentElement?.querySelector('[role="alert"]')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('shows browser-signed-out message without reload on 503 session_revocation_failed, and keeps default message for other 503 errors', async () => {
    const reloadSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });

    try {
      // 1. 503 with error: 'session_revocation_failed'
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                error: 'session_revocation_failed',
                message: 'Session revocation failed',
              }),
              {
                status: 503,
                headers: { 'content-type': 'application/json; charset=utf-8' },
              },
            ),
        ),
      );
      const onLogoutCompleteRevFail = vi.fn();
      const cRevFail = mount(
        <ThemeProvider>
          <SuiteShell
            service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.2.0' }}
            nav={SAMPLE_NAV}
            user={{ label: 'Ada' }}
            onLogoutComplete={onLogoutCompleteRevFail}
            health={null}
          >
            <div>content</div>
          </SuiteShell>
        </ThemeProvider>,
      );
      const btnRevFail = cRevFail.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement;
      await act(async () => {
        btnRevFail.click();
      });
      expect(onLogoutCompleteRevFail).not.toHaveBeenCalled();
      expect(reloadSpy).not.toHaveBeenCalled();
      const alertRevFail = btnRevFail.parentElement?.querySelector('[role="alert"]');
      expect(alertRevFail).not.toBeNull();
      expect(alertRevFail?.textContent).toBe(
        'Signed out in this browser. The server could not end the session; it stays valid until it expires.',
      );
      expect(alertRevFail?.textContent).not.toMatch(/still signed in/i);
      expect(alertRevFail?.textContent).not.toMatch(/try again/i);

      // 2. 503 with another JSON error (e.g. service_unavailable) keeps the default text
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                error: 'service_unavailable',
                message: 'Session store unavailable',
              }),
              {
                status: 503,
                headers: { 'content-type': 'application/json; charset=utf-8' },
              },
            ),
        ),
      );
      const onLogoutCompleteOther = vi.fn();
      const cOther = mount(
        <ThemeProvider>
          <SuiteShell
            service={{ slug: 'af-mmry', name: 'af-mmry', version: '0.2.0' }}
            nav={SAMPLE_NAV}
            user={{ label: 'Ada' }}
            onLogoutComplete={onLogoutCompleteOther}
            health={null}
          >
            <div>content</div>
          </SuiteShell>
        </ThemeProvider>,
      );
      const btnOther = cOther.querySelector('button[aria-label="Sign out"]') as HTMLButtonElement;
      await act(async () => {
        btnOther.click();
      });
      expect(onLogoutCompleteOther).not.toHaveBeenCalled();
      expect(reloadSpy).not.toHaveBeenCalled();
      const alertOther = btnOther.parentElement?.querySelector('[role="alert"]');
      expect(alertOther).not.toBeNull();
      expect(alertOther?.textContent).toBe('Sign-out failed, still signed in, try again.');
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
          health={null}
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
          health={null}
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

  it('shows Settings, theme toggle, and sign-out in the small-screen menu', () => {
    const container = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-wiki', name: 'af-wiki', version: '0.1.12' }}
          nav={SAMPLE_NAV}
          user={{ label: 'Ada Lovelace', role: 'admin' }}
          settingsHref="/settings"
        >
          <div>wiki</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    expect(container.querySelector('[data-suite-mobile-menu="true"]')).toBeNull();
    click(container.querySelector('button[aria-label="Account menu"]'));
    const menu = container.querySelector('[data-suite-mobile-menu="true"]');
    expect(menu).not.toBeNull();
    expect(menu?.querySelector('a[href="/settings"][aria-label="Settings"]')).not.toBeNull();
    expect(menu?.querySelector('button[aria-label="Toggle theme"]')).not.toBeNull();
    expect(menu?.querySelector('button[aria-label="Sign out"]')).not.toBeNull();
  });

  it('owns Settings and renders exactly one Settings link even if nav includes settings', () => {
    const container = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-wiki', name: 'af-wiki', version: '0.1.12' }}
          nav={[...SAMPLE_NAV, { id: 'settings', label: 'Settings', href: '/settings' }]}
          settingsHref="/settings"
          user={{ label: 'Ada' }}
          health={null}
        >
          <div>wiki</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    const primaryNav = container.querySelector('nav[aria-label="Primary navigation"]');
    expect(primaryNav?.querySelector('a[href="/settings"]')).toBeNull();
    const settingsLinks = container.querySelectorAll('a[href="/settings"], [aria-label="Settings"]');
    expect(settingsLinks).toHaveLength(1);
  });

  it('marks the longest matching nav href when activeId is omitted', () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-docs', name: 'af-docs', version: '0.1.12' }}
          nav={[
            { id: 'home', label: 'Home', href: '/' },
            { id: 'docs', label: 'Docs', href: '/docs' },
            { id: 'api', label: 'API', href: '/docs/api' },
          ]}
          currentPath="/docs/api/v1"
          user={null}
          health={null}
        >
          <div>docs</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const activeLinks = doc.querySelectorAll('nav[aria-label="Primary navigation"] a[aria-current="page"]');
    expect(activeLinks).toHaveLength(1);
    expect(activeLinks[0]?.textContent).toContain('API');
  });

  it('displays version and build from health data', async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'ok', service: 'af-task', version: '2.0.0', build: 'b42' }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const container = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-task', name: 'af-task' }}
          nav={SAMPLE_NAV}
          user={null}
        >
          <div>tasks</div>
        </SuiteShell>
      </ThemeProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/health',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
    expect(container.textContent).toContain('v2.0.0');
    expect(container.textContent).toContain('b42');
  });
});

describe('userLabel', () => {
  it('resolves display name, user name, e-mail, then short id in order', () => {
    expect(
      userLabel({
        displayName: 'Ada Lovelace',
        username: 'ada',
        email: 'ada@example.com',
        id: '1234567890abcdef',
      }),
    ).toBe('Ada Lovelace');
    expect(
      userLabel({
        username: 'ada',
        email: 'ada@example.com',
        id: '1234567890abcdef',
      }),
    ).toBe('ada');
    expect(
      userLabel({
        email: 'ada@example.com',
        id: '1234567890abcdef',
      }),
    ).toBe('ada@example.com');
    expect(userLabel({ id: '1234567890abcdef' })).toBe('12345678…');
    expect(userLabel({ user: { sub: 'u1' } })).toBe('u1');
    expect(userLabel({ authenticated: false, displayName: 'Ada' })).toBeNull();
    expect(userLabel(null)).toBeNull();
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

  it('matches "/" only on "/" and marks Settings aria-current="page" on "/settings"', () => {
    const navWithRoot = [
      { id: 'home', label: 'Home', href: '/' },
      { id: 'pages', label: 'Pages', href: '/pages' },
    ];
    const onUnknown = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-wiki', name: 'af-wiki' }}
          nav={navWithRoot}
          currentPath="/unknown"
          user={null}
          health={null}
        >
          <div>unknown</div>
        </SuiteShell>
      </ThemeProvider>,
    );
    expect(onUnknown.querySelector('a[href="/"]')?.getAttribute('aria-current')).toBeNull();
    expect(onUnknown.querySelector('a[aria-label="Settings"]')?.getAttribute('aria-current')).toBeNull();

    const onSettings = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-wiki', name: 'af-wiki' }}
          nav={navWithRoot}
          currentPath="/settings"
          user={null}
          health={null}
        >
          <div>settings</div>
        </SuiteShell>
      </ThemeProvider>,
    );
    expect(onSettings.querySelector('a[href="/"]')?.getAttribute('aria-current')).toBeNull();
    const settingsLink = onSettings.querySelector('a[aria-label="Settings"]');
    expect(settingsLink?.getAttribute('aria-current')).toBe('page');
    expect(settingsLink?.className).toContain('bg-af-accent-500/15');
    expect(settingsLink?.className).toContain('text-af-accent-600');
  });

  it('does not read window.location during render when currentPath is omitted', async () => {
    const originalLocation = window.location;
    window.history.pushState({}, '', '/pages');
    const c = mount(
      <ThemeProvider>
        <SuiteShell
          service={{ slug: 'af-wiki', name: 'af-wiki' }}
          nav={[
            { id: 'home', label: 'Home', href: '/' },
            { id: 'pages', label: 'Pages', href: '/pages' },
          ]}
          user={null}
          health={null}
        >
          <div>pages</div>
        </SuiteShell>
      </ThemeProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(c.querySelector('a[href="/pages"]')?.getAttribute('aria-current')).toBe('page');
    expect(originalLocation).toBeDefined();
  });
});
