/**
 * Suite Shell computed-style verification check for `af-verify`.
 *
 * `--checks shell --url <running service> [--cookie-file <file>] [--shell-shot <dir>]`
 * opens `/` and `/settings` with optional `playwright-core` at 1440px and 390px,
 * in light and dark themes, with the sidebar open and collapsed. It reads
 * computed styles (size, place, font, weight, colours, spacing, border) for
 * the sidebar, page frame, and page title and compares them against the
 * shipped `af-template` reference.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

export type ShellRoute = '/' | '/settings';
export type ShellViewport = 1440 | 390;
export type ShellTheme = 'light' | 'dark';
export type ShellSidebarState = 'open' | 'collapsed';

export const SHELL_ROUTES: readonly ShellRoute[] = ['/', '/settings'];
export const SHELL_VIEWPORTS: readonly ShellViewport[] = [1440, 390];
export const SHELL_THEMES: readonly ShellTheme[] = ['light', 'dark'];
export const SHELL_SIDEBAR_STATES: readonly ShellSidebarState[] = ['open', 'collapsed'];

export interface PlaywrightCoreCookie {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface PlaywrightCorePage {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  emulateMedia(options: { colorScheme: 'light' | 'dark' }): Promise<void>;
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<unknown>;
  evaluate<T, Arg = void>(fn: (arg: Arg) => T, arg?: Arg): Promise<T>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<Buffer>;
  close(): Promise<void>;
}

export interface PlaywrightCoreContext {
  addCookies(cookies: PlaywrightCoreCookie[]): Promise<void>;
  newPage(): Promise<PlaywrightCorePage>;
  close(): Promise<void>;
}

export interface PlaywrightCoreBrowser {
  newContext?(): Promise<PlaywrightCoreContext>;
  newPage(): Promise<PlaywrightCorePage>;
  close(): Promise<void>;
}

export interface PlaywrightCoreModule {
  chromium: {
    launch(): Promise<PlaywrightCoreBrowser>;
  };
}

export interface ComputedStyleSnapshot {
  width: number;
  height: number;
  x: number;
  y: number;
  fontFamily: string;
  fontSize: string;
  lineHeight: string;
  fontWeight: string;
  color: string;
  backgroundColor: string;
  paddingTop: string;
  paddingRight: string;
  paddingBottom: string;
  paddingLeft: string;
  marginTop: string;
  marginRight: string;
  marginBottom: string;
  marginLeft: string;
  gap: string;
  borderTopWidth: string;
  borderRightWidth: string;
  borderBottomWidth: string;
  borderLeftWidth: string;
  borderTopColor: string;
  borderRightColor: string;
  borderBottomColor: string;
  borderLeftColor: string;
  borderRadius: string;
}

export interface ShellNavItemCapture {
  hasIcon: boolean;
  style: ComputedStyleSnapshot;
  iconStyle?: ComputedStyleSnapshot;
  labelStyle?: ComputedStyleSnapshot;
}

export interface ShellAdditionalElement {
  container: string;
  tag: string;
}

export interface ShellPageCapture {
  elements: Record<string, ComputedStyleSnapshot | undefined>;
  navItems: ShellNavItemCapture[];
  additionalElements: ShellAdditionalElement[];
}

export interface ShellReference {
  version: number;
  slots: Record<string, ShellPageCapture>;
}

export interface ShellMismatch {
  route: ShellRoute;
  viewport: ShellViewport;
  theme: ShellTheme;
  sidebar: ShellSidebarState;
  element: string;
  property: string;
  expected: string;
  found: string;
}

export interface ShellCheckOptions {
  baseUrl: string;
  cookieFile?: string;
  shotDir?: string;
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle';
  /** Optional `playwright-core` module override (used by tests). */
  playwright?: PlaywrightCoreModule;
}

const FONT_SANS = 'Montserrat, ui-sans-serif, system-ui, sans-serif';
const LIGHT_BG = 'rgb(252, 252, 249)';
const LIGHT_SECONDARY = 'rgb(243, 243, 238)';
const LIGHT_BORDER = 'rgb(228, 228, 220)';
const LIGHT_TEXT = 'rgb(10, 10, 10)';
const LIGHT_MUTED = 'rgb(82, 82, 91)';
const DARK_BG = 'rgb(10, 10, 10)';
const DARK_SECONDARY = 'rgb(17, 17, 17)';
const DARK_BORDER = 'rgb(35, 35, 35)';
const DARK_TEXT = 'rgb(252, 252, 249)';
const DARK_MUTED = 'rgb(161, 161, 170)';
const TRANSPARENT = 'transparent';

