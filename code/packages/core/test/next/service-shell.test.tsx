// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';

const { mockUsePathname } = vi.hoisted(() => ({
  mockUsePathname: vi.fn<() => string | null>(() => '/'),
}));

vi.mock('next/navigation.js', () => ({
  usePathname: mockUsePathname,
}));

import { ThemeProvider } from '../../src/ui/index.js';
import { ServiceShell, type ServiceShellNavBadge, type ServiceShellNavItem, type ServiceShellSession } from '../../src/next/index.js';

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
  window.localStorage.clear();
  mockUsePathname.mockReset();
  mockUsePathname.mockReturnValue('/');
  vi.restoreAllMocks();
});

const SAMPLE_NAV: readonly ServiceShellNavItem[] = [
  { id: 'home', label: 'Home', href: '/', icon: 'home' },
  { id: 'runs', label: 'Runs', href: '/runs', icon: 'runs' },
];

describe('ServiceShell', () => {
  it('shows the service name, version, marks the current page, and links settings', () => {
    mockUsePathname.mockReturnValue('/runs/42');

    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt', name: 'Agent Runtime', version: '0.4.1' }}
          nav={SAMPLE_NAV}
          session={{ user: { displayName: 'Ada Lovelace', role: 'admin' } }}
        >
          <p>agent workspace</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(container.textContent).toContain('Agent Runtime');
    expect(container.textContent).toContain('v0.4.1');
    expect(container.textContent).toContain('Ada Lovelace');
    expect(container.textContent).toContain('agent workspace');

    const currentLinks = container.querySelectorAll('a[aria-current="page"]');
    expect(currentLinks.length).toBeGreaterThan(0);
    expect(Array.from(currentLinks).some((el) => el.textContent?.includes('Runs'))).toBe(true);

    const settingsLink = container.querySelector('a[href="/settings"]');
    expect(settingsLink).not.toBeNull();
    expect(settingsLink?.querySelector('svg[width="18"][height="18"]')).not.toBeNull();
  });

  it('falls back to service.slug when service.name is omitted', () => {
    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt' }}
          nav={SAMPLE_NAV}
          session={null}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(container.textContent).toContain('af-agnt');
    expect(container.querySelector('button[aria-label="Sign out"]')).toBeNull();
  });

  it('uses "Signed in" and never shows subject id when session has only an id', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt' }}
          nav={SAMPLE_NAV}
          session={{ user: { id: uuid, sub: 'sub-99999999', role: 'user' } }}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(container.textContent).toContain('Signed in');
    expect(container.textContent).not.toContain('550e8400');
    expect(container.textContent).not.toContain('sub-9999');
  });

  it('uses "Signed in" for top-level id-only session and treats authenticated:false as signed out', () => {
    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt' }}
          nav={SAMPLE_NAV}
          session={{ id: '99999999-aaaa-bbbb-cccc-dddddddddddd' }}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(container.textContent).toContain('Signed in');
    expect(container.textContent).not.toContain('99999999');

    const signedOut = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt' }}
          nav={SAMPLE_NAV}
          session={{ authenticated: false, displayName: 'Ada Lovelace' }}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(signedOut.textContent).not.toContain('Ada Lovelace');
    expect(signedOut.textContent).not.toContain('Signed in');
  });

  it('uses email when present without displayName or username', () => {
    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt' }}
          nav={SAMPLE_NAV}
          session={{ email: 'ada@example.test', id: '550e8400-e29b-41d4-a716-446655440000' }}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(container.textContent).toContain('ada@example.test');
    expect(container.textContent).not.toContain('Signed in');
  });

  it('rejects unknown icon names in types and renders a neutral icon at runtime', () => {
    const invalidNav: readonly ServiceShellNavItem[] = [
      // @ts-expect-error unknown icon name must fail in types
      { id: 'bad', label: 'Bad', href: '/bad', icon: 'does-not-exist' },
    ];

    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell service={{ slug: 'af-agnt' }} nav={invalidNav} session={null}>
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    const navLink = container.querySelector('nav[aria-label="Primary navigation"] a[href="/bad"]');
    const svg = navLink?.querySelector('svg[width="18"][height="18"]');
    expect(svg).not.toBeNull();
    expect(svg?.innerHTML).toContain('circle');
  });

  it('always places Assistant last and excludes Settings from primary nav', () => {
    const unorderedNav: readonly ServiceShellNavItem[] = [
      { id: 'assistant', label: 'Assistant', href: '/assistant', icon: 'assistant' },
      { id: 'home', label: 'Home', href: '/', icon: 'home' },
      { id: 'settings', label: 'Settings', href: '/settings', icon: 'settings' },
      { id: 'runs', label: 'Runs', href: '/runs', icon: 'runs' },
    ];

    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell service={{ slug: 'af-agnt' }} nav={unorderedNav} session={null}>
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    const labels = Array.from(
      container.querySelectorAll('nav[aria-label="Primary navigation"] a'),
    ).map((el) => el.textContent?.trim());
    expect(labels).toEqual(['Home', 'Runs', 'Assistant']);
  });

  it('shows an 18px icon for each entry when collapsed and remembers collapsed state per browser', () => {
    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt' }}
          nav={SAMPLE_NAV}
          session={{ user: { displayName: 'Ada Lovelace' } }}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    const aside = container.querySelector('aside');
    expect(aside?.getAttribute('data-collapsed')).toBe('false');

    const collapseBtn = container.querySelector('button[aria-label="Collapse sidebar"]');
    expect(collapseBtn).not.toBeNull();
    act(() => {
      collapseBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(aside?.getAttribute('data-collapsed')).toBe('true');

    const navLinks = Array.from(
      container.querySelectorAll('nav[aria-label="Primary navigation"] a'),
    );
    expect(navLinks).toHaveLength(3);
    for (const link of navLinks) {
      expect(link.querySelector('svg[width="18"][height="18"]')).not.toBeNull();
      expect(link.textContent?.trim()).toBe('');
    }
    expect(
      container.querySelector('a[href="/settings"] svg[width="18"][height="18"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Sign out"] svg[width="18"][height="18"]'),
    ).not.toBeNull();

    // A new ServiceShell instance remembers the collapsed state from localStorage.
    const secondContainer = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell service={{ slug: 'af-orch' }} nav={SAMPLE_NAV} session={null}>
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );
    expect(secondContainer.querySelector('aside')?.getAttribute('data-collapsed')).toBe('true');
  });

  it('takes over a server page without an error when the sidebar was left collapsed', () => {
    window.localStorage.setItem('af-suite-sidebar-collapsed', 'true');
    const page = (
      <ThemeProvider defaultMode="light">
        <ServiceShell service={{ slug: 'af-agnt' }} nav={SAMPLE_NAV} session={null}>
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>
    );
    const html = renderToString(page);
    expect(html).toContain('data-collapsed="false"');

    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    const onRecoverableError = vi.fn();
    let root!: Root;
    act(() => {
      root = hydrateRoot(container, page, { onRecoverableError });
    });
    mounted.push({ root, container });

    expect(onRecoverableError).not.toHaveBeenCalled();
    const aside = container.querySelector('aside');
    expect(aside?.getAttribute('data-collapsed')).toBe('true');
    expect(aside?.className).not.toContain('transition-[width]');
  });

  it('never shows build or commit "unknown" and puts build/commit in the tooltip', () => {
    const unknownContainer = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{
            slug: 'af-agnt',
            name: 'Agent Runtime',
            version: '0.4.1',
            build: 'unknown',
            commit: 'unknown',
          }}
          nav={SAMPLE_NAV}
          session={null}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(unknownContainer.textContent).toContain('v0.4.1');
    expect(unknownContainer.textContent?.toLowerCase()).not.toContain('unknown');
    const unknownBrand = unknownContainer.querySelector('[data-suite-brand="af-agnt"]');
    expect(unknownBrand?.getAttribute('title')).toBeNull();

    const knownContainer = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{
            slug: 'af-agnt',
            name: 'Agent Runtime',
            version: '0.4.1',
            build: '42',
            commit: 'abc1234',
          }}
          nav={SAMPLE_NAV}
          session={null}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(knownContainer.textContent).toContain('v0.4.1');
    expect(knownContainer.textContent).not.toContain('42');
    expect(knownContainer.textContent).not.toContain('abc1234');
    const knownBrand = knownContainer.querySelector('[data-suite-brand="af-agnt"]');
    expect(knownBrand?.getAttribute('title')).toContain('42');
    expect(knownBrand?.getAttribute('title')).toContain('abc1234');
  });

  it('gives identical HTML for two services with the same menu except name, icon, and version', () => {
    const normalize = (html: string, slug: string, name: string, version: string): string =>
      html
        .replaceAll(`data-suite-brand="${slug}"`, 'data-suite-brand="__SLUG__"')
        .replace(/src="data:image\/svg\+xml[^"]*"/g, 'src="__ICON__"')
        .replaceAll(name, '__NAME__')
        .replaceAll(`v${version}`, '__VERSION__');

    const containerA = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt', name: 'Agent Runtime', version: '0.4.1' }}
          nav={SAMPLE_NAV}
          session={{ user: { displayName: 'Ada Lovelace', role: 'admin' } }}
        >
          <p>shared body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    const containerB = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-orch', name: 'Orchestrator', version: '0.5.0' }}
          nav={SAMPLE_NAV}
          session={{ user: { displayName: 'Ada Lovelace', role: 'admin' } }}
        >
          <p>shared body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    const htmlA = normalize(containerA.innerHTML, 'af-agnt', 'Agent Runtime', '0.4.1');
    const htmlB = normalize(containerB.innerHTML, 'af-orch', 'Orchestrator', '0.5.0');
    expect(htmlA).toBe(htmlB);
  });

  it('renders content in a canonical frame with optional wide mode and page title', () => {
    const standard = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt' }}
          nav={SAMPLE_NAV}
          session={null}
          title="Overview"
        >
          <p>standard</p>
        </ServiceShell>
      </ThemeProvider>,
    );
    const standardFrame = standard.querySelector('[data-service-frame="true"]');
    expect(standardFrame?.getAttribute('data-wide')).toBe('false');
    expect(standardFrame?.className).toContain('max-w-7xl');
    expect(standardFrame?.querySelector('h1')?.textContent).toBe('Overview');

    const wide = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell service={{ slug: 'af-agnt' }} nav={SAMPLE_NAV} session={null} wide>
          <p>wide table</p>
        </ServiceShell>
      </ThemeProvider>,
    );
    const wideFrame = wide.querySelector('[data-service-frame="true"]');
    expect(wideFrame?.getAttribute('data-wide')).toBe('true');
    expect(wideFrame?.className).toContain('max-w-none');
  });
});

