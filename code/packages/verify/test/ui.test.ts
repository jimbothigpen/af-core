import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import { main } from '../src/cli.js';
import { buildGalleryHtml, captureSuiteGallery, DEFAULT_GALLERY_ROUTES, runGalleryCommand } from '../src/gallery.js';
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

  it('reports own colours and global style overrides in CSS files', async () => {
    const clean = scratch();
    write(clean, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      clean,
      'src/app/globals.css',
      `/* :root { --af-surface: #112233; } */\n@import '@agent-fabric/core/styles.css';\n@tailwind base;\n@tailwind components;\n@tailwind utilities;\n`,
    );
    expect(findUiViolations(clean)).toEqual([]);

    const dirty = scratch();
    write(dirty, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dirty,
      'src/app/globals.css',
      [
        `:root { --af-surface: #112233; }`,
        `body { background-color: rgb(10, 20, 30); }`,
        `.banner { color: #abcdef; }`,
        `.chip { @apply bg-white; }`,
      ].join('\n') + '\n',
    );

    const findings = findUiViolations(dirty);
    expect(findings.some((f) => f.file === 'src/app/globals.css' && f.kind === 'css-global-override')).toBe(true);
    expect(findings.some((f) => f.file === 'src/app/globals.css' && f.kind === 'css-own-color')).toBe(true);
    expect(findings.some((f) => f.file === 'src/app/globals.css' && f.kind === 'raw-tailwind-color')).toBe(true);

    const strictResult = await uiCheck(dirty, { strictUiTokens: true })(RUN_OPTIONS);
    expect(strictResult.ok).toBe(false);
    expect(strictResult.output).toContain('src/app/globals.css');
  });

  it('accepts allowed exceptions with a reason in af-verify.json and rejects ones without a reason', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(dir, 'src/app/globals.css', `:root { --af-surface: #112233; }\n`);
    write(dir, 'src/styles/extra.css', `.badge { color: #ff00aa; }\n`);
    write(
      dir,
      'af-verify.json',
      JSON.stringify({
        ui: {
          exceptions: [
            { file: 'src/app/globals.css', reason: 'Legacy brand surface override during migration' },
            { file: 'src/styles/extra.css', reason: '   ' },
          ],
        },
      }),
    );

    const findings = findUiViolations(dir);
    expect(findings.some((f) => f.file === 'src/app/globals.css')).toBe(false);
    expect(findings.some((f) => f.file === 'src/styles/extra.css' && f.kind === 'css-own-color')).toBe(true);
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

  it('gallery command creates all pictures for settings, users, and states at 1440 and 390 in light and dark', async () => {
    const dir = scratch();
    const outDir = join(dir, 'gallery-out');
    const visited: Array<{ url: string; width: number; theme: string }> = [];

    const mockPlaywright = {
      chromium: {
        async launch() {
          return {
            async newPage() {
              let width = 0;
              let currentUrl = '';
              let currentTheme = '';
              return {
                async setViewportSize(size: { width: number; height: number }) {
                  width = size.width;
                },
                async emulateMedia(opts: { colorScheme: 'light' | 'dark' }) {
                  currentTheme = opts.colorScheme;
                },
                async goto(url: string) {
                  currentUrl = url;
                },
                async evaluate() {
                  return undefined as never;
                },
                async screenshot(opts: { path: string }) {
                  visited.push({ url: currentUrl, width, theme: currentTheme });
                  writeFileSync(opts.path, Buffer.from('PNG'));
                  return Buffer.from('PNG');
                },
                async close() {},
              };
            },
            async close() {},
          };
        },
      },
    };

    expect(DEFAULT_GALLERY_ROUTES).toEqual(['/settings', '/users', '/states']);

    const code = await runGalleryCommand(['--url', 'http://127.0.0.1:3000', '--out', outDir], {
      playwright: mockPlaywright,
    });
    expect(code).toBe(0);
    expect(visited).toHaveLength(12);

    const expectedFiles = [
      'settings-1440-light.png',
      'settings-1440-dark.png',
      'settings-390-light.png',
      'settings-390-dark.png',
      'users-1440-light.png',
      'users-1440-dark.png',
      'users-390-light.png',
      'users-390-dark.png',
      'states-1440-light.png',
      'states-1440-dark.png',
      'states-390-light.png',
      'states-390-dark.png',
    ];
    for (const file of expectedFiles) {
      expect(existsSync(join(outDir, file))).toBe(true);
    }

    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    expect(html).toContain('data-route="/settings"');
    expect(html).toContain('data-route="/users"');
    expect(html).toContain('data-route="/states"');
    for (const file of expectedFiles) {
      expect(html).toContain(file);
    }
  });

  it('rejects HTTP >= 400 pages and invalid --viewports in gallery, and exposes gallery on built dist/cli.js', async () => {
    const outDir = join(scratch(), 'gallery-404');
    const code = await runGalleryCommand(
      ['--url', 'http://127.0.0.1:3000', '--viewports', 'abc', '--out', outDir],
    );
    expect(code).toBe(2);

    await expect(
      runGalleryCommand(['--url', 'http://127.0.0.1:3000', '--out', outDir], {
        playwright: {
          chromium: {
            launch: async () => ({
              newPage: async () => ({
                setViewportSize: async () => {},
                emulateMedia: async () => {},
                goto: async () => ({ status: () => 404 }),
                evaluate: async () => undefined as never,
                screenshot: async () => Buffer.alloc(0),
                close: async () => {},
              }),
              close: async () => {},
            }),
          },
        },
      }),
    ).rejects.toThrow(/HTTP 404/);

    const { execFileSync } = await import('node:child_process');
    const { resolve } = await import('node:path');
    const cliPath = resolve(import.meta.dirname, '..', 'dist', 'cli.js');
    if (existsSync(cliPath)) {
      const helpOut = execFileSync(process.execPath, [cliPath, 'gallery', '--help'], {
        encoding: 'utf8',
      });
      expect(helpOut).toContain('af-verify gallery');
    }
  });

  it('scans CSS per declaration, ignores url(#...) and rgb(var(--af-x)), flags multiline/named colors and missing exception reasons', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'src/app'), { recursive: true });
    writeFileSync(
      join(dir, 'src/app/layout.tsx'),
      `import { SuiteShell } from '@agent-fabric/core/ui';
       export default function Layout({ children }: { children: React.ReactNode }) {
         return <SuiteShell service={{ slug: 'x', name: 'x' }} nav={[]} user={null}>{children}</SuiteShell>;
       }`,
    );
    writeFileSync(
      join(dir, 'src/app/globals.css'),
      `.ok {
         fill: url(#fade);
         color: rgb(var(--af-x));
       }
       .bad {
         background: linear-gradient(
           #fff,
           transparent
         );
         color: red;
       }`,
    );
    writeFileSync(
      join(dir, 'af-verify.json'),
      JSON.stringify({ ui: { exceptions: [{ file: 'src/app/other.css' }] } }),
    );

    const findings = findUiViolations(dir);
    const configErrs = findings.filter((f) => f.kind === 'invalid-config');
    expect(configErrs).toHaveLength(1);
    expect(configErrs[0]?.message).toContain('reason');

    const colorFindings = findings.filter((f) => f.kind === 'css-own-color');
    expect(colorFindings.map((f) => f.message).join('\n')).not.toContain('#fade');
    expect(colorFindings.map((f) => f.message).join('\n')).not.toContain('var(--af-x)');
    expect(colorFindings.some((f) => f.message.includes('#fff'))).toBe(true);
    expect(colorFindings.some((f) => f.message.includes('red'))).toBe(true);
  });

  it('scans CSS declarations inside nested @media, @layer, and multi-level blocks', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'src/app'), { recursive: true });
    writeFileSync(
      join(dir, 'src/app/layout.tsx'),
      `import { SuiteShell } from '@agent-fabric/core/ui';
       export default function Layout({ children }: { children: React.ReactNode }) {
         return <SuiteShell service={{ slug: 'x', name: 'x' }} nav={[]} user={null}>{children}</SuiteShell>;
       }`,
    );
    writeFileSync(
      join(dir, 'src/app/globals.css'),
      `@media (min-width: 1px) {
         .a { color: red; }
       }
       @layer components {
         .b { --af-x: 1px; }
       }
       @layer utilities {
         @media (min-width: 2px) {
           .c { --af-y: 2px; color: blue; }
         }
       }`,
    );

    const findings = findUiViolations(dir);
    const colorFindings = findings.filter((f) => f.kind === 'css-own-color');
    const tokenFindings = findings.filter((f) => f.kind === 'css-af-token-override');
    expect(colorFindings.some((f) => f.message.includes('red'))).toBe(true);
    expect(colorFindings.some((f) => f.message.includes('blue'))).toBe(true);
    expect(tokenFindings.some((f) => f.message.includes('--af-x'))).toBe(true);
    expect(tokenFindings.some((f) => f.message.includes('--af-y'))).toBe(true);
  });
});
