/**
 * Suite Chrome visual gallery builder and optional Playwright screenshot runner.
 *
 * `buildGalleryHtml(entries)` generates a self-contained side-by-side HTML report
 * comparing `1440` (desktop) and `390` (mobile) viewports across `light` and
 * `dark` themes. `captureSuiteGallery(options)` lazily imports `playwright` at
 * runtime without requiring `playwright` in `package.json`.
 */

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type GalleryTheme = 'light' | 'dark';
export type GalleryViewport = 1440 | 390 | number;

export const DEFAULT_GALLERY_ROUTES = ['/settings', '/users', '/states'] as const;
export const DEFAULT_GALLERY_VIEWPORTS = [1440, 390] as const;
export const DEFAULT_GALLERY_THEMES: readonly GalleryTheme[] = ['light', 'dark'];

export interface GalleryEntry {
  route: string;
  viewport: GalleryViewport;
  theme: GalleryTheme;
  /** Relative file path or data URI for the captured screenshot. */
  imageSrc: string;
  height?: number;
  alt?: string;
}

export interface BuildGalleryHtmlOptions {
  title?: string;
}

export interface CaptureSuiteGalleryOptions {
  baseUrl: string;
  routes?: readonly string[];
  outDir: string;
  viewports?: readonly number[];
  themes?: readonly GalleryTheme[];
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
  /** Optional Playwright module override (used by tests); defaults to lazy `import('playwright')`. */
  playwright?: PlaywrightModule;
}

export interface CaptureSuiteGalleryResult {
  outDir: string;
  htmlPath: string;
  entries: GalleryEntry[];
}

const STANDARD_SLOTS: ReadonlyArray<{ viewport: number; theme: GalleryTheme }> = [
  { viewport: 1440, theme: 'light' },
  { viewport: 1440, theme: 'dark' },
  { viewport: 390, theme: 'light' },
  { viewport: 390, theme: 'dark' },
];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderSlotCard(
  route: string,
  viewport: number,
  theme: GalleryTheme,
  entry: GalleryEntry | undefined,
): string {
  const slotTitle = `${viewport}px · ${theme}`;
  if (!entry) {
    return [
      `<div class="slot slot-missing" data-viewport="${viewport}" data-theme="${escapeHtml(theme)}">`,
      `<div class="slot-header"><span>${escapeHtml(slotTitle)}</span><span class="badge">${escapeHtml(theme)}</span></div>`,
      `<div class="missing">Not captured</div>`,
      `</div>`,
    ].join('');
  }
  const alt = entry.alt ?? `${route} at ${viewport}px (${theme})`;
  return [
    `<figure class="slot" data-viewport="${viewport}" data-theme="${escapeHtml(theme)}">`,
    `<figcaption class="slot-header"><span>${escapeHtml(slotTitle)}</span><span class="badge">${escapeHtml(theme)}</span></figcaption>`,
    `<img src="${escapeHtml(entry.imageSrc)}" alt="${escapeHtml(alt)}" loading="lazy" />`,
    `</figure>`,
  ].join('');
}