function makeStyle(overrides: Partial<ComputedStyleSnapshot> = {}): ComputedStyleSnapshot {
  return {
    width: 0,
    height: 0,
    x: 0,
    y: 0,
    fontFamily: FONT_SANS,
    fontSize: '14px',
    lineHeight: '20px',
    fontWeight: '400',
    color: LIGHT_TEXT,
    backgroundColor: TRANSPARENT,
    paddingTop: '0px',
    paddingRight: '0px',
    paddingBottom: '0px',
    paddingLeft: '0px',
    marginTop: '0px',
    marginRight: '0px',
    marginBottom: '0px',
    marginLeft: '0px',
    gap: '0px',
    borderTopWidth: '0px',
    borderRightWidth: '0px',
    borderBottomWidth: '0px',
    borderLeftWidth: '0px',
    borderTopColor: TRANSPARENT,
    borderRightColor: TRANSPARENT,
    borderBottomColor: TRANSPARENT,
    borderLeftColor: TRANSPARENT,
    borderRadius: '0px',
    ...overrides,
  };
}

function buildReferenceSlot(
  viewport: ShellViewport,
  theme: ShellTheme,
  sidebar: ShellSidebarState,
): ShellPageCapture {
  const isDark = theme === 'dark';
  const bg = isDark ? DARK_BG : LIGHT_BG;
  const secondary = isDark ? DARK_SECONDARY : LIGHT_SECONDARY;
  const border = isDark ? DARK_BORDER : LIGHT_BORDER;
  const text = isDark ? DARK_TEXT : LIGHT_TEXT;
  const muted = isDark ? DARK_MUTED : LIGHT_MUTED;
  const height = viewport === 390 ? 844 : 900;
  const sidebarWidth = sidebar === 'collapsed' ? 72 : 240;
  const isDesktop = viewport === 1440;
  const mainPadding = isDesktop ? '24px' : '16px';
  const mainX = isDesktop ? sidebarWidth : 0;
  const mainY = isDesktop ? 0 : 48;
  const mainWidth = viewport - mainX;
  const frameWidth = isDesktop ? Math.min(1280, mainWidth - 48) : mainWidth - 32;
  const frameX = isDesktop ? mainX + Math.max(24, (mainWidth - frameWidth) / 2) : 16;
  const frameY = isDesktop ? 24 : 64;

  const elements: Record<string, ComputedStyleSnapshot | undefined> = {
    shell: makeStyle({
      width: viewport,
      height,
      x: 0,
      y: 0,
      color: text,
      backgroundColor: bg,
    }),
    main: makeStyle({
      width: mainWidth,
      height: isDesktop ? height : height - 48,
      x: mainX,
      y: mainY,
      color: text,
      paddingTop: mainPadding,
      paddingRight: mainPadding,
      paddingBottom: isDesktop ? '24px' : '80px',
      paddingLeft: mainPadding,
    }),
    'page-frame': makeStyle({
      width: frameWidth,
      height: 0,
      x: frameX,
      y: frameY,
      color: text,
      marginRight: 'auto',
      marginLeft: 'auto',
    }),
    'page-title': makeStyle({
      width: frameWidth,
      height: 28,
      x: frameX,
      y: frameY,
      fontSize: '20px',
      lineHeight: '28px',
      fontWeight: '600',
      color: text,
    }),
  };

  const navItems: ShellNavItemCapture[] = [];

  if (isDesktop) {
    elements.sidebar = makeStyle({
      width: sidebarWidth,
      height,
      x: 0,
      y: 0,
      color: text,
      backgroundColor: secondary,
      borderRightWidth: '1px',
      borderRightColor: border,
    });
    elements['sidebar-header'] = makeStyle({
      width: sidebarWidth - 1,
      height: 56,
      x: 0,
      y: 0,
      color: text,
      paddingRight: '12px',
      paddingLeft: '12px',
      gap: sidebar === 'collapsed' ? '4px' : '8px',
      borderBottomWidth: '1px',
      borderBottomColor: border,
    });
    elements['sidebar-brand'] = makeStyle({
      width: sidebar === 'collapsed' ? 28 : 160,
      height: 28,
      x: 12,
      y: 14,
      color: text,
      gap: '10px',
    });
    elements['sidebar-brand-icon'] = makeStyle({
      width: 28,
      height: 28,
      x: 12,
      y: 14,
      color: text,
      borderRadius: '8px',
    });
    if (sidebar === 'open') {
      elements['sidebar-brand-name'] = makeStyle({
        width: 100,
        height: 20,
        x: 50,
        y: 18,
        fontSize: '14px',
        lineHeight: '20px',
        fontWeight: '600',
        color: text,
      });
    }
    elements['sidebar-collapse-button'] = makeStyle({
      width: 28,
      height: 28,
      x: sidebar === 'collapsed' ? 40 : 200,
      y: 14,
      color: muted,
      paddingTop: '6px',
      paddingRight: '6px',
      paddingBottom: '6px',
      paddingLeft: '6px',
      borderRadius: '8px',
    });
    elements['sidebar-nav'] = makeStyle({
      width: sidebarWidth - 1,
      height: height - 180,
      x: 0,
      y: 56,
      color: text,
      paddingTop: '8px',
      paddingRight: '8px',
      paddingBottom: '8px',
      paddingLeft: '8px',
    });
    elements['sidebar-footer'] = makeStyle({
      width: sidebarWidth - 1,
      height: 124,
      x: 0,
      y: height - 124,
      color: text,
      paddingTop: '8px',
      paddingRight: '8px',
      paddingBottom: '8px',
      paddingLeft: '8px',
      borderTopWidth: '1px',
      borderTopColor: border,
    });
    elements['sidebar-settings'] = makeStyle({
      width: sidebarWidth - 17,
      height: 36,
      x: 8,
      y: height - 116,
      color: muted,
      paddingTop: '8px',
      paddingRight: '10px',
      paddingBottom: '8px',
      paddingLeft: '10px',
      gap: '10px',
      borderRadius: '8px',
    });
    elements['sidebar-theme-toggle'] = makeStyle({
      width: 32,
      height: 28,
      x: sidebar === 'collapsed' ? 20 : 196,
      y: height - 72,
      color: muted,
      borderRadius: '8px',
    });

    navItems.push({
      hasIcon: true,
      style: makeStyle({
        width: sidebarWidth - 17,
        height: 36,
        x: 8,
        y: 64,
        color: muted,
        paddingTop: '8px',
        paddingRight: '10px',
        paddingBottom: '8px',
        paddingLeft: '10px',
        gap: '10px',
        borderRadius: '8px',
      }),
      iconStyle: makeStyle({
        width: 16,
        height: 16,
        x: sidebar === 'collapsed' ? 28 : 18,
        y: 74,
        color: muted,
      }),
      ...(sidebar === 'open'
        ? {
            labelStyle: makeStyle({
              width: 120,
              height: 20,
              x: 44,
              y: 72,
              fontSize: '14px',
              lineHeight: '20px',
              fontWeight: '400',
              color: muted,
            }),
          }
        : {}),
    });
  } else {
    elements['mobile-header'] = makeStyle({
      width: viewport,
      height: 48,
      x: 0,
      y: 0,
      color: text,
      backgroundColor: secondary,
      paddingRight: '16px',
      paddingLeft: '16px',
      borderBottomWidth: '1px',
      borderBottomColor: border,
    });
    elements['mobile-brand'] = makeStyle({
      width: 160,
      height: 28,
      x: 16,
      y: 10,
      color: text,
      gap: '10px',
    });
    elements['mobile-brand-icon'] = makeStyle({
      width: 28,
      height: 28,
      x: 16,
      y: 10,
      color: text,
      borderRadius: '8px',
    });
    elements['mobile-menu-button'] = makeStyle({
      width: 32,
      height: 32,
      x: viewport - 48,
      y: 8,
      color: muted,
      paddingTop: '6px',
      paddingRight: '6px',
      paddingBottom: '6px',
      paddingLeft: '6px',
      borderRadius: '8px',
    });
    if (sidebar === 'open') {
      elements['mobile-menu'] = makeStyle({
        width: viewport,
        height: 120,
        x: 0,
        y: 48,
        color: text,
        backgroundColor: secondary,
        paddingTop: '12px',
        paddingRight: '16px',
        paddingBottom: '12px',
        paddingLeft: '16px',
        borderBottomWidth: '1px',
        borderBottomColor: border,
      });
    }
    elements['mobile-nav'] = makeStyle({
      width: viewport,
      height: 56,
      x: 0,
      y: height - 56,
      color: text,
      backgroundColor: secondary,
      borderTopWidth: '1px',
      borderTopColor: border,
    });

    navItems.push({
      hasIcon: true,
      style: makeStyle({
        width: 80,
        height: 44,
        x: 16,
        y: height - 50,
        fontSize: '12px',
        lineHeight: '16px',
        color: muted,
        paddingTop: '4px',
        paddingRight: '8px',
        paddingBottom: '4px',
        paddingLeft: '8px',
        gap: '4px',
        borderRadius: '8px',
      }),
      iconStyle: makeStyle({
        width: 16,
        height: 16,
        x: 48,
        y: height - 46,
        color: muted,
      }),
    });
  }

  return { elements, navItems, additionalElements: [] };
}

