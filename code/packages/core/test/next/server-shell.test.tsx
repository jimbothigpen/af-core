import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceShell } from '../../src/next/server.js';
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
});
