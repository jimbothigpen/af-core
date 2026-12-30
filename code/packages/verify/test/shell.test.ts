import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, usage } from '../src/args.js';
import { main } from '../src/cli.js';
import {
  SHELL_REFERENCE,
  normalizeFontFamily,
  parseCookieFile,
  shellCheck,
  runShellReferenceCommand,
  type ComputedStyleSnapshot,
  type PlaywrightCoreModule,
  type ShellPageCapture,
  type ShellRoute,
  type ShellSidebarState,
  type ShellTheme,
  type ShellViewport,
} from '../src/shell.js';

const tempDirs: string[] = [];

/** The capture function the check last handed to the browser. */
let capturePage: ((viewport: ShellViewport) => ShellPageCapture) | undefined;

function makeTempDir(prefix: string): string {
  const base = process.env.AF_RUN_SCRATCH || '/tmp';
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function cloneCapture(capture: ShellPageCapture): ShellPageCapture {
  return JSON.parse(JSON.stringify(capture)) as ShellPageCapture;
}

type CaptureMutator = (
  capture: ShellPageCapture,
  ctx: {
    route: ShellRoute;
    viewport: ShellViewport;
    theme: ShellTheme;
    sidebar: ShellSidebarState;
  },
) => void;

function createMockPlaywright(
  mutator?: CaptureMutator,
  options?: {
    navCount?: number;
    capturedCookies?: Array<Record<string, unknown>>;
    launchError?: string;
  },
): PlaywrightCoreModule {
  return {
    chromium: {
      async launch() {
        if (options?.launchError) {
          throw new Error(options.launchError);
        }
        const createPage = () => {
          let currentRoute: ShellRoute = '/';
          let currentViewport: ShellViewport = 1440;
          let currentTheme: ShellTheme = 'light';
          let currentSidebar: ShellSidebarState = 'open';

          return {
            async setViewportSize(size: { width: number; height: number }) {
              currentViewport = size.width === 390 ? 390 : 1440;
            },
            async emulateMedia(media: { colorScheme: 'light' | 'dark' }) {
              currentTheme = media.colorScheme;
            },
            async goto(url: string) {
              const pathname = new URL(url).pathname;
              currentRoute = pathname === '/settings' ? '/settings' : '/';
              return { status: () => 200 };
            },
            async evaluate<T, Arg>(fn: (arg: Arg) => T, arg?: Arg): Promise<T> {
              // Detect sidebar state toggle calls vs capture calls
              if (arg && typeof arg === 'object' && 'sidebar' in (arg as Record<string, unknown>)) {
                currentSidebar = (arg as unknown as { sidebar: ShellSidebarState }).sidebar;
                return undefined as T;
              }
              if (typeof arg === 'string' && (arg === 'light' || arg === 'dark')) {
                currentTheme = arg as ShellTheme;
                return undefined as T;
              }
              const key = `${currentRoute}|${currentViewport}|${currentTheme}|${currentSidebar}`;
              const refSlot = SHELL_REFERENCE.slots[key];
              if (!refSlot) {
                throw new Error(`Missing reference slot for ${key}`);
              }
              const capture = cloneCapture(refSlot);
              if (currentRoute === '/settings' && !capture.settingsSections) {
                capture.settingsSections = ['Sign-in', 'Providers', 'Models'];
              }
              if (options?.navCount !== undefined && capture.navItems.length > 0) {
                const [first, second] = capture.navItems;
                capture.navItems = Array.from({ length: options.navCount }, (_, idx) => {
                  const item = JSON.parse(JSON.stringify(idx === 0 ? first : (second ?? first))) as NonNullable<typeof first>;
                  item.style.y = first!.style.y + idx * (first!.style.height + 4);
                  return item;
                });
              }
              if (mutator) {
                mutator(capture, {
                  route: currentRoute,
                  viewport: currentViewport,
                  theme: currentTheme,
                  sidebar: currentSidebar,
                });
              }
              if (typeof arg === 'number') capturePage = fn as unknown as typeof capturePage;
              return capture as unknown as T;
            },
            async screenshot(opts: { path: string }) {
              writeFileSync(opts.path, Buffer.from('PNG'));
              return Buffer.from('PNG');
            },
            async close() {},
          };
        };

        return {
          async newContext() {
            return {
              async addCookies(cookies) {
                if (options?.capturedCookies) {
                  options.capturedCookies.push(
                    ...(cookies as unknown as Array<Record<string, unknown>>),
                  );
                }
              },
              async newPage() {
                return createPage();
              },
              async close() {},
            };
          },
          async newPage() {
            return createPage();
          },
          async close() {},
        };
      },
    },
  };
}

/** Runs the capture of the check on a page that has a password field, with or without the side bar. */
function readSignInShown(viewport: ShellViewport, sideBar: boolean): boolean {
  const element = {
    tagName: 'DIV',
    children: [],
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 0, height: 0, left: 0, top: 0 }),
  };
  vi.stubGlobal('document', {
    querySelector: (selector: string) =>
      selector === 'input[type="password"]' || (sideBar && selector === 'aside') ? element : null,
    querySelectorAll: () => [],
  });
  vi.stubGlobal('getComputedStyle', () => ({}));
  try {
    return capturePage!(viewport).signInShown === true;
  } finally {
    vi.unstubAllGlobals();
  }
}

