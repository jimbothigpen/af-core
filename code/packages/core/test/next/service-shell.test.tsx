// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const { mockUsePathname } = vi.hoisted(() => ({
  mockUsePathname: vi.fn<() => string | null>(() => '/'),
}));

vi.mock('next/navigation.js', () => ({
  usePathname: mockUsePathname,
}));

import { ThemeProvider } from '../../src/ui/index.js';
import { ServiceShell } from '../../src/next/index.js';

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
  mockUsePathname.mockReset();
  mockUsePathname.mockReturnValue('/');
  vi.restoreAllMocks();
});

const SAMPLE_NAV = [
  { id: 'home', label: 'Home', href: '/', icon: 'H' },
  { id: 'runs', label: 'Runs', href: '/runs', icon: 'R' },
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
          health={{ version: '0.4.1' }}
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
  });

  it('falls back to service.slug when service.name is omitted', () => {
    const container = mount(
      <ThemeProvider defaultMode="light">
        <ServiceShell
          service={{ slug: 'af-agnt' }}
          nav={SAMPLE_NAV}
          session={null}
          health={null}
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
          health={null}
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
          health={null}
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
          health={null}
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
          health={null}
        >
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );

    expect(container.textContent).toContain('ada@example.test');
    expect(container.textContent).not.toContain('Signed in');
  });
});