/** Builds a side-by-side HTML report for `1440` and `390` viewports in `light` and `dark` themes. */
export function buildGalleryHtml(
  entries: readonly GalleryEntry[],
  options: BuildGalleryHtmlOptions = {},
): string {
  const title = options.title ?? 'Agent Fabric Suite Chrome Gallery';
  const byRoute = new Map<string, GalleryEntry[]>();
  for (const entry of entries) {
    const list = byRoute.get(entry.route) ?? [];
    list.push(entry);
    byRoute.set(entry.route, list);
  }

  const routeSections = Array.from(byRoute.entries())
    .map(([route, routeEntries]) => {
      const slotMap = new Map<string, GalleryEntry>();
      for (const entry of routeEntries) {
        slotMap.set(`${entry.viewport}:${entry.theme}`, entry);
      }

      const cards = STANDARD_SLOTS.map(({ viewport, theme }) =>
        renderSlotCard(route, viewport, theme, slotMap.get(`${viewport}:${theme}`)),
      );

      for (const entry of routeEntries) {
        const isStandard = STANDARD_SLOTS.some(
          (slot) => slot.viewport === entry.viewport && slot.theme === entry.theme,
        );
        if (!isStandard) {
          cards.push(renderSlotCard(route, entry.viewport, entry.theme, entry));
        }
      }

      return [
        `<section class="route-group" data-route="${escapeHtml(route)}">`,
        `<h2>${escapeHtml(route)}</h2>`,
        `<div class="grid">${cards.join('\n')}</div>`,
        `</section>`,
      ].join('\n');
    })
    .join('\n');

  const emptyHtml =
    entries.length === 0 ? '<p class="empty">No gallery screenshots captured.</p>' : '';

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    'body{margin:0;padding:24px;font-family:system-ui,-apple-system,sans-serif;background:#fcfcf9;color:#0a0a0a;}',
    'h1{margin:0 0 8px;font-size:20px;}',
    '.subtitle{margin:0 0 24px;font-size:13px;color:#555;}',
    '.route-group{margin-bottom:32px;}',
    '.route-group h2{margin:0 0 12px;font-size:16px;font-family:ui-monospace,monospace;}',
    '.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px;align-items:start;}',
    '.slot{margin:0;border:1px solid #e4e4dc;border-radius:12px;overflow:hidden;background:#f3f3ee;}',
    '.slot-header{display:flex;justify-content:space-between;align-items:center;padding:8px 12px;font-size:12px;font-weight:600;border-bottom:1px solid #e4e4dc;}',
    '.badge{padding:2px 8px;border-radius:999px;border:1px solid #d3d3c8;font-size:11px;text-transform:uppercase;}',
    '.slot img{display:block;width:100%;height:auto;}',
    '.missing{padding:32px 12px;text-align:center;font-size:12px;color:#666;}',
    '.empty{padding:24px;border:1px dashed #d3d3c8;border-radius:12px;text-align:center;color:#666;}',
    '</style>',
    '</head>',
    '<body>',
    `<h1>${escapeHtml(title)}</h1>`,
    '<p class="subtitle">Viewports: 1440px (desktop), 390px (mobile) · Themes: light, dark</p>',
    emptyHtml,
    routeSections,
    '</body>',
    '</html>',
  ].join('\n');
}

export interface PlaywrightPage {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  emulateMedia(options: { colorScheme: 'light' | 'dark' }): Promise<void>;
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<unknown>;
  evaluate<T, Arg>(fn: (arg: Arg) => T, arg: Arg): Promise<T>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<Buffer>;
  close(): Promise<void>;
}

export interface PlaywrightBrowser {
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

export interface PlaywrightModule {
  chromium: {
    launch(): Promise<PlaywrightBrowser>;
  };
}

function sanitizeRouteSlug(route: string): string {
  const cleaned = route.replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9_-]+/g, '-');
  return cleaned || 'home';
}

/**
 * Captures `1440` and `390` viewport screenshots in `light` and `dark` themes
 * for each route and writes a side-by-side `index.html` gallery report.
 *
 * Lazily imports `playwright` so `@agent-fabric/verify` does not require it as
 * a hard dependency.
 */
export async function captureSuiteGallery(
  options: CaptureSuiteGalleryOptions,
): Promise<CaptureSuiteGalleryResult> {
  let playwright: PlaywrightModule;
  if (options.playwright) {
    playwright = options.playwright;
  } else {
    try {
      const moduleName = 'playwright';
      playwright = (await import(moduleName)) as PlaywrightModule;
    } catch (error) {
      throw new Error(
        `captureSuiteGallery requires optional "playwright" package (${error instanceof Error ? error.message : String(error)}). Install playwright to capture suite screenshots.`,
      );
    }
  }

  const routes = options.routes ?? DEFAULT_GALLERY_ROUTES;
  const viewports = options.viewports ?? DEFAULT_GALLERY_VIEWPORTS;
  const themes = options.themes ?? DEFAULT_GALLERY_THEMES;
  const waitUntil = options.waitUntil ?? 'networkidle';

  mkdirSync(options.outDir, { recursive: true });
  const browser = await playwright.chromium.launch();
  const entries: GalleryEntry[] = [];

  try {
    for (const route of routes) {
      const targetUrl = new URL(route, options.baseUrl).toString();
      const routeSlug = sanitizeRouteSlug(route);
      for (const viewport of viewports) {
        const height = viewport <= 480 ? 844 : 900;
        for (const theme of themes) {
          const page = await browser.newPage();
          try {
            await page.setViewportSize({ width: viewport, height });
            await page.emulateMedia({ colorScheme: theme });
            const response = (await page.goto(targetUrl, { waitUntil })) as
              | { status?: () => number }
              | null
              | undefined;
            const status = typeof response?.status === 'function' ? response.status() : undefined;
            if (status !== undefined && status >= 400) {
              throw new Error(`gallery: ${route} returned HTTP ${status}`);
            }
            await page.evaluate((nextTheme: GalleryTheme) => {
              const doc = (
                globalThis as {
                  document?: {
                    documentElement?: {
                      dataset: Record<string, string>;
                      classList: { toggle(name: string, force?: boolean): void };
                    };
                  };
                }
              ).document;
              if (!doc?.documentElement) return;
              doc.documentElement.dataset.theme = nextTheme;
              doc.documentElement.classList.toggle('dark', nextTheme === 'dark');
              doc.documentElement.classList.toggle('light', nextTheme === 'light');
            }, theme);
            const filename = `${routeSlug}-${viewport}-${theme}.png`;
            const filepath = join(options.outDir, filename);
            await page.screenshot({ path: filepath, fullPage: true });
            entries.push({
              route,
              viewport,
              theme,
              imageSrc: filename,
              height,
            });
          } finally {
            await page.close();
          }
        }
      }
    }
  } finally {
    await browser.close();
  }

  const htmlPath = join(options.outDir, 'index.html');
  writeFileSync(htmlPath, buildGalleryHtml(entries), 'utf8');
  return { outDir: options.outDir, htmlPath, entries };
}

