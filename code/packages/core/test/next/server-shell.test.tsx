import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ServiceShell,
  type ServiceShellLiveNav,
  type ServiceShellNavBadge,
  type ServiceShellNavItem,
} from '../../src/next/server.js';
import { ThemeProvider } from '../../src/ui/index.js';

vi.mock('next/navigation.js', () => ({ usePathname: () => '/' }));

afterEach(() => vi.unstubAllEnvs());

describe('@agent-fabric/core/next in a server component', () => {
  it('is what the react-server condition of ./next resolves to', () => {
    const pkg = JSON.parse(readFileSync(join(resolve(import.meta.dirname, '../..'), 'package.json'), 'utf8')) as {
      exports: Record<string, Record<string, unknown>>;
    };
    expect(pkg.exports['./next']?.['react-server']).toMatchObject({ default: './dist/next/server.js' });
  });

  it('shows the version resolveVersion() reports, over one a service passes', () => {
    vi.stubEnv('SERVICE_VERSION', '9.8.7');
    for (const service of [{ slug: 'af-x' }, { slug: 'af-x', version: '1.1.1' }]) {
      const html = renderToStaticMarkup(
        <ThemeProvider defaultMode="light">
          <ServiceShell service={service} nav={[]} session={null}>
            <p>body</p>
          </ServiceShell>
        </ThemeProvider>,
      );
      expect(html).toContain('v9.8.7');
      expect(html).not.toContain('v1.1.1');
    }
  });

  it('accepts badge and liveNav plain-data props from a server component', () => {
    const badge: ServiceShellNavBadge = { tone: 'active', label: '1 running', count: 1 };
    const nav: ServiceShellNavItem[] = [
      { id: 'runs', label: 'Runs', href: '/runs', icon: 'runs', badge },
    ];
    const liveNav: ServiceShellLiveNav = { url: '/api/live-nav', intervalMs: 5000 };

    const html = renderToStaticMarkup(
      <ThemeProvider defaultMode="light">
        <ServiceShell service={{ slug: 'af-x' }} nav={nav} session={null} liveNav={liveNav}>
          <p>body</p>
        </ServiceShell>
      </ThemeProvider>,
    );
    expect(html).toContain('1 running');
  });
});