function createDefaultShellReference(): ShellReference {
  const slots: Record<string, ShellPageCapture> = {};
  for (const route of SHELL_ROUTES) {
    for (const viewport of SHELL_VIEWPORTS) {
      for (const theme of SHELL_THEMES) {
        for (const sidebar of SHELL_SIDEBAR_STATES) {
          slots[`${route}|${viewport}|${theme}|${sidebar}`] = buildReferenceSlot(
            viewport,
            theme,
            sidebar,
          );
        }
      }
    }
  }
  return { version: 1, slots };
}

// BEGIN_SHELL_REFERENCE
export const SHELL_REFERENCE: ShellReference = createDefaultShellReference();
// END_SHELL_REFERENCE

export function normalizeCssColor(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'transparent' || trimmed === 'rgba(0, 0, 0, 0)') return 'transparent';
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1]!;
    const full =
      hex.length === 3
        ? `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`
        : hex;
    const r = Number.parseInt(full.slice(0, 2), 16);
    const g = Number.parseInt(full.slice(2, 4), 16);
    const b = Number.parseInt(full.slice(4, 6), 16);
    return `rgb(${r}, ${g}, ${b})`;
  }
  const rgbaMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(
    trimmed,
  );
  if (rgbaMatch) {
    const alpha = rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]);
    if (alpha === 0) return 'transparent';
    if (alpha === 1) return `rgb(${rgbaMatch[1]}, ${rgbaMatch[2]}, ${rgbaMatch[3]})`;
    return `rgba(${rgbaMatch[1]}, ${rgbaMatch[2]}, ${rgbaMatch[3]}, ${alpha})`;
  }
  return trimmed;
}