describe('shell check CLI args', () => {
  it('parses --checks shell, --cookie-file, and --shell-shot', () => {
    const { options, errors } = parseArgs([
      '--checks',
      'shell',
      '--url',
      'http://service.example.test',
      '--cookie-file',
      '/tmp/cookies.json',
      '--shell-shot',
      '/tmp/shots',
    ]);
    expect(errors).toEqual([]);
    expect([...options.checks]).toEqual(['shell']);
    expect(options.url).toBe('http://service.example.test');
    expect(options.cookieFile).toBe('/tmp/cookies.json');
    expect(options.shellShot).toBe('/tmp/shots');
  });

  it('documents shell, --cookie-file, and --shell-shot in usage', () => {
    const text = usage();
    expect(text).toContain('shell');
    expect(text).toContain('--cookie-file');
    expect(text).toContain('--shell-shot');
  });

  it('exits 2 when --only shell is passed without --url', async () => {
    const dir = makeTempDir('af-verify-shell-nourl-');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    const origErr = process.stderr.write.bind(process.stderr);
    const errOut: string[] = [];
    process.stderr.write = ((chunk: unknown) => {
      errOut.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const code = await main(['--only', 'shell', dir]);
      expect(code).toBe(2);
      expect(errOut.join('')).toContain('--url');
    } finally {
      process.stderr.write = origErr;
    }
  });

  it('fails clearly when playwright-core is not installed and --checks shell is requested', async () => {
    const dir = makeTempDir('af-verify-shell-nopw-');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      loadPlaywright: async () => {
        throw new Error("Cannot find package 'playwright-core'");
      },
    })({ cwd: dir, timeoutMs: 5000, verbose: false });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('playwright-core is not installed');
    expect(result.output).toContain('Cannot find package');
  });

  it('fails clearly when playwright-core browser launch fails', async () => {
    const dir = makeTempDir('af-verify-shell-nobrowser-');
    const pw = createMockPlaywright(undefined, { launchError: 'Executable does not exist' });
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pw,
    })({ cwd: dir, timeoutMs: 5000, verbose: false });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('browser');
  });
});

