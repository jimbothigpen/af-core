// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { useTheme } from '../../src/ui/index.js';
import { ServiceDocument } from '../../src/next/document.js';

const packageRoot = resolve(import.meta.dirname, '../..');
const mounted: { root: Root; container: HTMLDivElement }[] = [];

function ThemeProbe() {
  const { mode, resolved, setMode } = useTheme();
  return (
    <div>
      <span data-testid="mode">{mode}</span>
      <span data-testid="resolved">{resolved}</span>
      <button type="button" onClick={() => setMode('dark')}>
        dark
      </button>
    </div>
  );
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  document.documentElement.classList.remove('dark');
  vi.restoreAllMocks();
});

describe('@agent-fabric/core/next/document ServiceDocument', () => {
  it('is server-safe (no "use client" directive in source)', () => {
    const source = readFileSync(join(packageRoot, 'src/next/document.tsx'), 'utf8');
    expect(source).not.toMatch(/['"]use client['"]/);
  });

  it('renders html with fontClassName, body with fixed font-sans class, and children', () => {
    const html = renderToStaticMarkup(
      <ServiceDocument fontClassName="montserrat-var">
        <main>hello service</main>
      </ServiceDocument>,
    );

    expect(html).toContain('<html lang="en" class="montserrat-var">');
    expect(html).toContain('<body class="font-sans">');
    expect(html).toContain('<main>hello service</main>');
  });

  it('renders body with fixed font-sans class even when fontClassName is omitted', () => {
    const html = renderToStaticMarkup(
      <ServiceDocument>
        <div>content</div>
      </ServiceDocument>,
    );

    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<body class="font-sans">');
  });

  it('provides ThemeProvider defaulting to system and persisting user choice', () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-color-scheme: dark)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    // Render ThemeProbe inside ServiceDocument's ThemeProvider by inspecting the element tree
    const docElement = ServiceDocument({
      fontClassName: 'montserrat-var',
      children: <ThemeProbe />,
    }) as React.ReactElement<{ children: React.ReactElement<{ children: React.ReactElement }> }>;
    const bodyElement = docElement.props.children;
    const themeProviderElement = bodyElement.props.children;

    act(() => {
      root.render(themeProviderElement);
    });

    expect(container.querySelector('[data-testid="mode"]')?.textContent).toBe('system');
    expect(container.querySelector('[data-testid="resolved"]')?.textContent).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');

    const button = container.querySelector('button')!;
    act(() => {
      button.click();
    });

    expect(container.querySelector('[data-testid="mode"]')?.textContent).toBe('dark');
    expect(window.localStorage.getItem('af-theme')).toBe('dark');
  });

  it('mounts Toaster once inside ThemeProvider', () => {
    const docElement = ServiceDocument({
      children: <main>hello</main>,
    }) as React.ReactElement<{
      children: React.ReactElement<{
        children: React.ReactElement<{ children: React.ReactNode }>;
      }>;
    }>;
    const bodyElement = docElement.props.children;
    const themeProviderElement = bodyElement.props.children;
    const providerChildren = Array.isArray(themeProviderElement.props.children)
      ? themeProviderElement.props.children
      : [themeProviderElement.props.children];

    const toasterElements = providerChildren.filter((child): child is React.ReactElement => {
      if (!child || typeof child !== 'object' || !('type' in child)) return false;
      const type = (child as React.ReactElement).type;
      return typeof type === 'function' && (type.name === 'Toaster' || (type as { displayName?: string }).displayName === 'Toaster');
    });

    expect(toasterElements).toHaveLength(1);
  });
});