const COLOR_STYLE_KEYS = new Set<keyof ComputedStyleSnapshot>([
  'color',
  'backgroundColor',
  'borderTopColor',
  'borderRightColor',
  'borderBottomColor',
  'borderLeftColor',
]);

const NUMERIC_STYLE_KEYS = new Set<keyof ComputedStyleSnapshot>(['width', 'height', 'x', 'y']);

const STYLE_KEYS: readonly (keyof ComputedStyleSnapshot)[] = [
  'width',
  'height',
  'x',
  'y',
  'fontFamily',
  'fontSize',
  'lineHeight',
  'fontWeight',
  'color',
  'backgroundColor',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'marginTop',
  'marginRight',
  'marginBottom',
  'marginLeft',
  'gap',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'borderTopColor',
  'borderRightColor',
  'borderBottomColor',
  'borderLeftColor',
  'borderRadius',
];

function compareStyleSnapshot(
  ctx: {
    route: ShellRoute;
    viewport: ShellViewport;
    theme: ShellTheme;
    sidebar: ShellSidebarState;
  },
  elementName: string,
  expected: ComputedStyleSnapshot,
  found: ComputedStyleSnapshot | undefined,
  options: { skipY?: boolean; skipZeroHeight?: boolean } = {},
): ShellMismatch[] {
  const mismatches: ShellMismatch[] = [];
  if (!found) {
    mismatches.push({
      ...ctx,
      element: elementName,
      property: 'present',
      expected: 'true',
      found: 'false',
    });
    return mismatches;
  }

  for (const key of STYLE_KEYS) {
    if (options.skipY && key === 'y') continue;
    if (options.skipZeroHeight && key === 'height' && expected.height === 0) continue;

    const expVal = expected[key];
    const fndVal = found[key];

    if (NUMERIC_STYLE_KEYS.has(key)) {
      const expNum = Number(expVal);
      const fndNum = Number(fndVal);
      if (Math.abs(expNum - fndNum) > 1) {
        mismatches.push({
          ...ctx,
          element: elementName,
          property: key,
          expected: String(expNum),
          found: String(fndNum),
        });
      }
      continue;
    }

    if (COLOR_STYLE_KEYS.has(key)) {
      const expCol = normalizeCssColor(String(expVal));
      const fndCol = normalizeCssColor(String(fndVal));
      if (expCol !== fndCol) {
        mismatches.push({
          ...ctx,
          element: elementName,
          property: key,
          expected: expCol,
          found: fndCol,
        });
      }
      continue;
    }

    if (String(expVal) !== String(fndVal)) {
      mismatches.push({
        ...ctx,
        element: elementName,
        property: key,
        expected: String(expVal),
        found: String(fndVal),
      });
    }
  }

  return mismatches;
}

export function compareShellCapture(
  ctx: {
    route: ShellRoute;
    viewport: ShellViewport;
    theme: ShellTheme;
    sidebar: ShellSidebarState;
  },
  expected: ShellPageCapture,
  found: ShellPageCapture,
): ShellMismatch[] {
  const mismatches: ShellMismatch[] = [];

  for (const [elementName, expStyle] of Object.entries(expected.elements)) {
    if (!expStyle) continue;
    mismatches.push(
      ...compareStyleSnapshot(ctx, elementName, expStyle, found.elements[elementName], {
        skipZeroHeight: elementName === 'page-frame',
      }),
    );
  }

  const refNav = expected.navItems[0];
  if (refNav) {
    for (let i = 0; i < found.navItems.length; i += 1) {
      const item = found.navItems[i]!;
      const prefix = `sidebar-nav-item[${i}]`;
      if (!item.hasIcon) {
        mismatches.push({
          ...ctx,
          element: `${prefix}.icon`,
          property: 'present',
          expected: 'true',
          found: 'false',
        });
      }
      mismatches.push(
        ...compareStyleSnapshot(ctx, prefix, refNav.style, item.style, {
          skipY: i > 0,
        }),
      );
      if (refNav.iconStyle && item.hasIcon) {
        mismatches.push(
          ...compareStyleSnapshot(ctx, `${prefix}.icon`, refNav.iconStyle, item.iconStyle, {
            skipY: i > 0,
          }),
        );
      }
      if (refNav.labelStyle) {
        mismatches.push(
          ...compareStyleSnapshot(ctx, `${prefix}.label`, refNav.labelStyle, item.labelStyle, {
            skipY: i > 0,
          }),
        );
      }
    }
  }

  for (const extra of found.additionalElements) {
    mismatches.push({
      ...ctx,
      element: `${extra.container} > ${extra.tag}`,
      property: 'element',
      expected: 'none',
      found: extra.tag,
    });
  }

  return mismatches;
}