describe('shellCheck comparison against reference', () => {
  it('passes when the page equals the reference', async () => {
    const dir = makeTempDir('af-verify-shell-eq-');
    const pw = createMockPlaywright();
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pw,
    })({ cwd: dir, timeoutMs: 10000, verbose: false });
    expect(result.ok, result.output).toBe(true);
  });

  it('fails with the right line when fontSize differs', async () => {
    const dir = makeTempDir('af-verify-shell-font-');
    const pw = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/' && ctx.viewport === 1440 && ctx.theme === 'light' && ctx.sidebar === 'open') {
        const title = capture.elements['page-title'] as ComputedStyleSnapshot;
        title.fontSize = '24px';
      }
    });
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pw,
    })({ cwd: dir, timeoutMs: 10000, verbose: false });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('page-title');
    expect(result.output).toContain('fontSize');
    expect(result.output).toContain('20px');
    expect(result.output).toContain('24px');
  });

  it('fails with the right line when a service uses its own colour', async () => {
    const dir = makeTempDir('af-verify-shell-color-');
    const pw = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/' && ctx.viewport === 1440 && ctx.theme === 'light' && ctx.sidebar === 'open') {
        const sidebar = capture.elements['sidebar'] as ComputedStyleSnapshot;
        sidebar.backgroundColor = 'rgb(255, 0, 0)';
      }
    });
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pw,
    })({ cwd: dir, timeoutMs: 10000, verbose: false });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('sidebar');
    expect(result.output).toContain('backgroundColor');
    expect(result.output).toContain('rgb(243, 243, 238)');
    expect(result.output).toContain('rgb(255, 0, 0)');
  });

  it('fails with the right line when width differs', async () => {
    const dir = makeTempDir('af-verify-shell-width-');
    const pw = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/' && ctx.viewport === 1440 && ctx.theme === 'light' && ctx.sidebar === 'open') {
        const sidebar = capture.elements['sidebar'] as ComputedStyleSnapshot;
        sidebar.width = 280;
      }
    });
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pw,
    })({ cwd: dir, timeoutMs: 10000, verbose: false });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('sidebar');
    expect(result.output).toContain('width');
    expect(result.output).toContain('240');
    expect(result.output).toContain('280');
  });

  it('fails with the right line when a nav icon is missing', async () => {
    const dir = makeTempDir('af-verify-shell-icon-');
    const pw = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/' && ctx.viewport === 1440 && ctx.theme === 'light' && ctx.sidebar === 'open') {
        capture.navItems[0]!.hasIcon = false;
      }
    });
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pw,
    })({ cwd: dir, timeoutMs: 10000, verbose: false });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('sidebar-nav-item[0].icon');
    expect(result.output).toContain('present');
    expect(result.output).toContain('true');
    expect(result.output).toContain('false');
  });

  it('fails with the right line when an additional element is present', async () => {
    const dir = makeTempDir('af-verify-shell-extra-');
    const pw = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/' && ctx.viewport === 1440 && ctx.theme === 'light' && ctx.sidebar === 'open') {
        capture.additionalElements.push({ container: 'sidebar', tag: 'div.custom-banner' });
      }
    });
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pw,
    })({ cwd: dir, timeoutMs: 10000, verbose: false });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('sidebar > div.custom-banner');
    expect(result.output).toContain('element');
    expect(result.output).toContain('none');
    expect(result.output).toContain('div.custom-banner');
  });

  it('allows different number of menu entries', async () => {
    const dir = makeTempDir('af-verify-shell-navcount-');
    const pw = createMockPlaywright(undefined, { navCount: 5 });
    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pw,
    })({ cwd: dir, timeoutMs: 10000, verbose: false });
    expect(result.ok, result.output).toBe(true);
  });

  it('saves screenshots when --shell-shot is given and loads cookies from --cookie-file', async () => {
    const dir = makeTempDir('af-verify-shell-shot-');
    const shotDir = join(dir, 'shots');
    const cookieFile = join(dir, 'cookies.json');
    writeFileSync(cookieFile, JSON.stringify([{ name: 'af_session', value: 'tok-123' }]));
    const capturedCookies: Array<Record<string, unknown>> = [];
    const pw = createMockPlaywright(undefined, { capturedCookies });

    const result = await shellCheck({
      baseUrl: 'http://service.example.test',
      cookieFile,
      shotDir,
      playwright: pw,
    })({ cwd: dir, timeoutMs: 10000, verbose: false });

    expect(result.ok, result.output).toBe(true);
    expect(capturedCookies).toHaveLength(1);
    expect(capturedCookies[0]?.name).toBe('af_session');
    expect(existsSync(join(shotDir, 'home-1440-light-open.png'))).toBe(true);
    expect(existsSync(join(shotDir, 'home-1440-dark-collapsed.png'))).toBe(true);
    expect(existsSync(join(shotDir, 'settings-390-light-open.png'))).toBe(true);
    expect(existsSync(join(shotDir, 'settings-390-dark-collapsed.png'))).toBe(true);
  });

  it('ignores what follows the texts of a service: its name, its title and the number of phone entries', async () => {
    const pw = createMockPlaywright((capture, ctx) => {
      for (const name of ['sidebar-brand', 'sidebar-brand-name', 'mobile-brand', 'page-title']) {
        const style = capture.elements[name];
        if (style) style.width += 37;
      }
      capture.elements['page-frame']!.height += 500;
      if (ctx.viewport === 390) for (const item of capture.navItems) item.style.width -= 20;
    });
    const result = await shellCheck({ baseUrl: 'http://service.example.test', playwright: pw })({
      cwd: makeTempDir('af-verify-shell-text-'), timeoutMs: 10000, verbose: false,
    });
    expect(result.ok, result.output).toBe(true);
  });

  it('compares the active entry with an active one', async () => {
    const pw = createMockPlaywright((capture, ctx) => {
      if (ctx.route !== '/settings' || ctx.viewport !== 1440) return;
      const slot = SHELL_REFERENCE.slots[`/|1440|${ctx.theme}|${ctx.sidebar}`]!;
      capture.navItems[0] = JSON.parse(JSON.stringify(slot.navItems.find((item) => item.active)));
      if (ctx.theme === 'dark') capture.navItems[0]!.style.color = 'rgb(1, 2, 3)';
    });
    const result = await shellCheck({ baseUrl: 'http://service.example.test', playwright: pw })({
      cwd: makeTempDir('af-verify-shell-active-'), timeoutMs: 10000, verbose: false,
    });
    expect(result.output).toContain('[/settings 1440px dark open] sidebar-nav-item[0]: color');
    expect(result.output).not.toContain('1440px light');
  });

  it('fails with a plain reason when /settings shows the sign-in page', async () => {
    const pw = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/settings') capture.signInShown = true;
    });
    const result = await shellCheck({ baseUrl: 'http://service.example.test', playwright: pw })({
      cwd: makeTempDir('af-verify-shell-signin-'), timeoutMs: 10000, verbose: false,
    });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('--cookie-file');
  });

  it.each([
    { page: 'a side bar and a password form', sideBar: true, signIn: false },
    { page: 'a password field and no side bar', sideBar: false, signIn: true },
  ])('takes a /settings page with $page for the sign-in page: $signIn', async ({ sideBar, signIn }) => {
    const pw = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/settings') capture.signInShown = readSignInShown(ctx.viewport, sideBar);
    });
    const result = await shellCheck({ baseUrl: 'http://service.example.test', playwright: pw })({
      cwd: makeTempDir('af-verify-shell-password-'), timeoutMs: 10000, verbose: false,
    });
    expect(result.ok, result.output).toBe(!signIn);
    expect(result.detail?.includes('/settings shows the sign-in page') ?? false).toBe(signIn);
  });

  it('reads HttpOnly cookies from a cookie file written by curl', () => {
    const file = join(makeTempDir('af-verify-shell-jar-'), 'jar');
    writeFileSync(file, '# Netscape HTTP Cookie File\n\n#HttpOnly_service.example.test\tFALSE\t/\tFALSE\t0\taf_session\tabc\n');
    expect(parseCookieFile(file, 'http://service.example.test')).toEqual([
      { name: 'af_session', value: 'abc', domain: 'service.example.test', path: '/', secure: false },
    ]);
  });

  it('compares font families without the names a font loader adds', () => {
    expect(normalizeFontFamily('Montserrat, "Montserrat Fallback", Montserrat, ui-sans-serif')).toBe('Montserrat, ui-sans-serif');
    expect(normalizeFontFamily('__Montserrat_a1b2c3, __Montserrat_Fallback_a1b2c3, ui-sans-serif')).toBe('Montserrat, ui-sans-serif');
    expect(normalizeFontFamily('Inter, ui-sans-serif')).not.toBe('Montserrat, ui-sans-serif');
  });

  it('passes for the template reference and fails shell-ref check when template differs', async () => {
    const pwSame = createMockPlaywright();
    const codeSame = await runShellReferenceCommand(['--url', 'http://template.example.test'], {
      playwright: pwSame,
    });
    expect(codeSame).toBe(0);

    const pwDiff = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/' && ctx.viewport === 1440 && ctx.theme === 'light' && ctx.sidebar === 'open') {
        const title = capture.elements['page-title'] as ComputedStyleSnapshot;
        title.fontWeight = '700';
      }
    });
    const codeDiff = await runShellReferenceCommand(['--url', 'http://template.example.test'], {
      playwright: pwDiff,
    });
    expect(codeDiff).toBe(1);
    void readFileSync;
  });

  it('checks that /settings has the Providers and Models sections', async () => {
    const pwWithSections = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/settings') {
        capture.settingsSections = ['Sign-in', 'Providers', 'Models'];
      }
    });
    const okResult = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pwWithSections,
    })({ cwd: makeTempDir('af-verify-shell-sections-ok-'), timeoutMs: 10000, verbose: false });
    expect(okResult.ok, okResult.output).toBe(true);

    const pwMissingModels = createMockPlaywright((capture, ctx) => {
      if (ctx.route === '/settings') {
        capture.settingsSections = ['Sign-in', 'Providers'];
      }
    });
    const failResult = await shellCheck({
      baseUrl: 'http://service.example.test',
      playwright: pwMissingModels,
    })({ cwd: makeTempDir('af-verify-shell-sections-fail-'), timeoutMs: 10000, verbose: false });
    expect(failResult.ok).toBe(false);
    expect(failResult.output).toContain('Models');
  });
});