describe('ServiceShell assistant entry (core-976)', () => {
  const shell = (session: ServiceShellSession, nav = SAMPLE_NAV) =>
    mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell service={{ slug: 'af-agnt' }} nav={nav} session={session}>
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

  it('adds "Assistant" for an admin without code of the service', () => {
    const container = shell({ user: { displayName: 'Ada', role: 'admin' } });
    const links = container.querySelectorAll('nav a[href="/assistant"]');
    expect(links.length).toBe(2); // sidebar and bottom bar
    expect(links[0]?.textContent).toContain('Assistant');
  });

  it('knows an admin by the list of roles', () => {
    const container = shell({ user: { displayName: 'Ada', roles: ['user', 'admin'] } });
    expect(container.querySelector('a[href="/assistant"]')).not.toBeNull();
  });

  it('adds "Assistant" for every other signed-in person', () => {
    const container = shell({ user: { displayName: 'Bo', role: 'user' } });
    expect(container.querySelectorAll('nav a[href="/assistant"]').length).toBe(2);
  });

  it('adds nothing without a signed-in person', () => {
    for (const session of [null, { authenticated: false, user: { displayName: 'Bo' } }]) {
      expect(shell(session).querySelector('a[href="/assistant"]')).toBeNull();
    }
  });

  it('keeps the entry a service declares itself, without a second one', () => {
    const container = shell({ user: { displayName: 'Ada', role: 'admin' } }, [
      ...SAMPLE_NAV,
      { id: 'assistant', label: 'Assistant', href: '/assistant', icon: 'assistant' },
    ]);
    expect(container.querySelectorAll('nav a[href="/assistant"]').length).toBe(2);
  });
});