export function formatShellMismatch(m: ShellMismatch): string {
  return `[${m.route} ${m.viewport}px ${m.theme} ${m.sidebar}] ${m.element}: ${m.property} — expected ${m.expected}, found ${m.found}`;
}

export function parseCookieFile(filePath: string, baseUrl: string): PlaywrightCoreCookie[] {
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];

  if (raw.startsWith('[') || raw.startsWith('{')) {
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { cookies?: unknown }).cookies)
        ? ((parsed as { cookies: unknown[] }).cookies)
        : [];
    return list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        name: String(item.name ?? ''),
        value: String(item.value ?? ''),
        ...(typeof item.domain === 'string' ? { domain: item.domain } : {}),
        ...(typeof item.path === 'string' ? { path: item.path } : {}),
        ...(!item.domain ? { url: typeof item.url === 'string' ? item.url : baseUrl } : {}),
        ...(typeof item.httpOnly === 'boolean' ? { httpOnly: item.httpOnly } : {}),
        ...(typeof item.secure === 'boolean' ? { secure: item.secure } : {}),
      }))
      .filter((cookie) => cookie.name.length > 0);
  }

  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  if (lines.some((line) => line.includes('\t'))) {
    const cookies: PlaywrightCoreCookie[] = [];
    for (const line of lines) {
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      const [domain, , path, secure, expires, name, value] = parts;
      if (!name) continue;
      cookies.push({
        name,
        value: value ?? '',
        domain,
        path: path || '/',
        secure: secure?.toUpperCase() === 'TRUE',
        ...(expires && Number.isFinite(Number(expires)) && Number(expires) > 0
          ? { expires: Number(expires) }
          : {}),
      });
    }
    return cookies;
  }

  return raw
    .replace(/^Cookie:\s*/i, '')
    .split(';')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair): PlaywrightCoreCookie | null => {
      const eq = pair.indexOf('=');
      if (eq <= 0) return null;
      return {
        name: pair.slice(0, eq).trim(),
        value: pair.slice(eq + 1).trim(),
        url: baseUrl,
      };
    })
    .filter((cookie): cookie is PlaywrightCoreCookie => cookie !== null);
}

function sanitizeRouteSlug(route: ShellRoute): string {
  return route === '/' ? 'home' : route.replace(/^\/+/, '').replace(/[^a-zA-Z0-9_-]+/g, '-');
}

