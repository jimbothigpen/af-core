import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import { main } from '../src/cli.js';
import { buildGalleryHtml, captureSuiteGallery } from '../src/gallery.js';
import { findUiViolations, uiCheck } from '../src/ui.js';

const roots: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-ui-'));
  roots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function write(dir: string, rel: string, body: string): void {
  mkdirSync(join(dir, rel, '..'), { recursive: true });
  writeFileSync(join(dir, rel), body);
}

const RUN_OPTIONS = { cwd: '.', timeoutMs: 60_000, verbose: false };

const VALID_LAYOUT = `
import { SuiteShell, ThemeProvider } from '@agent-fabric/core/ui';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <ThemeProvider>
          <SuiteShell
            service={{ slug: 'af-test', name: 'af-test', version: '0.1.0' }}
            nav={[{ id: 'home', label: 'Home', href: '/' }]}
            user={null}
          >
            {children}
          </SuiteShell>
        </ThemeProvider>
      </body>
    </html>
  );
}
`;

describe('af-verify uiCheck', () => {
  it('passes when root layout renders <SuiteShell and pages use core tokens', async () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dir,
      'src/app/page.tsx',
      `import { PageLayout, PageHeader } from '@agent-fabric/core/ui';
       export default function Home() {
         return <PageLayout className="bg-af-light-primary text-af-dark-primary"><PageHeader title="Home" /></PageLayout>;
       }\n`,
    );

    const result = await uiCheck(dir)(RUN_OPTIONS);
    expect(result.name).toBe('ui');
    expect(result.ok).toBe(true);
    expect(result.output).toBe('');
  });

  it.each([
    ['direct', `import { SuiteShell } from '@agent-fabric/core/ui';` , 'SuiteShell'],
    ['alias', `import { SuiteShell as Frame } from '@agent-fabric/core/ui';`, 'Frame'],
    ['namespace', `import * as Core from '@agent-fabric/core/ui';`, 'Core.SuiteShell'],
  ])('accepts a %s core shell import', (_name, imports, tag) => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', `${imports}
      export default function Layout() { return <${tag}>content</${tag}>; }`);
    expect(findUiViolations(dir)).toEqual([]);
  });

  it('follows an imported wrapper through a project path alias and re-export', () => {
    const dir = scratch();
    write(dir, 'tsconfig.json', JSON.stringify({ compilerOptions: {
      baseUrl: '.', paths: { '@/*': ['./src/*'] },
    } }));
    write(dir, 'src/app/layout.tsx', `import Frame from '@/components';
      export default function Layout() { return <Frame />; }`);
    write(dir, 'src/components/index.ts', `export { Frame as default } from './frame';`);
    write(dir, 'src/components/frame.tsx', `import { SuiteShell as Shell } from '@agent-fabric/core/ui';
      export const Frame = () => <Shell>content</Shell>;`);
    expect(findUiViolations(dir)).toEqual([]);
  });

  it('rejects an unrelated imported component named SuiteShell', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', `import { SuiteShell } from '../components/frame';
      export default function Layout() { return <SuiteShell />; }`);
    write(dir, 'src/components/frame.tsx', `export const SuiteShell = () => <main />;`);
    expect(findUiViolations(dir).map((finding) => finding.kind)).toContain('missing-suite-shell');
  });

  it('rejects shell text and unused shell-rendering components', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', `import { SuiteShell } from '@agent-fabric/core/ui';
      const Unused = () => <SuiteShell />;
      export default function Layout() { return <main>{'<SuiteShell />'}</main>; }`);
    expect(findUiViolations(dir).map((finding) => finding.kind)).toContain('missing-suite-shell');
  });

  it('terminates on cyclic wrapper imports without a core shell', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', `import { Frame } from '../components/frame';
      export default function Layout() { return <Frame />; }`);
    write(dir, 'src/components/frame.tsx', `import Layout from '../app/layout';
      export const Frame = () => <Layout />;`);
    expect(findUiViolations(dir).map((finding) => finding.kind)).toContain('missing-suite-shell');
  });

  it('fails when root layout is missing or does not render <SuiteShell', async () => {
    const emptyDir = scratch();
    const missing = await uiCheck(emptyDir)(RUN_OPTIONS);
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain('missing-suite-shell');

    const appDir = scratch();
    write(
      appDir,
      'app/layout.tsx',
      `// <SuiteShell> inside comment does not count
       export default function Layout({ children }: { children: React.ReactNode }) {
         return <html><body>{children}</body></html>;
       }\n`,
    );
    const noShell = await uiCheck(appDir)(RUN_OPTIONS);
    expect(noShell.ok).toBe(false);
    expect(noShell.output).toContain('app/layout.tsx');
    expect(noShell.output).toContain('missing-suite-shell');
  });

  it('fails on direct Sidebar import in src/app or src/components', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dir,
      'src/components/nav.tsx',
      `import { Sidebar, type NavItem } from '@agent-fabric/core/ui';
       export const items: NavItem[] = [];
       export function Nav() { return <Sidebar items={items} />; }\n`,
    );

    const findings = findUiViolations(dir);
    expect(findings.some((f) => f.kind === 'forbidden-sidebar-import' && f.severity === 'error')).toBe(true);
  });

  it('allows type-only SidebarProps import', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dir,
      'src/components/nav-types.ts',
      `import type { SidebarProps } from '@agent-fabric/core/ui';
       export type MyProps = Pick<SidebarProps, 'items'>;\n`,
    );

    expect(findUiViolations(dir)).toEqual([]);
  });

  it('fails when AppShell free slots are passed', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dir,
      'src/components/legacy.tsx',
      `import { AppShell } from '@agent-fabric/core/ui';
       export function Legacy({ children }: { children: React.ReactNode }) {
         return <AppShell items={[]} header="x" sidebarFooter={<span>f</span>}>{children}</AppShell>;
       }\n`,
    );

    const findings = findUiViolations(dir).filter((f) => f.kind === 'forbidden-appshell-slot');
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.message).join(' ')).toContain('header');
    expect(findings.map((f) => f.message).join(' ')).toContain('sidebarFooter');
  });

  it('fails when a custom AppChrome or Sidebar component is defined', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(dir, 'src/components/chrome.tsx', `export function AppChrome() { return <aside />; }\n`);
    write(dir, 'src/components/sidebar.tsx', `const Sidebar = () => <aside />;\nexport default Sidebar;\n`);

    const findings = findUiViolations(dir).filter((f) => f.kind === 'custom-chrome-component');
    expect(findings).toHaveLength(2);
  });

  it('warns on raw Tailwind colors and arbitrary sizes by default, and fails with strictUiTokens', async () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dir,
      'src/app/page.tsx',
      `export default function Page() {
         return <div className="bg-white bg-gray-100 text-slate-500 bg-[#123456] w-[320px] p-[12px] text-[13px]">hi</div>;
       }\n`,
    );

    const warnResult = await uiCheck(dir)(RUN_OPTIONS);
    expect(warnResult.ok).toBe(true);
    expect(warnResult.detail).toContain('token warning');
    expect(warnResult.output).toContain('raw-tailwind-color');
    expect(warnResult.output).toContain('arbitrary-size-class');

    const strictResult = await uiCheck(dir, { strictUiTokens: true })(RUN_OPTIONS);
    expect(strictResult.ok).toBe(false);
    expect(strictResult.detail).toContain('UI error');
  });

  it('recognizes --checks ui, --only ui, and --strict-ui-tokens in parseArgs', () => {
    const { options, errors } = parseArgs(['--checks', 'ui', '--strict-ui-tokens', './svc']);
    expect(errors).toEqual([]);
    expect(options.checks.has('ui')).toBe(true);
    expect(options.strictUiTokens).toBe(true);
  });

  it('runs ui check end-to-end via CLI --only ui', async () => {
    const dir = scratch();
    write(dir, 'package.json', JSON.stringify({ name: 'svc', version: '1.0.0' }));
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    expect(await main(['--only', 'ui', dir])).toBe(0);

    const bad = scratch();
    write(bad, 'package.json', JSON.stringify({ name: 'svc', version: '1.0.0' }));
    write(bad, 'src/app/layout.tsx', 'export default function L({ children }: any) { return children; }\n');
    expect(await main(['--only', 'ui', bad])).toBe(1);
  });
});

describe('Suite Chrome gallery', () => {
  it('buildGalleryHtml renders side-by-side 1440 and 390 viewports in light and dark themes', () => {
    const html = buildGalleryHtml([
      { route: '/', viewport: 1440, theme: 'light', imageSrc: 'home-1440-light.png' },
      { route: '/', viewport: 1440, theme: 'dark', imageSrc: 'home-1440-dark.png' },
      { route: '/', viewport: 390, theme: 'light', imageSrc: 'home-390-light.png' },
      { route: '/', viewport: 390, theme: 'dark', imageSrc: 'home-390-dark.png' },
    ]);

    expect(html).toContain('1440px');
    expect(html).toContain('390px');
    expect(html).toContain('light');
    expect(html).toContain('dark');
    expect(html).toContain('home-1440-light.png');
    expect(html).toContain('home-390-dark.png');
    expect(html).toContain('data-route="/"');
  });

  it('captureSuiteGallery fails gracefully when playwright is not installed', async () => {
    const dir = scratch();
    await expect(
      captureSuiteGallery({
        baseUrl: 'http://127.0.0.1:3000',
        outDir: join(dir, 'gallery'),
      }),
    ).rejects.toThrow(/playwright/i);
  });
});