describe('ServiceShell badges and liveNav', () => {
  const SIGNED_IN: ServiceShellSession = { user: { displayName: 'Ada Lovelace', role: 'admin' } };

  it('renders a badge with dot, accessible label, title, and count > 0, and updates when changed', () => {
    const initialBadge: ServiceShellNavBadge = { tone: 'warning', label: '2 alerts', count: 2 };
    const navWithBadge: readonly ServiceShellNavItem[] = [
      { id: 'home', label: 'Home', href: '/', icon: 'home' },
      { id: 'runs', label: 'Runs', href: '/runs', icon: 'runs', badge: initialBadge },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <ThemeProvider defaultMode="light">
          <ServiceShell service={{ slug: 'af-agnt' }} nav={navWithBadge} session={SIGNED_IN}>
            <p>body</p>
          </ServiceShell>
        </ThemeProvider>,
      );
    });

    const sidebarLink = container.querySelector('nav[aria-label="Primary navigation"] a[href="/runs"]');
    expect(sidebarLink).not.toBeNull();
    expect(sidebarLink?.getAttribute('title')).toContain('2 alerts');
    const badgeEl = sidebarLink?.querySelector('[aria-label="2 alerts"]');
    expect(badgeEl).not.toBeNull();
    expect(badgeEl?.getAttribute('data-badge-tone')).toBe('warning');
    expect(badgeEl?.textContent).toContain('2');

    // Also visible in mobile nav
    const mobileLinks = container.querySelectorAll('nav:not([aria-label="Primary navigation"]) a[href="/runs"]');
    expect(mobileLinks.length).toBe(1);
    expect(mobileLinks[0]?.querySelector('[aria-label="2 alerts"]')).not.toBeNull();

    // Visible when sidebar is collapsed
    const collapseBtn = container.querySelector('button[aria-label="Collapse sidebar"]');
    act(() => {
      collapseBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const collapsedLink = container.querySelector('nav[aria-label="Primary navigation"] a[href="/runs"]');
    expect(collapsedLink?.querySelector('[aria-label="2 alerts"]')).not.toBeNull();
    expect(collapsedLink?.getAttribute('title')).toContain('2 alerts');

    // Update badge (count: 0 hides the number, tone changes to success)
    const updatedNav: readonly ServiceShellNavItem[] = [
      { id: 'home', label: 'Home', href: '/', icon: 'home' },
      {
        id: 'runs',
        label: 'Runs',
        href: '/runs',
        icon: 'runs',
        badge: { tone: 'success', label: 'All clear', count: 0 },
      },
    ];
    act(() => {
      root.render(
        <ThemeProvider defaultMode="light">
          <ServiceShell service={{ slug: 'af-agnt' }} nav={updatedNav} session={SIGNED_IN}>
            <p>body</p>
          </ServiceShell>
        </ThemeProvider>,
      );
    });

    const updatedLink = container.querySelector('nav[aria-label="Primary navigation"] a[href="/runs"]');
    expect(updatedLink?.getAttribute('title')).toContain('All clear');
    const updatedBadge = updatedLink?.querySelector('[aria-label="All clear"]');
    expect(updatedBadge).not.toBeNull();
    expect(updatedBadge?.getAttribute('data-badge-tone')).toBe('success');
    expect(updatedBadge?.textContent?.trim()).toBe('');
  });

  it('adds and updates nav entries via liveNav without reload, preserving Assistant/Settings rules', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'runs',
                  label: 'Runs',
                  href: '/runs',
                  icon: 'runs',
                  badge: { tone: 'active', label: '1 running', count: 1 },
                },
                {
                  id: 'proj-alpha',
                  label: 'Alpha',
                  href: '/projects/alpha',
                  icon: 'projects',
                  badge: { tone: 'success', label: 'Healthy' },
                },
                {
                  id: 'settings',
                  label: 'Settings',
                  href: '/settings',
                  icon: 'settings',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'proj-alpha',
                  label: 'Alpha',
                  href: '/projects/alpha',
                  icon: 'projects',
                  badge: { tone: 'error', label: 'Failed', count: 3 },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      vi.stubGlobal('fetch', fetchMock);

      const container = mount(
        <ThemeProvider defaultMode="light">
          <ServiceShell
            service={{ slug: 'af-agnt' }}
            nav={SAMPLE_NAV}
            session={SIGNED_IN}
            liveNav={{ url: '/api/live-nav', intervalMs: 2000 }}
          >
            <p>body</p>
          </ServiceShell>
        </ThemeProvider>,
      );

      await act(async () => {
        await Promise.resolve();
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/live-nav');
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'same-origin' });

      const links1 = Array.from(
        container.querySelectorAll('nav[aria-label="Primary navigation"] a'),
      );
      expect(links1.map((el) => el.getAttribute('href'))).toEqual([
        '/',
        '/runs',
        '/projects/alpha',
        '/assistant',
      ]);
      expect(links1[1]?.querySelector('[aria-label="1 running"]')).not.toBeNull();
      expect(links1[2]?.querySelector('[aria-label="Healthy"]')).not.toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const alphaLink = container.querySelector(
        'nav[aria-label="Primary navigation"] a[href="/projects/alpha"]',
      );
      expect(alphaLink?.querySelector('[aria-label="Failed"]')?.textContent).toContain('3');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps last good entries on failed or malformed response and drops invalid items', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              items: [
                { id: 'proj-ok', label: 'Good', href: '/projects/ok', icon: 'projects' },
                { id: 'proj-hash', label: 'Section', href: '#section', icon: 'tag' },
                { id: 'proj-ext', label: 'Evil', href: 'https://evil.example/x', icon: 'projects' },
                { id: 'proj-proto', label: 'Proto', href: '//evil.example/x', icon: 'projects' },
                { id: 'proj-js', label: 'JS', href: 'javascript:alert(1)', icon: 'projects' },
                { id: '', label: 'NoId', href: '/noid', icon: 'projects' },
                { id: 'no-icon', label: 'NoIcon', href: '/noicon' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(new Response('server error', { status: 500 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ bad: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const container = mount(
        <ThemeProvider defaultMode="light">
          <ServiceShell
            service={{ slug: 'af-agnt' }}
            nav={SAMPLE_NAV}
            session={SIGNED_IN}
            liveNav={{ url: '/api/live-nav', intervalMs: 500 }}
          >
            <p>body</p>
          </ServiceShell>
        </ThemeProvider>,
      );

      await act(async () => {
        await Promise.resolve();
      });

      const hrefs = () =>
        Array.from(container.querySelectorAll('nav[aria-label="Primary navigation"] a')).map((el) =>
          el.getAttribute('href'),
        );

      expect(hrefs()).toEqual(['/', '/runs', '/projects/ok', '#section', '/assistant']);

      // Minimum interval is 1000ms even when intervalMs=500
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(hrefs()).toEqual(['/', '/runs', '/projects/ok', '#section', '/assistant']);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(hrefs()).toEqual(['/', '/runs', '/projects/ok', '#section', '/assistant']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not request liveNav while the document is hidden or overlap in-flight requests', async () => {
    vi.useFakeTimers();
    try {
      let visibility: DocumentVisibilityState = 'hidden';
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => visibility,
      });

      let resolveFetch!: (res: Response) => void;
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      );
      vi.stubGlobal('fetch', fetchMock);

      mount(
        <ThemeProvider defaultMode="light">
          <ServiceShell
            service={{ slug: 'af-agnt' }}
            nav={SAMPLE_NAV}
            session={SIGNED_IN}
            liveNav={{ url: '/api/live-nav', intervalMs: 1000 }}
          >
            <p>body</p>
          </ServiceShell>
        </ThemeProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Become visible: next tick starts one request, and while pending it does not overlap
      visibility = 'visible';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveFetch(
          new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
      vi.useRealTimers();
    }
  });

  it('stops polling on unmount and does not poll when signed out', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);

      // Signed out: never fetches
      mount(
        <ThemeProvider defaultMode="light">
          <ServiceShell
            service={{ slug: 'af-agnt' }}
            nav={SAMPLE_NAV}
            session={null}
            liveNav={{ url: '/api/live-nav', intervalMs: 1000 }}
          >
            <p>body</p>
          </ServiceShell>
        </ThemeProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Signed in, then unmount: stops polling
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <ThemeProvider defaultMode="light">
            <ServiceShell
              service={{ slug: 'af-agnt' }}
              nav={SAMPLE_NAV}
              session={SIGNED_IN}
              liveNav={{ url: '/api/live-nav', intervalMs: 1000 }}
            >
              <p>body</p>
            </ServiceShell>
          </ThemeProvider>,
        );
      });

      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      act(() => {
        root.unmount();
      });
      container.remove();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
