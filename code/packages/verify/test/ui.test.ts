import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseArgs, usage } from '../src/args.js';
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

  it('allows type-only SidebarProps import and non-core Sidebar imports (e.g. lucide-react)', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dir,
      'src/components/nav-types.ts',
      `import type { SidebarProps } from '@agent-fabric/core/ui';
       export type MyProps = Pick<SidebarProps, 'items'>;\n`,
    );
    write(
      dir,
      'src/components/icons.tsx',
      `import { Sidebar } from 'lucide-react';
       export function PanelIcon() { return <Sidebar />; }\n`,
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

  it('fails when a custom AppChrome, Sidebar, or NavDrawer chrome component is defined', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(dir, 'src/components/chrome.tsx', `export function AppChrome() { return <aside />; }\n`);
    write(dir, 'src/components/sidebar.tsx', `const Sidebar = () => <aside />;\nexport default Sidebar;\n`);
    write(dir, 'src/components/drawer.tsx', `export function NavDrawer() { return <aside><nav>links</nav></aside>; }\n`);
    write(dir, 'src/components/domain-sidebar.tsx', `export function Sidebar() { return <div>Inspector</div>; }\n`);

    const findings = findUiViolations(dir).filter((f) => f.kind === 'custom-chrome-component');
    expect(findings).toHaveLength(3);
    expect(findings.map((f) => f.file).sort()).toEqual([
      'src/components/chrome.tsx',
      'src/components/drawer.tsx',
      'src/components/sidebar.tsx',
    ]);
  });

  it('allows content <aside> elements in page and feature components', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dir,
      'src/components/InboxClient.tsx',
      `export function InboxClient() {
         return <div><aside aria-label="Threads"><ul><li>Thread 1</li></ul></aside><main>Body</main></div>;
       }\n`,
    );
    write(
      dir,
      'src/app/research/page.tsx',
      `export default function ResearchPage() {
         return <div><section>Results</section><aside aria-label="Sources">Sources</aside></div>;
       }\n`,
    );

    const findings = findUiViolations(dir).filter((f) => f.kind === 'custom-chrome-component');
    expect(findings).toEqual([]);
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

  it('ignores non-CSS strings with Tailwind-like tokens and checks className, cn, and cx AST', () => {
    const dir = scratch();
    write(dir, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      dir,
      'src/app/page.tsx',
      `const example = 'bg-red-500 w-[320px]';
       const config = { color: 'text-slate-500', size: 'p-[12px]' };
       function cn(...args: Array<string | false>) { return args.filter(Boolean).join(' '); }
       function cx(...args: Array<string | false>) { return args.filter(Boolean).join(' '); }
       export default function Page() {
         const extra = cx('bg-blue-500');
         return (
           <div data-token="bg-red-500" className={cn('bg-af-light-primary', extra)}>
             <span>{example} {config.color}</span>
           </div>
         );
       }\n`,
    );

    const findings = findUiViolations(dir, { strictUiTokens: true });
    const tokenFindings = findings.filter(
      (f) => f.kind === 'raw-tailwind-color' || f.kind === 'arbitrary-size-class',
    );
    expect(tokenFindings).toHaveLength(1);
    expect(tokenFindings[0]?.message).toContain('bg-blue-500');
  });

  it('recognizes --checks ui, --only ui, and --strict-ui-tokens in parseArgs', () => {
    const { options, errors } = parseArgs(['--checks', 'ui', '--strict-ui-tokens', './svc']);
    expect(errors).toEqual([]);
    expect(options.checks.has('ui')).toBe(true);
    expect(options.strictUiTokens).toBe(true);
  });

  it('runs ui check end-to-end via CLI --only ui', async () => {
    const dir = scratch();
    writeStrictValidService(dir);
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

  it('enforces invalid-globals-css in default ui check and catches ring-offset raw Tailwind colors', async () => {
    const badCustom = scratch();
    write(badCustom, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      badCustom,
      'src/app/globals.css',
      `@import '@agent-fabric/core/styles.css';\n.custom { padding: 4px; }\n`,
    );

    const customResult = await uiCheck(badCustom)(RUN_OPTIONS);
    expect(customResult.ok).toBe(false);
    expect(customResult.output).toContain('invalid-globals-css');

    const missingImport = scratch();
    write(missingImport, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      missingImport,
      'src/app/globals.css',
      `@tailwind base;\n@tailwind components;\n@tailwind utilities;\n`,
    );

    const missingResult = await uiCheck(missingImport)(RUN_OPTIONS);
    expect(missingResult.ok).toBe(false);
    expect(missingResult.output).toContain('invalid-globals-css');

    const validAlias = scratch();
    write(validAlias, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      validAlias,
      'src/app/globals.css',
      `@import '@agent-fabric/core/styles';\n@tailwind base;\n@tailwind components;\n@tailwind utilities;\n`,
    );
    expect(findUiViolations(validAlias)).toEqual([]);

    const ringOffset = scratch();
    write(ringOffset, 'src/app/layout.tsx', VALID_LAYOUT);
    write(
      ringOffset,
      'src/app/page.tsx',
      `export default function Page() { return <button className="ring-offset-white dark:ring-offset-slate-900">x</button>; }\n`,
    );
    const ringFindings = findUiViolations(ringOffset, { strictUiTokens: true });
    expect(ringFindings.filter((f) => f.kind === 'raw-tailwind-color' && f.severity === 'error')).toHaveLength(2);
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

  it('gallery command creates all pictures for settings, assistant, users, and states at 1440 and 390 in light and dark', async () => {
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

    expect(DEFAULT_GALLERY_ROUTES).toEqual(['/settings', '/assistant', '/users', '/states']);

    const code = await runGalleryCommand(['--url', 'http://127.0.0.1:3000', '--out', outDir], {
      playwright: mockPlaywright,
    });
    expect(code).toBe(0);
    expect(visited).toHaveLength(16);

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
    const tokenFindings = findings.filter((f) => f.kind === 'css-global-override');
    expect(colorFindings.some((f) => f.message.includes('red'))).toBe(true);
    expect(colorFindings.some((f) => f.message.includes('blue'))).toBe(true);
    expect(tokenFindings.some((f) => f.message.includes('--af-x'))).toBe(true);
    expect(tokenFindings.some((f) => f.message.includes('--af-y'))).toBe(true);
  });
});

const STRICT_VALID_LAYOUT = `
import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';
import { ServiceShell } from '@agent-fabric/core/next';
import { ServiceDocument } from '@agent-fabric/core/next/document';

export const metadata = serviceMetadata('af-test', { description: 'Test service' });
export const viewport = serviceViewport();

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <ServiceDocument>
      <ServiceShell
        service={{ slug: 'af-test', name: 'af-test', version: '0.4.1' }}
        nav={[{ id: 'home', label: 'Home', href: '/' }]}
        session={null}
      >
        {children}
      </ServiceShell>
    </ServiceDocument>
  );
}
`;

const STRICT_VALID_TAILWIND = `
import { serviceTailwindConfig } from '@agent-fabric/core/tailwind';

export default serviceTailwindConfig({
  content: ['./src/**/*.{ts,tsx}'],
});
`;

const STRICT_VALID_CSS = `@import '@agent-fabric/core/styles.css';

@tailwind base;
@tailwind components;
@tailwind utilities;
`;

function writeStrictValidService(dir: string): void {
  write(dir, 'package.json', JSON.stringify({
    name: 'af-test',
    version: '0.4.1',
    dependencies: {
      '@agent-fabric/core': '^0.4.1',
      '@agent-fabric/models': '^0.4.0',
    },
    devDependencies: {
      '@agent-fabric/verify': '^0.4.1',
    },
  }));
  write(dir, 'tailwind.config.mjs', STRICT_VALID_TAILWIND);
  write(dir, 'src/app/globals.css', STRICT_VALID_CSS);
  write(dir, 'src/app/layout.tsx', STRICT_VALID_LAYOUT);
}

describe('af-verify --strict-ui and --report-unused', () => {
  it('parses --strict-ui and --report-unused and lists them in usage', () => {
    const { options, errors } = parseArgs(['--strict-ui', '--report-unused', './svc']);
    expect(errors).toEqual([]);
    expect((options as { strictUi?: boolean }).strictUi).toBe(true);
    expect((options as { reportUnused?: boolean }).reportUnused).toBe(true);
    expect(usage()).toContain('--strict-ui');
    expect(usage()).toContain('--report-unused');
  });

  it('passes --strict-ui on a fully compliant service', async () => {
    const dir = scratch();
    writeStrictValidService(dir);
    write(
      dir,
      'src/app/page.tsx',
      `import { pageMetadata } from '@agent-fabric/core/icons';
       import { PageLayout, PageHeader, Button } from '@agent-fabric/core/ui';
       export const metadata = pageMetadata('Home');
       export default function Home() {
         return <PageLayout><PageHeader title="Home" /><Button>Go</Button></PageLayout>;
       }\n`,
    );

    const res = await uiCheck(dir, { strictUi: true } as Parameters<typeof uiCheck>[1])(RUN_OPTIONS);
    expect(res.ok).toBe(true);
    expect(res.output).toBe('');
  });

  it('rule (1): rejects root layout without serviceMetadata or with own icons/manifest/themeColor under --strict-ui', () => {
    const noMeta = scratch();
    writeStrictValidService(noMeta);
    write(
      noMeta,
      'src/app/layout.tsx',
      `import { ServiceShell } from '@agent-fabric/core/next';
       import { ServiceDocument } from '@agent-fabric/core/next/document';
       export const metadata = { title: 'af-test', icons: { icon: '/icon.svg' }, manifest: '/manifest.json' };
       export const viewport = { themeColor: '#000000' };
       export default function RootLayout({ children }: { children: React.ReactNode }) {
         return <ServiceDocument><ServiceShell service={{ slug: 'af-test', name: 'af-test' }} nav={[]} session={null}>{children}</ServiceShell></ServiceDocument>;
       }\n`,
    );

    const findings = findUiViolations(noMeta, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const errors = findings.filter((f) => f.severity === 'error');
    expect(errors.some((f) => f.message.includes('serviceMetadata'))).toBe(true);
    expect(errors.some((f) => f.message.includes('icons'))).toBe(true);
    expect(errors.some((f) => f.message.includes('manifest'))).toBe(true);
    expect(errors.some((f) => f.message.includes('themeColor'))).toBe(true);
    expect(errors.every((f) => f.file === 'src/app/layout.tsx' && typeof f.line === 'number')).toBe(true);
  });

  it('rule (2): rejects direct SuiteShell usage under --strict-ui and recommends ServiceShell', () => {
    const dir = scratch();
    writeStrictValidService(dir);
    write(
      dir,
      'src/app/layout.tsx',
      `import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';
       import { ServiceDocument } from '@agent-fabric/core/next/document';
       import { SuiteShell } from '@agent-fabric/core/ui';
       export const metadata = serviceMetadata('af-test');
       export const viewport = serviceViewport();
       export default function RootLayout({ children }: { children: React.ReactNode }) {
         return <ServiceDocument><SuiteShell service={{ slug: 'af-test', name: 'af-test' }} nav={[]} user={null}>{children}</SuiteShell></ServiceDocument>;
       }\n`,
    );

    const findings = findUiViolations(dir, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const match = findings.find((f) => f.severity === 'error' && f.message.includes('ServiceShell'));
    expect(match).toBeDefined();
    expect(match?.file).toBe('src/app/layout.tsx');
    expect(match?.line).toBeGreaterThan(0);
  });

  it('rule (3): accepts SettingsPage with standardSettingsSections and rejects SettingsPage without it', () => {
    const good = scratch();
    writeStrictValidService(good);
    write(
      good,
      'src/components/settings-panel.tsx',
      `'use client';
       import { SettingsPage, standardSettingsSections } from '@agent-fabric/core/ui';
       export function SettingsPanel() {
         const sections = standardSettingsSections({ authentication: { localEnabled: true, oidcEnabled: false, isAdmin: true } });
         return <SettingsPage sections={sections} />;
       }\n`,
    );
    expect(findUiViolations(good, { strictUi: true } as Parameters<typeof findUiViolations>[1])).toEqual([]);

    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'src/components/settings-panel.tsx',
      `'use client';
       import { SettingsPage } from '@agent-fabric/core/ui';
       export function SettingsPanel() {
         return <SettingsPage sections={[]} />;
       }\n`,
    );
    const findings = findUiViolations(bad, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const match = findings.find((f) => f.severity === 'error' && f.message.includes('standardSettingsSections'));
    expect(match).toBeDefined();
    expect(match?.file).toBe('src/components/settings-panel.tsx');
    expect(match?.line).toBeGreaterThan(0);
  });

  it('rule (4): rejects lowercase imports from @agent-fabric/core/ui in files without use client', () => {
    const good = scratch();
    writeStrictValidService(good);
    write(
      good,
      'src/components/client-comp.tsx',
      `'use client';
       import { userLabel } from '@agent-fabric/core/ui';
       export function ClientComp() { return <span>{userLabel({ username: 'a' })}</span>; }\n`,
    );
    write(
      good,
      'src/app/page.tsx',
      `import { pageMetadata } from '@agent-fabric/core/icons';
       import { PageLayout, type PageLayoutProps } from '@agent-fabric/core/ui';
       export const metadata = pageMetadata('Home');
       export default function Page(_props: Partial<PageLayoutProps>) { return <PageLayout>ok</PageLayout>; }\n`,
    );
    expect(findUiViolations(good, { strictUi: true } as Parameters<typeof findUiViolations>[1])).toEqual([]);

    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'src/app/page.tsx',
      `import { userLabel } from '@agent-fabric/core/ui';
       export default function Page() { return <span>{userLabel({ username: 'a' })}</span>; }\n`,
    );
    const findings = findUiViolations(bad, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const match = findings.find((f) => f.severity === 'error' && f.message.includes('userLabel'));
    expect(match).toBeDefined();
    expect(match?.file).toBe('src/app/page.tsx');
    expect(match?.line).toBe(1);
  });

  it('rule (5): rejects raw form/table/dialog elements and window.confirm/alert under --strict-ui', () => {
    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'src/components/raw-ui.tsx',
      `'use client';
       export function RawUi() {
         const ok = () => window.confirm('sure?') || window.alert('hi');
         return (
           <div>
             <button type="button" onClick={ok}>Click</button>
             <input type="text" />
             <select><option>a</option></select>
             <textarea />
             <table><tbody /></table>
             <dialog />
           </div>
         );
       }\n`,
    );

    const findings = findUiViolations(bad, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const msgs = findings.filter((f) => f.severity === 'error').map((f) => f.message).join('\n');
    expect(msgs).toContain('Button');
    expect(msgs).toContain('Input');
    expect(msgs).toContain('Select');
    expect(msgs).toContain('Textarea');
    expect(msgs).toContain('DataTable');
    expect(msgs).toContain('Dialog');
    expect(msgs).toContain('ConfirmDialog');
  });

  it('rule (6): rejects unused exceptions and requires approvedBy when --strict-ui and --strict-adapters are both set', async () => {
    const dir = scratch();
    writeStrictValidService(dir);
    write(dir, 'src/app/page.tsx', `export default function Page() { return <div className="bg-white">hi</div>; }\n`);
    write(
      dir,
      'af-verify.json',
      JSON.stringify({
        ui: {
          exceptions: [
            { file: 'src/app/page.tsx', reason: 'Legacy migration' },
            { file: 'src/app/unused.tsx', reason: 'No longer exists' },
          ],
        },
      }),
    );

    const strictFindings = findUiViolations(dir, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    expect(strictFindings.some((f) => f.severity === 'error' && f.message.includes('src/app/unused.tsx'))).toBe(true);

    const bothFindings = findUiViolations(dir, {
      strictUi: true,
      strictAdapters: true,
    } as Parameters<typeof findUiViolations>[1]);
    expect(bothFindings.some((f) => f.severity === 'error' && f.message.includes('approvedBy'))).toBe(true);

    write(
      dir,
      'af-verify.json',
      JSON.stringify({
        ui: {
          exceptions: [
            { file: 'src/app/page.tsx', reason: 'Legacy migration', approvedBy: 'alice 2026-12-27' },
          ],
        },
      }),
    );
    const approvedFindings = findUiViolations(dir, {
      strictUi: true,
      strictAdapters: true,
    } as Parameters<typeof findUiViolations>[1]);
    expect(approvedFindings.filter((f) => f.severity === 'error')).toEqual([]);
  });

  it('rule (7): --report-unused prints unused core parts without failing', async () => {
    const dir = scratch();
    writeStrictValidService(dir);
    write(
      dir,
      'src/app/page.tsx',
      `import { pageMetadata } from '@agent-fabric/core/icons';
       import { LoginScreen } from '@agent-fabric/core/ui';
       export const metadata = pageMetadata('Home');
       export default function Page() { return <LoginScreen />; }\n`,
    );

    const out: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    let code = -1;
    try {
      code = await main(['--only', 'ui', '--strict-ui', '--report-unused', dir]);
    } finally {
      process.stdout.write = origWrite;
    }

    const stdout = out.join('');
    expect(code).toBe(0);
    expect(stdout).not.toContain('LoginScreen');
    expect(stdout).toContain('SettingsPage');
    expect(stdout).toContain('auth');
    expect(stdout).toContain('ops');
    expect(stdout).toContain('mcp');
    expect(stdout).toContain('db');
    expect(stdout).toContain('cache');
    expect(stdout).toContain('net');
    expect(stdout).toContain('ai');
  });

  it('rule (8): rejects tailwind.config.* that is not serviceTailwindConfig', () => {
    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'tailwind.config.mjs',
      `import { afPreset } from '@agent-fabric/core/tailwind';
       export default { content: ['./src/**/*.{ts,tsx}'], presets: [afPreset] };\n`,
    );

    const findings = findUiViolations(bad, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const match = findings.find((f) => f.severity === 'error' && f.message.includes('serviceTailwindConfig'));
    expect(match).toBeDefined();
    expect(match?.file).toBe('tailwind.config.mjs');
    expect(match?.line).toBeGreaterThan(0);
  });

  it('rule (9): rejects globals.css with more than core styles.css import and Tailwind directives', () => {
    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'src/app/globals.css',
      `@import '@agent-fabric/core/styles.css';\n@tailwind base;\n@tailwind components;\n@tailwind utilities;\n.custom { padding: 4px; }\n`,
    );

    const findings = findUiViolations(bad, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const match = findings.find((f) => f.severity === 'error' && f.file === 'src/app/globals.css');
    expect(match).toBeDefined();
    expect(match?.line).toBe(5);
  });

  it('rule (9): rejects renamed CSS imported by root layout (app.css)', () => {
    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'src/app/layout.tsx',
      `import './app.css';\n${STRICT_VALID_LAYOUT}`,
    );
    write(
      bad,
      'src/app/app.css',
      `@import '@agent-fabric/core/styles.css';\n@tailwind base;\n@tailwind components;\n@tailwind utilities;\n.custom { padding: 4px; }\n`,
    );

    const findings = findUiViolations(bad, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const match = findings.find((f) => f.severity === 'error' && f.file === 'src/app/app.css');
    expect(match).toBeDefined();
    expect(match?.line).toBe(5);
  });

  it('rule (10): rejects own html/body classes or ThemeProvider instead of ServiceDocument', () => {
    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'src/app/layout.tsx',
      `import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';
       import { ServiceShell } from '@agent-fabric/core/next';
       import { ThemeProvider } from '@agent-fabric/core/ui';
       export const metadata = serviceMetadata('af-test');
       export const viewport = serviceViewport();
       export default function RootLayout({ children }: { children: React.ReactNode }) {
         return (
           <html lang="en" className="my-html">
             <body className="my-body">
               <ThemeProvider defaultMode="dark">
                 <ServiceShell service={{ slug: 'af-test', name: 'af-test' }} nav={[]} session={null}>{children}</ServiceShell>
               </ThemeProvider>
             </body>
           </html>
         );
       }\n`,
    );

    const findings = findUiViolations(bad, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const match = findings.find((f) => f.severity === 'error' && f.message.includes('ServiceDocument'));
    expect(match).toBeDefined();
    expect(match?.file).toBe('src/app/layout.tsx');
  });

  it('rule (11): rejects max-width or side margins around whole content in a page or layout', () => {
    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'src/app/page.tsx',
      `export default function Page() {
         return <main className="mx-auto max-w-4xl"><div>Hello</div></main>;
       }\n`,
    );

    const findings = findUiViolations(bad, { strictUi: true } as Parameters<typeof findUiViolations>[1]);
    const match = findings.find((f) => f.severity === 'error' && f.message.includes('PageLayout'));
    expect(match).toBeDefined();
    expect(match?.file).toBe('src/app/page.tsx');
    expect(match?.line).toBe(2);
  });

  it('rule (12): warns when @agent-fabric/core, models, or verify is older than newest published minor version', () => {
    const oldPkg = scratch();
    writeStrictValidService(oldPkg);
    write(
      oldPkg,
      'package.json',
      JSON.stringify({
        name: 'af-test',
        version: '0.4.1',
        dependencies: {
          '@agent-fabric/core': '^0.3.2',
          '@agent-fabric/models': '~0.3.0',
        },
        devDependencies: {
          '@agent-fabric/verify': '^0.3.1',
        },
      }),
    );

    const findings = findUiViolations(oldPkg, {
      strictUi: true,
      publishedVersions: {
        '@agent-fabric/core': '0.4.1',
        '@agent-fabric/models': '0.4.0',
        '@agent-fabric/verify': '0.4.1',
      },
    } as Parameters<typeof findUiViolations>[1]);
    const warnings = findings.filter((f) => f.severity === 'warning' && f.file === 'package.json');
    expect(warnings).toHaveLength(3);
  });

  it('rejects custom metadata.title, generateMetadata title, serviceMetadata title option, and <title> tags', () => {
    const customPageMeta = scratch();
    writeStrictValidService(customPageMeta);
    write(
      customPageMeta,
      'src/app/settings/page.tsx',
      `import { PageLayout, PageHeader } from '@agent-fabric/core/ui';
       export const metadata = { title: 'Custom Settings - Tagline' };
       export default function Settings() {
         return <PageLayout><PageHeader title="Settings" /></PageLayout>;
       }\n`,
    );
    const pageMetaFindings = findUiViolations(customPageMeta);
    expect(
      pageMetaFindings.some(
        (f) => f.severity === 'error' && f.file === 'src/app/settings/page.tsx' && f.message.includes('title'),
      ),
    ).toBe(true);

    const customGenMeta = scratch();
    writeStrictValidService(customGenMeta);
    write(
      customGenMeta,
      'src/app/users/page.tsx',
      `export async function generateMetadata() { return { title: 'Users -- Tagline' }; }
       export default function Users() { return <div />; }\n`,
    );
    const genMetaFindings = findUiViolations(customGenMeta);
    expect(
      genMetaFindings.some(
        (f) => f.severity === 'error' && f.file === 'src/app/users/page.tsx' && f.message.includes('title'),
      ),
    ).toBe(true);

    const customServiceMetaOpt = scratch();
    writeStrictValidService(customServiceMetaOpt);
    write(
      customServiceMetaOpt,
      'src/app/layout.tsx',
      `import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';
       import { ServiceShell } from '@agent-fabric/core/next';
       import { ServiceDocument } from '@agent-fabric/core/next/document';
       export const metadata = serviceMetadata('af-test', { title: 'af-test -- Custom Tagline' });
       export const viewport = serviceViewport();
       export default function RootLayout({ children }: { children: React.ReactNode }) {
         return <ServiceDocument><ServiceShell service={{ slug: 'af-test', name: 'af-test' }} nav={[]} session={null}>{children}</ServiceShell></ServiceDocument>;
       }\n`,
    );
    const optFindings = findUiViolations(customServiceMetaOpt);
    expect(
      optFindings.some(
        (f) => f.severity === 'error' && f.file === 'src/app/layout.tsx' && f.message.includes('title'),
      ),
    ).toBe(true);

    const rawTitleTag = scratch();
    writeStrictValidService(rawTitleTag);
    write(
      rawTitleTag,
      'src/components/head-title.tsx',
      `export function HeadTitle() { return <title>Custom Title</title>; }\n`,
    );
    const tagFindings = findUiViolations(rawTitleTag);
    expect(
      tagFindings.some(
        (f) => f.severity === 'error' && f.file === 'src/components/head-title.tsx' && f.message.includes('<title>'),
      ),
    ).toBe(true);

    const validSubPage = scratch();
    writeStrictValidService(validSubPage);
    write(
      validSubPage,
      'src/app/settings/page.tsx',
      `import { pageMetadata } from '@agent-fabric/core/icons';
       import { PageLayout, PageHeader } from '@agent-fabric/core/ui';
       export const metadata = pageMetadata('Settings');
       export default function Settings() {
         return <PageLayout><PageHeader title="Settings" /></PageLayout>;
       }\n`,
    );
    const validFindings = findUiViolations(validSubPage, { strictUi: true });
    expect(validFindings.filter((f) => f.severity === 'error')).toHaveLength(0);
  });

  it('accepts pageMetadata with a service on the root page but rejects a manual title.absolute', () => {
    const rootPage = (metadata: string) =>
      `import { pageMetadata } from '@agent-fabric/core/icons';
       import { PageLayout, PageHeader } from '@agent-fabric/core/ui';
       export const metadata = ${metadata};
       export default function Home() {
         return <PageLayout><PageHeader title="Wiki" /></PageLayout>;
       }\n`;
    const titleErrors = (metadata: string) => {
      const dir = scratch();
      writeStrictValidService(dir);
      write(dir, 'src/app/page.tsx', rootPage(metadata));
      return findUiViolations(dir, { strictUi: true }).filter((f) => f.severity === 'error');
    };

    expect(titleErrors("pageMetadata('Wiki', { service: 'af-wiki' })")).toEqual([]);

    for (const manual of [
      "{ title: { absolute: 'Wiki - af-wiki' } }",
      "{ ...pageMetadata('Wiki'), title: { absolute: 'Wiki - af-wiki' } }",
    ]) {
      expect(titleErrors(manual).map((f) => [f.kind, f.file])).toEqual([
        ['custom-page-title', 'src/app/page.tsx'],
      ]);
    }
  });

  it('rejects filtering standardSettingsSections(...) under --strict-ui', () => {
    const dir = scratch();
    writeStrictValidService(dir);
    write(
      dir,
      'src/components/settings-panel.tsx',
      `'use client';
       import { SettingsPage, standardSettingsSections } from '@agent-fabric/core/ui';
       export function SettingsPanel() {
         const sections = standardSettingsSections({
           authentication: { localEnabled: true, oidcEnabled: false, isAdmin: true },
         }).filter((s) => s.id !== 'general');
         return <SettingsPage sections={sections} />;
       }\n`,
    );

    const findings = findUiViolations(dir, { strictUi: true });
    expect(
      findings.some(
        (f) => f.severity === 'error' && f.file === 'src/components/settings-panel.tsx' && f.message.includes('filter'),
      ),
    ).toBe(true);
  });

  it('rejects replacing render() on standardSettingsSections(...) under --strict-ui', () => {
    const dir = scratch();
    writeStrictValidService(dir);
    write(
      dir,
      'src/components/settings-panel.tsx',
      `'use client';
       import { SettingsPage, standardSettingsSections } from '@agent-fabric/core/ui';
       export function SettingsPanel() {
         const sections = standardSettingsSections({
           authentication: { localEnabled: true, oidcEnabled: false, isAdmin: true },
         }).map((s) => ({ ...s, render: () => <div>custom</div> }));
         return <SettingsPage sections={sections} />;
       }\n`,
    );

    const findings = findUiViolations(dir, { strictUi: true });
    expect(
      findings.some(
        (f) => f.severity === 'error' && f.file === 'src/components/settings-panel.tsx' && f.message.includes('render'),
      ),
    ).toBe(true);
  });

  it('rejects standardSettingsSections own: [...] without an approved exception and passes with one', () => {
    const dir = scratch();
    writeStrictValidService(dir);
    write(
      dir,
      'src/components/settings-panel.tsx',
      `'use client';
       import { SettingsPage, standardSettingsSections } from '@agent-fabric/core/ui';
       export function SettingsPanel() {
         const sections = standardSettingsSections({
           authentication: { localEnabled: true, oidcEnabled: false, isAdmin: true },
           own: [{ id: 'custom', title: 'Custom', render: () => <div>custom</div> }],
         });
         return <SettingsPage sections={sections} />;
       }\n`,
    );

    const noExcFindings = findUiViolations(dir, { strictUi: true });
    expect(
      noExcFindings.some(
        (f) => f.severity === 'error' && f.file === 'src/components/settings-panel.tsx' && f.message.includes('own'),
      ),
    ).toBe(true);

    write(
      dir,
      'af-verify.json',
      JSON.stringify({
        ui: {
          exceptions: [
            { file: 'src/components/settings-panel.tsx', reason: 'Service-specific section' },
          ],
        },
      }),
    );
    const unapprovedFindings = findUiViolations(dir, { strictUi: true });
    expect(
      unapprovedFindings.some(
        (f) => f.severity === 'error' && f.file === 'src/components/settings-panel.tsx' && f.message.includes('approvedBy'),
      ),
    ).toBe(true);

    write(
      dir,
      'af-verify.json',
      JSON.stringify({
        ui: {
          exceptions: [
            {
              file: 'src/components/settings-panel.tsx',
              reason: 'Service-specific section',
              approvedBy: 'alice 2026-12-30',
            },
          ],
        },
      }),
    );
    const approvedFindings = findUiViolations(dir, { strictUi: true });
    expect(approvedFindings.filter((f) => f.severity === 'error')).toEqual([]);
  });

  it('rejects app/settings/page.tsx without pageMetadata(...) and passes with pageMetadata("Settings")', () => {
    const bad = scratch();
    writeStrictValidService(bad);
    write(
      bad,
      'app/settings/page.tsx',
      `import { PageLayout, PageHeader } from '@agent-fabric/core/ui';
       export default function Settings() {
         return <PageLayout><PageHeader title="Settings" /></PageLayout>;
       }\n`,
    );

    const badFindings = findUiViolations(bad, { strictUi: true });
    expect(
      badFindings.some(
        (f) => f.severity === 'error' && f.file === 'app/settings/page.tsx' && f.message.includes('pageMetadata'),
      ),
    ).toBe(true);

    const good = scratch();
    writeStrictValidService(good);
    write(
      good,
      'app/settings/page.tsx',
      `import { pageMetadata } from '@agent-fabric/core/icons';
       import { PageLayout, PageHeader } from '@agent-fabric/core/ui';
       export const metadata = pageMetadata('Settings');
       export default function Settings() {
         return <PageLayout><PageHeader title="Settings" /></PageLayout>;
       }\n`,
    );

    const goodFindings = findUiViolations(good, { strictUi: true });
    expect(goodFindings.filter((f) => f.severity === 'error')).toEqual([]);

    const rootPage = scratch();
    writeStrictValidService(rootPage);
    write(
      rootPage,
      'src/app/page.tsx',
      `import { PageLayout, PageHeader } from '@agent-fabric/core/ui';
       export default function Home() {
         return <PageLayout><PageHeader title="Home" /></PageLayout>;
       }\n`,
    );
    const rootFindings = findUiViolations(rootPage, { strictUi: true });
    expect(rootFindings.filter((f) => f.severity === 'error')).toEqual([]);
  });
});