function collectDomCaptureInBrowser(viewport: ShellViewport): ShellPageCapture {
  const win = globalThis as unknown as {
    document: {
      querySelector(sel: string): DomElementLike | null;
      querySelectorAll(sel: string): DomElementLike[];
    };
    getComputedStyle(el: DomElementLike): Record<string, string>;
  };

  interface DomElementLike {
    tagName: string;
    className?: string;
    children: ArrayLike<DomElementLike>;
    getAttribute(name: string): string | null;
    querySelector(sel: string): DomElementLike | null;
    querySelectorAll(sel: string): DomElementLike[];
    getBoundingClientRect(): { width: number; height: number; left: number; top: number };
  }

  const doc = win.document;
  const readStyle = (el: DomElementLike | null): ComputedStyleSnapshot | undefined => {
    if (!el) return undefined;
    const cs = win.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      width: Math.round(rect.width * 10) / 10,
      height: Math.round(rect.height * 10) / 10,
      x: Math.round(rect.left * 10) / 10,
      y: Math.round(rect.top * 10) / 10,
      fontFamily: cs.fontFamily ?? '',
      fontSize: cs.fontSize ?? '',
      lineHeight: cs.lineHeight ?? '',
      fontWeight: cs.fontWeight ?? '',
      color: cs.color ?? '',
      backgroundColor: cs.backgroundColor ?? '',
      paddingTop: cs.paddingTop ?? '0px',
      paddingRight: cs.paddingRight ?? '0px',
      paddingBottom: cs.paddingBottom ?? '0px',
      paddingLeft: cs.paddingLeft ?? '0px',
      marginTop: cs.marginTop ?? '0px',
      marginRight: cs.marginRight ?? '0px',
      marginBottom: cs.marginBottom ?? '0px',
      marginLeft: cs.marginLeft ?? '0px',
      gap: cs.gap ?? '0px',
      borderTopWidth: cs.borderTopWidth ?? '0px',
      borderRightWidth: cs.borderRightWidth ?? '0px',
      borderBottomWidth: cs.borderBottomWidth ?? '0px',
      borderLeftWidth: cs.borderLeftWidth ?? '0px',
      borderTopColor: cs.borderTopColor ?? '',
      borderRightColor: cs.borderRightColor ?? '',
      borderBottomColor: cs.borderBottomColor ?? '',
      borderLeftColor: cs.borderLeftColor ?? '',
      borderRadius: cs.borderRadius ?? '0px',
    };
  };

  const describeTag = (el: DomElementLike): string => {
    const tag = el.tagName.toLowerCase();
    const firstClass = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '';
    return firstClass ? `${tag}.${firstClass}` : tag;
  };

  const elements: Record<string, ComputedStyleSnapshot | undefined> = {
    shell: readStyle(doc.querySelector('[data-component="suite-shell"]')),
    main: readStyle(doc.querySelector('main')),
    'page-frame': readStyle(
      doc.querySelector('[data-service-frame], [data-component="page-layout"], main > *'),
    ),
    'page-title': readStyle(doc.querySelector('[data-component="page-header"] h1, main h1')),
  };

  const additionalElements: ShellAdditionalElement[] = [];
  const navItems: ShellNavItemCapture[] = [];

  if (viewport === 1440) {
    const aside = doc.querySelector('aside');
    const sidebarHeader = doc.querySelector('aside > div:first-child');
    const brand = doc.querySelector('aside [data-suite-brand]');
    const brandIcon = brand?.querySelector('img, svg, span:first-child') ?? null;
    const brandName = brand?.querySelector('div span:first-child') ?? null;
    const collapseBtn = doc.querySelector(
      'aside button[aria-label="Collapse sidebar"], aside button[aria-label="Expand sidebar"]',
    );
    const nav = doc.querySelector('aside nav[aria-label="Primary navigation"]');
    const footer = doc.querySelector('aside [data-suite-footer]');
    const settingsCtrl = doc.querySelector(
      'aside [data-suite-footer] a[aria-label="Settings"], aside [data-suite-footer] button[aria-label="Settings"]',
    );
    const themeToggle = doc.querySelector(
      'aside [data-suite-footer] button[aria-label*="theme" i], aside [data-suite-footer] [data-theme-toggle]',
    );

    elements.sidebar = readStyle(aside);
    elements['sidebar-header'] = readStyle(sidebarHeader);
    elements['sidebar-brand'] = readStyle(brand);
    elements['sidebar-brand-icon'] = readStyle(brandIcon);
    if (aside?.getAttribute('data-collapsed') !== 'true') {
      elements['sidebar-brand-name'] = readStyle(brandName);
    }
    elements['sidebar-collapse-button'] = readStyle(collapseBtn);
    elements['sidebar-nav'] = readStyle(nav);
    elements['sidebar-footer'] = readStyle(footer);
    elements['sidebar-settings'] = readStyle(settingsCtrl);
    elements['sidebar-theme-toggle'] = readStyle(themeToggle);

    if (aside && aside.children.length > 3) {
      for (let i = 3; i < aside.children.length; i += 1) {
        additionalElements.push({ container: 'sidebar', tag: describeTag(aside.children[i]!) });
      }
    }

    const navEls = nav ? Array.from(nav.querySelectorAll('a, button')) : [];
    for (const itemEl of navEls) {
      const iconEl = itemEl.querySelector('svg, span[aria-hidden="true"], span:first-child');
      const hasIcon = Boolean(
        itemEl.querySelector('svg') ||
          (iconEl && iconEl !== itemEl.querySelector('span:last-child')) ||
          itemEl.querySelector('span[aria-hidden="true"]'),
      );
      const labelEl = itemEl.querySelector('span:last-child');
      const style = readStyle(itemEl);
      if (!style) continue;
      navItems.push({
        hasIcon,
        style,
        iconStyle: hasIcon ? readStyle(iconEl) : undefined,
        labelStyle:
          aside?.getAttribute('data-collapsed') !== 'true' && labelEl && labelEl !== iconEl
            ? readStyle(labelEl)
            : undefined,
      });
    }
  } else {
    const mobileHeader = doc.querySelector('header');
    const mobileBrand = doc.querySelector('header [data-suite-brand]');
    const mobileBrandIcon = mobileBrand?.querySelector('img, svg, span:first-child') ?? null;
    const mobileMenuBtn = doc.querySelector('header button[aria-label="Account menu"]');
    const mobileMenu = doc.querySelector('[data-suite-mobile-menu]');
    const mobileNav = doc.querySelector('nav[aria-label="Mobile navigation"], [data-component="mobile-nav"]');

    elements['mobile-header'] = readStyle(mobileHeader);
    elements['mobile-brand'] = readStyle(mobileBrand);
    elements['mobile-brand-icon'] = readStyle(mobileBrandIcon);
    elements['mobile-menu-button'] = readStyle(mobileMenuBtn);
    if (mobileMenu) {
      elements['mobile-menu'] = readStyle(mobileMenu);
    }
    elements['mobile-nav'] = readStyle(mobileNav);

    const navEls = mobileNav ? Array.from(mobileNav.querySelectorAll('a, button')) : [];
    for (const itemEl of navEls) {
      const iconEl = itemEl.querySelector('svg, span[aria-hidden="true"], span:first-child');
      const style = readStyle(itemEl);
      if (!style) continue;
      navItems.push({
        hasIcon: Boolean(iconEl),
        style,
        iconStyle: iconEl ? readStyle(iconEl) : undefined,
      });
    }
  }

  return { elements, navItems, additionalElements };
}