function galleryUsage(): string {
  return [
    'af-verify gallery — capture Suite Chrome reference screenshots',
    '',
    'Usage: gallery --url <base-url> [--out <dir>] [--routes <paths>] [--viewports <widths>] [--themes <light,dark>]',
    '',
    `Default routes: ${DEFAULT_GALLERY_ROUTES.join(', ')}`,
    `Default viewports: ${DEFAULT_GALLERY_VIEWPORTS.join(', ')}`,
    `Default themes: ${DEFAULT_GALLERY_THEMES.join(', ')}`,
    '',
  ].join('\n');
}

/** CLI runner for capturing Suite Chrome gallery screenshots across routes, viewports, and themes. */
export async function runGalleryCommand(
  argv: readonly string[],
  deps: { playwright?: PlaywrightModule } = {},
): Promise<number> {
  let baseUrl: string | undefined;
  let outDir = 'gallery';
  let routes: string[] | undefined;
  let viewports: number[] | undefined;
  let themes: GalleryTheme[] | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(galleryUsage());
      return 0;
    }
    const next = argv[i + 1];
    const takeValue = (): string | undefined => {
      if (next === undefined || next === '' || next.startsWith('-')) return undefined;
      i += 1;
      return next;
    };
    switch (arg) {
      case '--url':
        baseUrl = takeValue();
        break;
      case '--out':
        outDir = takeValue() ?? outDir;
        break;
      case '--routes': {
        const val = takeValue();
        const parsed = val ? val.split(',').map((s) => s.trim()).filter(Boolean) : [];
        if (parsed.length === 0) {
          process.stderr.write('gallery: --routes requires one or more route paths\n');
          return 2;
        }
        routes = parsed;
        break;
      }
      case '--viewports': {
        const val = takeValue();
        const parsed = val
          ? val
              .split(',')
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isFinite(n) && n > 0)
          : [];
        if (parsed.length === 0) {
          process.stderr.write('gallery: --viewports requires one or more positive widths\n');
          return 2;
        }
        viewports = parsed;
        break;
      }
      case '--themes': {
        const val = takeValue();
        const parsed = val
          ? val
              .split(',')
              .map((s) => s.trim())
              .filter((t): t is GalleryTheme => t === 'light' || t === 'dark')
          : [];
        if (parsed.length === 0) {
          process.stderr.write('gallery: --themes requires light and/or dark\n');
          return 2;
        }
        themes = parsed;
        break;
      }
      default:
        if (!arg.startsWith('-') && !baseUrl) baseUrl = arg;
        break;
    }
  }

  if (!baseUrl) {
    process.stderr.write('gallery: --url <base-url> is required\n');
    process.stderr.write(galleryUsage());
    return 2;
  }

  const result = await captureSuiteGallery({
    baseUrl,
    outDir,
    routes,
    viewports,
    themes,
    playwright: deps.playwright,
  });
  process.stdout.write(
    `gallery: captured ${result.entries.length} screenshot(s) -> ${result.htmlPath}\n`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  runGalleryCommand(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(
        `gallery: fatal: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(2);
    });
}