async function loadPlaywrightCore(
  override?: PlaywrightCoreModule,
): Promise<{ pw?: PlaywrightCoreModule; error?: string }> {
  if (override) return { pw: override };
  try {
    const mod = 'playwright-core';
    const pw = (await import(mod)) as PlaywrightCoreModule;
    return { pw };
  } catch (error) {
    return {
      error: `playwright-core is not installed (${error instanceof Error ? error.message : String(error)}). Install playwright-core and a Chromium browser to run --checks shell.`,
    };
  }
}

export async function captureShellSlots(
  options: ShellCheckOptions,
): Promise<{ slots?: Record<string, ShellPageCapture>; error?: string; detail?: string }> {
  const { pw, error } = await loadPlaywrightCore(options.playwright);
  if (!pw) {
    return {
      detail: 'playwright-core is not installed (optional dependency required for --checks shell)',
      error,
    };
  }

  let cookies: PlaywrightCoreCookie[] = [];
  if (options.cookieFile) {
    if (!existsSync(options.cookieFile)) {
      return {
        detail: `cookie file not found: ${options.cookieFile}`,
        error: `Cookie file does not exist: ${options.cookieFile}`,
      };
    }
    cookies = parseCookieFile(options.cookieFile, options.baseUrl);
  }

  let browser: PlaywrightCoreBrowser;
  try {
    browser = await pw.chromium.launch();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      detail: 'playwright-core browser is not available',
      error: `Failed to launch Chromium via playwright-core: ${msg}`,
    };
  }

  if (options.shotDir) {
    mkdirSync(options.shotDir, { recursive: true });
  }

  const slots: Record<string, ShellPageCapture> = {};
  const waitUntil = options.waitUntil ?? 'networkidle';

  try {
    const context = browser.newContext ? await browser.newContext() : null;
    if (context && cookies.length > 0) {
      await context.addCookies(cookies);
    }

    try {
      for (const route of SHELL_ROUTES) {
        const targetUrl = new URL(route, options.baseUrl).toString();
        const routeSlug = sanitizeRouteSlug(route);
        for (const viewport of SHELL_VIEWPORTS) {
          const height = viewport === 390 ? 844 : 900;
          for (const theme of SHELL_THEMES) {
            for (const sidebar of SHELL_SIDEBAR_STATES) {
              const page = context ? await context.newPage() : await browser.newPage();
              try {
                await page.setViewportSize({ width: viewport, height });
                await page.emulateMedia({ colorScheme: theme });
                const response = (await page.goto(targetUrl, { waitUntil })) as
                  | { status?: () => number }
                  | null
                  | undefined;
                const status = typeof response?.status === 'function' ? response.status() : undefined;
                if (status !== undefined && status >= 400) {
                  return {
                    detail: `${route} returned HTTP ${status}`,
                    error: `shell: ${route} returned HTTP ${status}`,
                  };
                }
                await page.evaluate((nextTheme: ShellTheme) => {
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

                await page.evaluate(
                  (opts: { viewport: ShellViewport; sidebar: ShellSidebarState }) => {
                    const doc = (
                      globalThis as {
                        document?: {
                          querySelector(sel: string): {
                            getAttribute(name: string): string | null;
                            click(): void;
                          } | null;
                        };
                      }
                    ).document;
                    if (!doc) return;
                    if (opts.viewport === 1440) {
                      const aside = doc.querySelector('aside');
                      const isCollapsed = aside?.getAttribute('data-collapsed') === 'true';
                      const wantCollapsed = opts.sidebar === 'collapsed';
                      if (isCollapsed !== wantCollapsed) {
                        const btn = doc.querySelector(
                          'aside button[aria-label="Collapse sidebar"], aside button[aria-label="Expand sidebar"]',
                        );
                        btn?.click();
                      }
                    } else {
                      const btn = doc.querySelector('header button[aria-label="Account menu"]');
                      const isOpen = btn?.getAttribute('aria-expanded') === 'true';
                      const wantOpen = opts.sidebar === 'open';
                      if (btn && isOpen !== wantOpen) {
                        btn.click();
                      }
                    }
                  },
                  { viewport, sidebar },
                );

                if (options.shotDir) {
                  const filename = `${routeSlug}-${viewport}-${theme}-${sidebar}.png`;
                  await page.screenshot({ path: join(options.shotDir, filename), fullPage: true });
                }

                const capture = await page.evaluate(collectDomCaptureInBrowser, viewport);
                slots[`${route}|${viewport}|${theme}|${sidebar}`] = capture;
              } finally {
                await page.close();
              }
            }
          }
        }
      }
    } finally {
      if (context) await context.close();
    }
  } finally {
    await browser.close();
  }

  return { slots };
}

export function shellCheck(options: ShellCheckOptions): CheckFn {
  return async () => {
    const started = Date.now();
    const captured = await captureShellSlots(options);
    if (!captured.slots) {
      return {
        name: 'shell',
        ok: false,
        detail: captured.detail ?? 'shell check failed',
        output: captured.error,
        durationMs: Date.now() - started,
      };
    }

    const mismatches: ShellMismatch[] = [];
    for (const route of SHELL_ROUTES) {
      for (const viewport of SHELL_VIEWPORTS) {
        for (const theme of SHELL_THEMES) {
          for (const sidebar of SHELL_SIDEBAR_STATES) {
            const key = `${route}|${viewport}|${theme}|${sidebar}`;
            const expected = SHELL_REFERENCE.slots[key];
            const found = captured.slots[key];
            if (!expected || !found) continue;
            mismatches.push(
              ...compareShellCapture({ route, viewport, theme, sidebar }, expected, found),
            );
          }
        }
      }
    }

    if (mismatches.length === 0) {
      return {
        name: 'shell',
        ok: true,
        detail: `${Object.keys(captured.slots).length} states match reference`,
        durationMs: Date.now() - started,
      };
    }

    return {
      name: 'shell',
      ok: false,
      detail: `${mismatches.length} style mismatch(es)`,
      output: mismatches.map(formatShellMismatch).join('\n'),
      durationMs: Date.now() - started,
    };
  };
}

export async function runShellReferenceCommand(
  argv: readonly string[],
  deps: { playwright?: PlaywrightCoreModule; targetFile?: string } = {},
): Promise<number> {
  let baseUrl: string | undefined;
  let cookieFile: string | undefined;
  let write = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url') {
      baseUrl = argv[i + 1];
      i += 1;
    } else if (arg === '--cookie-file') {
      cookieFile = argv[i + 1];
      i += 1;
    } else if (arg === '--write') {
      write = true;
    }
  }

  if (!baseUrl) {
    process.stderr.write('shell-ref: --url <base-url> is required\n');
    return 2;
  }

  const captured = await captureShellSlots({
    baseUrl,
    cookieFile,
    playwright: deps.playwright,
  });

  if (!captured.slots) {
    process.stderr.write(`shell-ref: ${captured.error ?? captured.detail ?? 'capture failed'}\n`);
    return 1;
  }

  if (write) {
    const targetPath = deps.targetFile ?? resolve(import.meta.dirname, '..', 'src', 'shell.ts');
    const source = readFileSync(targetPath, 'utf8');
    const startMarker = '// BEGIN_SHELL_REFERENCE';
    const endMarker = '// END_SHELL_REFERENCE';
    const startIdx = source.indexOf(startMarker);
    const endIdx = source.indexOf(endMarker);
    if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
      process.stderr.write(`shell-ref: reference markers not found in ${targetPath}\n`);
      return 1;
    }
    const nextRef: ShellReference = { version: 1, slots: captured.slots };
    const replacement = `${startMarker}\nexport const SHELL_REFERENCE: ShellReference = ${JSON.stringify(nextRef, null, 2)};\n`;
    const updated = source.slice(0, startIdx) + replacement + source.slice(endIdx);
    writeFileSync(targetPath, updated, 'utf8');
    process.stdout.write(`shell-ref: wrote reference to ${targetPath}\n`);
    return 0;
  }

  const mismatches: ShellMismatch[] = [];
  for (const route of SHELL_ROUTES) {
    for (const viewport of SHELL_VIEWPORTS) {
      for (const theme of SHELL_THEMES) {
        for (const sidebar of SHELL_SIDEBAR_STATES) {
          const key = `${route}|${viewport}|${theme}|${sidebar}`;
          const expected = SHELL_REFERENCE.slots[key];
          const found = captured.slots[key];
          if (!expected || !found) continue;
          mismatches.push(
            ...compareShellCapture({ route, viewport, theme, sidebar }, expected, found),
          );
        }
      }
    }
  }

  if (mismatches.length > 0) {
    process.stderr.write(`${mismatches.map(formatShellMismatch).join('\n')}\n`);
    return 1;
  }

  process.stdout.write('shell-ref: template matches shipped reference\n');
  return 0;
}
