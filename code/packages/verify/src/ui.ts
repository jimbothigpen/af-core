/**
 * Suite Chrome UI verification check for `af-verify`.
 *
 * Enforces locked SuiteShell usage and `@agent-fabric/core` design tokens:
 * - FAIL if `src/app/layout.tsx` (or `app/layout.tsx`) does not render `<SuiteShell`.
 * - FAIL if `src/app` or `src/components` imports `Sidebar` directly, passes
 *   `AppShell` free layout slots (`sidebarHeader`, `sidebarFooter`, `topbar`, `header`),
 *   or defines a custom `AppChrome` / `Sidebar` component.
 * - Detect raw Tailwind color classes (`bg-white`, `bg-gray-*`, `text-slate-*`,
 *   `bg-[#...]`) and arbitrary-size classes (`w-[...]`, `p-[...]`, `text-[...]`).
 *   Reports them as warnings by default, or errors when `strictUiTokens` is enabled.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type * as ts from 'typescript';
import type { CheckFn, CheckResult } from './exec.js';

export type UiFindingSeverity = 'error' | 'warning';

export interface UiFinding {
  file: string;
  line?: number;
  kind: string;
  severity: UiFindingSeverity;
  message: string;
}

export interface UiCheckOptions {
  /**
   * When `true`, raw Tailwind color and arbitrary-size token findings fail the
   * check instead of emitting warnings. Defaults to `false`.
   */
  strictUiTokens?: boolean;
  /**
   * When `true`, enables all strict suite UI contract checks (layout metadata,
   * ServiceShell, ServiceDocument, standardSettingsSections, client directive,
   * raw HTML elements, tailwind config, globals.css, page max-width, unused
   * exceptions, and core package minor version warnings). Defaults to `false`.
   */
  strictUi?: boolean;
  /**
   * When `true` alongside `strictUi`, every `ui.exceptions` entry must also
   * include a non-empty `approvedBy` field. Defaults to `false`.
   */
  strictAdapters?: boolean;
  /**
   * Optional map of newest published versions for `@agent-fabric/core`,
   * `@agent-fabric/models`, and `@agent-fabric/verify` (used for testing or
   * overriding the bundled minor version).
   */
  publishedVersions?: Partial<Record<CorePackageName, string>>;
}

export type CorePackageName = '@agent-fabric/core' | '@agent-fabric/models' | '@agent-fabric/verify';

const CORE_PACKAGE_NAMES: readonly CorePackageName[] = [
  '@agent-fabric/core',
  '@agent-fabric/models',
  '@agent-fabric/verify',
] as const;

const TAILWIND_CONFIG_CANDIDATES = [
  'tailwind.config.ts',
  'tailwind.config.js',
  'tailwind.config.mjs',
  'tailwind.config.cjs',
] as const;

const LAYOUT_CANDIDATES = [
  'src/app/layout.tsx',
  'app/layout.tsx',
  'src/app/layout.jsx',
  'app/layout.jsx',
] as const;

const UI_SOURCE_DIRS = ['src/app', 'src/components', 'app', 'components'] as const;
const CSS_SOURCE_DIRS = ['src/app', 'src/components', 'app', 'components', 'src/styles', 'styles'] as const;
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);
const CSS_EXTENSIONS = new Set(['.css']);
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'out', 'coverage', '__tests__', '.venv', 'venv', '__pycache__']);
const TEST_FILE_RE = /\.(?:test|spec)\.[jt]sx?$/i;

const FORBIDDEN_APPSHELL_SLOTS = ['sidebarHeader', 'sidebarFooter', 'topbar', 'header'] as const;

const RAW_TAILWIND_COLOR_RE =
  /(?<![A-Za-z0-9_-])(?:(?:[a-z0-9-]+:)*)(?:bg|text|border|ring|ring-offset|divide|from|via|to|fill|stroke|placeholder|decoration|outline|shadow|accent|caret)-(?:(?:white|black)(?:\/\d{1,3})?|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d{1,3})?|\[(?:#|rgb|hsl|oklch|oklab)[^\]]*\])(?![A-Za-z0-9_-])/g;

const ARBITRARY_SIZE_RE =
  /(?<![A-Za-z0-9_-])(?:(?:[a-z0-9-]+:)*)(?:w|min-w|max-w|h|min-h|max-h|size|p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y|space-x|space-y|text|rounded|top|right|bottom|left|inset)-\[(?!#|rgb|hsl|oklch|oklab)[^\]]+\](?![A-Za-z0-9_-])/g;

function scanTailwindTokensInText(
  file: string,
  line: number,
  text: string,
  severity: UiFindingSeverity,
  out: UiFinding[],
): void {
  for (const match of text.matchAll(RAW_TAILWIND_COLOR_RE)) {
    out.push({
      file,
      line,
      kind: 'raw-tailwind-color',
      severity,
      message: `raw Tailwind color class "${match[0]}" — prefer @agent-fabric/core tokens (af-light/af-dark/af-accent/af-status)`,
    });
  }
  for (const match of text.matchAll(ARBITRARY_SIZE_RE)) {
    out.push({
      file,
      line,
      kind: 'arbitrary-size-class',
      severity,
      message: `arbitrary-size class "${match[0]}" — prefer Tailwind scale or @agent-fabric/core primitives`,
    });
  }
}

function findTailwindTokenFindings(
  file: string,
  sf: ts.SourceFile,
  severity: UiFindingSeverity,
): UiFinding[] {
  const tsCompiler = getTs();
  const out: UiFinding[] = [];
  const visit = (node: ts.Node, inClassContext: boolean): void => {
    if (tsCompiler.isJsxAttribute(node)) {
      const attrName = node.name.getText(sf);
      if ((attrName === 'className' || attrName === 'class') && node.initializer) {
        visit(node.initializer, true);
      }
      return;
    }
    if (
      tsCompiler.isCallExpression(node) &&
      tsCompiler.isIdentifier(node.expression) &&
      (node.expression.text === 'cn' || node.expression.text === 'cx')
    ) {
      for (const arg of node.arguments) {
        visit(arg, true);
      }
      return;
    }
    if (inClassContext) {
      if (tsCompiler.isStringLiteralLike(node)) {
        scanTailwindTokensInText(file, lineOfNode(sf, node), node.text, severity, out);
        return;
      }
      if (tsCompiler.isTemplateExpression(node)) {
        scanTailwindTokensInText(file, lineOfNode(sf, node.head), node.head.text, severity, out);
        for (const span of node.templateSpans) {
          visit(span.expression, true);
          scanTailwindTokensInText(file, lineOfNode(sf, span.literal), span.literal.text, severity, out);
        }
        return;
      }
    }
    tsCompiler.forEachChild(node, (child) => visit(child, inClassContext));
  };
  visit(sf, false);
  return out;
}

const CSS_GLOBAL_SELECTOR_RE =
  /(?:^|[},{;])\s*(?::root\b|html(?:\.[A-Za-z0-9_-]+|\[[^\]]+\])?\b|body(?:\.[A-Za-z0-9_-]+|\[[^\]]+\])?\b|\*(?:::[a-z-]+)?)\s*(?:,|\{)/g;

const CSS_HEX_COLOR_RE =
  /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F_-])/g;

const CSS_FUNC_COLOR_RE =
  /(?<![A-Za-z0-9_-])(?:rgb|rgba|hsl|hsla|oklch|oklab)\s*\(([^)]*)\)/gi;

const CSS_COLOR_PROPERTY_RE =
  /^(?:color|background|background-color|background-image|border|border-top|border-right|border-bottom|border-left|border-color|border-top-color|border-right-color|border-bottom-color|border-left-color|outline|outline-color|fill|stroke|box-shadow|text-shadow|accent-color|caret-color|stop-color|flood-color|lighting-color|text-decoration-color|column-rule-color|--.+)$/i;

const CSS_NAMED_COLOR_RE =
  /\b(?:aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen)\b/gi;

function extractCssDeclarations(cleaned: string): Array<{ prop: string; value: string; offset: number }> {
  const results: Array<{ prop: string; value: string; offset: number }> = [];
  let i = 0;
  const n = cleaned.length;
  while (i < n) {
    if (cleaned[i] !== '{') {
      i += 1;
      continue;
    }
    i += 1;
    let blockDepth = 1;
    let declStart = i;
    let parenDepth = 0;
    let quote: string | null = null;
    while (i < n && blockDepth > 0) {
      const ch = cleaned[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '(') {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ')') {
        if (parenDepth > 0) parenDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === '{' && parenDepth === 0) {
        blockDepth += 1;
        declStart = i + 1;
        i += 1;
        continue;
      }
      if ((ch === ';' || ch === '}') && parenDepth === 0) {
        const segment = cleaned.slice(declStart, i);
        const colonIdx = segment.indexOf(':');
        if (colonIdx > 0) {
          const propRaw = segment.slice(0, colonIdx);
          const prop = propRaw.trim();
          const value = segment.slice(colonIdx + 1);
          if (prop && !prop.startsWith('@')) {
            const leadingWs = propRaw.length - propRaw.trimStart().length;
            results.push({ prop, value, offset: declStart + leadingWs });
          }
        }
        declStart = i + 1;
        if (ch === '}') {
          blockDepth -= 1;
        }
      }
      i += 1;
    }
  }
  return results;
}

/** Replaces comments with spaces while keeping line breaks intact for accurate line numbers. */
export function stripCommentsKeepLines(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i]!;
        out += c;
        i += 1;
        if (c === '\\' && i < n) {
          out += source[i]!;
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Strips CSS `/* ... * /` comments while keeping line breaks and string literals intact. */
export function stripCssCommentsKeepLines(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i]!;
        out += c;
        i += 1;
        if (c === '\\' && i < n) {
          out += source[i]!;
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function normalizeRelPath(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

interface UiExceptionEntry {
  file?: unknown;
  reason?: unknown;
  approvedBy?: unknown;
}

interface UiExceptionRecord {
  reason: string;
  approvedBy?: string;
}

function loadUiExceptions(
  dir: string,
  requireApprovedBy = false,
): { exceptions: Map<string, UiExceptionRecord>; error?: string } {
  const exceptions = new Map<string, UiExceptionRecord>();
  const configPath = join(dir, 'af-verify.json');
  if (!existsSync(configPath)) return { exceptions };

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    return {
      exceptions,
      error: `invalid af-verify.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!parsed || typeof parsed !== 'object') return { exceptions };
  const record = parsed as Record<string, unknown>;
  const uiCfg = record.ui;
  const rawList =
    uiCfg && typeof uiCfg === 'object' && Array.isArray((uiCfg as Record<string, unknown>).exceptions)
      ? ((uiCfg as Record<string, unknown>).exceptions as unknown[])
      : Array.isArray(record.uiExceptions)
        ? (record.uiExceptions as unknown[])
        : [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') {
      return { exceptions, error: 'invalid af-verify.json: ui.exceptions entries must be objects' };
    }
    const entry = item as UiExceptionEntry;
    if (typeof entry.file !== 'string' || entry.file.trim().length === 0) {
      return { exceptions, error: 'invalid af-verify.json: ui.exceptions entry missing file' };
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
      return {
        exceptions,
        error: `invalid af-verify.json: ui.exceptions entry for "${entry.file}" requires a non-empty reason`,
      };
    }
    const approvedBy =
      typeof entry.approvedBy === 'string' && entry.approvedBy.trim().length > 0
        ? entry.approvedBy.trim()
        : undefined;
    if (requireApprovedBy && !approvedBy) {
      return {
        exceptions,
        error: `invalid af-verify.json: ui.exceptions entry for "${entry.file}" requires approvedBy (who and when) with --strict-ui and --strict-adapters`,
      };
    }
    exceptions.set(normalizeRelPath(entry.file), {
      reason: entry.reason.trim(),
      approvedBy,
    });
  }

  return { exceptions };
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function collectFilesWithExtensions(
  rootDir: string,
  dirs: readonly string[],
  extensions: ReadonlySet<string>,
): string[] {
  const seen = new Set<string>();
  const results: string[] = [];

  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!st.isFile()) continue;
      if (!extensions.has(extname(name).toLowerCase())) continue;
      if (TEST_FILE_RE.test(name)) continue;
      const rel = normalizeRelPath(relative(rootDir, full));
      if (!seen.has(rel)) {
        seen.add(rel);
        results.push(rel);
      }
    }
  };

  for (const relDir of dirs) {
    const abs = join(rootDir, relDir);
    if (existsSync(abs)) walk(abs);
  }
  return results;
}

function collectUiFiles(rootDir: string): string[] {
  return collectFilesWithExtensions(rootDir, UI_SOURCE_DIRS, SOURCE_EXTENSIONS);
}

function collectCssFiles(rootDir: string): string[] {
  return collectFilesWithExtensions(rootDir, CSS_SOURCE_DIRS, CSS_EXTENSIONS);
}

function findDirectSidebarImports(sf: ts.SourceFile): number[] {
  const tsCompiler = getTs();
  const lines: number[] = [];

  for (const stmt of sf.statements) {
    if (
      !tsCompiler.isImportDeclaration(stmt) ||
      !tsCompiler.isStringLiteral(stmt.moduleSpecifier)
    ) {
      continue;
    }
    const mod = stmt.moduleSpecifier.text;
    if (mod !== '@agent-fabric/core' && !mod.startsWith('@agent-fabric/core/')) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;

    if (clause.name?.text === 'Sidebar') {
      lines.push(lineOfNode(sf, clause.name));
    }
    if (clause.namedBindings && tsCompiler.isNamedImports(clause.namedBindings)) {
      for (const spec of clause.namedBindings.elements) {
        if (spec.isTypeOnly) continue;
        const imported = (spec.propertyName ?? spec.name).text;
        if (imported === 'Sidebar') {
          lines.push(lineOfNode(sf, spec));
        }
      }
    }
  }

  return lines;
}

/** Extracts the attribute section of each `<AppShell ...>` JSX opening tag. */
function findAppShellSlotFindings(cleaned: string): Array<{ line: number; slot: string }> {
  const results: Array<{ line: number; slot: string }> = [];
  const tagStartRe = /<AppShell(?:\s|>|\/)/g;

  for (const match of cleaned.matchAll(tagStartRe)) {
    const start = match.index ?? 0;
    let i = start + '<AppShell'.length;
    let braceDepth = 0;
    let quote: string | null = null;
    while (i < cleaned.length) {
      const ch = cleaned[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (braceDepth > 0) braceDepth -= 1;
        i += 1;
        continue;
      }
      if (braceDepth === 0 && ch === '>') {
        break;
      }
      i += 1;
    }

    const attrs = cleaned.slice(start + '<AppShell'.length, i);
    for (const slot of FORBIDDEN_APPSHELL_SLOTS) {
      const slotRe = new RegExp(`(?<![A-Za-z0-9_$])${slot}\\s*=`, 'g');
      for (const slotMatch of attrs.matchAll(slotRe)) {
        const offset = start + '<AppShell'.length + (slotMatch.index ?? 0);
        results.push({ line: lineNumberAt(cleaned, offset), slot });
      }
    }
  }

  return results;
}

function jsxTagIdentifier(tag: ts.JsxTagNameExpression): string | undefined {
  const tsCompiler = getTs();
  return tsCompiler.isIdentifier(tag) ? tag.text : undefined;
}

function enclosingComponentName(node: ts.Node, fallback: string): string {
  const tsCompiler = getTs();
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (tsCompiler.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
    if (tsCompiler.isVariableDeclaration(cur) && tsCompiler.isIdentifier(cur.name)) {
      return cur.name.text;
    }
    if (tsCompiler.isClassDeclaration(cur) && cur.name) return cur.name.text;
    if (tsCompiler.isMethodDeclaration(cur) && tsCompiler.isIdentifier(cur.name)) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return fallback;
}

const CHROME_COMPONENT_NAME_RE =
  /(?:Chrome|Sidebar|NavDrawer|Drawer|Navbar|NavBar|SideNav|TopNav|AppNav|Shell)$/i;
const CHROME_FILE_PATH_RE =
  /(?:^|\/)(?:layout|chrome|app-chrome|sidebar|nav-drawer)\.[jt]sx?$/i;

function findCustomChromeDefinitions(rel: string, sf: ts.SourceFile): Array<{ line: number; name: string }> {
  const tsCompiler = getTs();
  const results: Array<{ line: number; name: string }> = [];
  const isChromeFile = CHROME_FILE_PATH_RE.test(rel);

  const visit = (node: ts.Node): void => {
    const tag = tsCompiler.isJsxElement(node)
      ? jsxTagIdentifier(node.openingElement.tagName)
      : tsCompiler.isJsxSelfClosingElement(node)
        ? jsxTagIdentifier(node.tagName)
        : undefined;
    if (tag === 'aside' || tag === 'nav') {
      const name = enclosingComponentName(node, `<${tag}>`);
      if (isChromeFile || CHROME_COMPONENT_NAME_RE.test(name)) {
        results.push({
          line: lineOfNode(sf, node),
          name,
        });
      }
      return;
    }
    tsCompiler.forEachChild(node, visit);
  };

  tsCompiler.forEachChild(sf, visit);
  return results;
}

function getTs(): typeof ts {
  const require = createRequire(import.meta.url);
  return require('typescript') as typeof ts;
}

function layoutRendersSuiteShell(dir: string, layoutRel: string): boolean {
  const ts = getTs();
  const root = resolve(dir);
  const configPath = ts.findConfigFile(root, ts.sys.fileExists);
  let options: ts.CompilerOptions = {};
  if (configPath && relative(root, configPath).split(/[\\/]/)[0] !== '..') {
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    options = ts.parseJsonConfigFileContent(config.config, ts.sys, root).options;
  }
  options = { ...options, allowJs: true, noLib: true, types: [], jsx: ts.JsxEmit.Preserve };
  const host = ts.createCompilerHost(options);
  host.resolveModuleNames = (names, containingFile) => names.map((name) => {
    const resolved = ts.resolveModuleName(name, containingFile, options, ts.sys).resolvedModule;
    if (!resolved) return undefined;
    const local = relative(root, resolved.resolvedFileName);
    return !isAbsolute(local) && local.split(/[\\/]/)[0] !== '..'
      && !local.split(/[\\/]/).includes('node_modules') ? resolved : undefined;
  });
  const filename = resolve(root, layoutRel);
  const program = ts.createProgram([filename], options, host);
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(filename);
  if (!source) return false;
  const active = new Set<ts.Node>();

  const coreImport = (node: ts.Node): string | undefined => {
    let declaration: ts.Node | undefined = node;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    if (
      !declaration ||
      !ts.isImportDeclaration(declaration) ||
      declaration.importClause?.isTypeOnly ||
      !ts.isStringLiteral(declaration.moduleSpecifier)
    ) {
      return undefined;
    }
    const spec = declaration.moduleSpecifier.text;
    return spec === '@agent-fabric/core/ui' || spec === '@agent-fabric/core/next' ? spec : undefined;
  };

  const isCoreShellName = (name: string, mod: string | undefined): boolean =>
    (mod === '@agent-fabric/core/ui' && name === 'SuiteShell') ||
    (mod === '@agent-fabric/core/next' && name === 'ServiceShell');

  const followsSymbol = (symbol: ts.Symbol | undefined): boolean => {
    if (!symbol) return false;
    for (const declaration of symbol.declarations ?? []) {
      if (
        ts.isImportSpecifier(declaration) &&
        !declaration.isTypeOnly &&
        isCoreShellName((declaration.propertyName ?? declaration.name).text, coreImport(declaration))
      ) {
        return true;
      }
      if (ts.isExportSpecifier(declaration)) {
        const exportedFrom = declaration.parent.parent;
        if (
          !declaration.isTypeOnly &&
          !exportedFrom.isTypeOnly &&
          exportedFrom.moduleSpecifier &&
          ts.isStringLiteral(exportedFrom.moduleSpecifier) &&
          isCoreShellName(
            (declaration.propertyName ?? declaration.name).text,
            exportedFrom.moduleSpecifier.text,
          )
        ) {
          return true;
        }
      }
    }
    if (symbol.flags & ts.SymbolFlags.Alias) {
      const target = checker.getAliasedSymbol(symbol);
      if (target !== symbol) return followsSymbol(target);
    }
    return (symbol.declarations ?? []).some((declaration) => visit(declaration));
  };

  const expressionRenders = (expression: ts.Expression | ts.JsxNamespacedName): boolean => {
    if (ts.isPropertyAccessExpression(expression)) {
      const namespace = checker.getSymbolAtLocation(expression.expression);
      if (
        namespace?.declarations?.some((declaration) => {
          const mod = ts.isNamespaceImport(declaration) ? coreImport(declaration) : undefined;
          return isCoreShellName(expression.name.text, mod);
        })
      ) {
        return true;
      }
    }
    return followsSymbol(checker.getSymbolAtLocation(expression));
  };

  const visit = (node: ts.Node): boolean => {
    if (active.has(node)) return false;
    active.add(node);
    let result = false;
    if (ts.isJsxElement(node)) {
      result = expressionRenders(node.openingElement.tagName)
        || node.children.some((child) => visit(child));
    } else if (ts.isJsxSelfClosingElement(node)) {
      result = expressionRenders(node.tagName);
    } else if (ts.isReturnStatement(node)) {
      result = !!node.expression && visit(node.expression);
    } else if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) {
      if (node.body) {
        if (ts.isBlock(node.body)) {
          const returnsShell = (child: ts.Node): boolean => {
            if (ts.isFunctionLike(child)) return false;
            return ts.isReturnStatement(child) ? visit(child)
              : !!ts.forEachChild(child, returnsShell);
          };
          result = !!ts.forEachChild(node.body, returnsShell);
        } else result = visit(node.body);
      }
    } else if (ts.isVariableDeclaration(node)) {
      result = !!node.initializer && visit(node.initializer);
    } else if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      result = expressionRenders(node);
    } else if (ts.isExportAssignment(node)) {
      result = visit(node.expression);
    } else {
      result = !!ts.forEachChild(node, visit);
    }
    active.delete(node);
    return result;
  };

  const module = checker.getSymbolAtLocation(source);
  return followsSymbol(module && checker.getExportsOfModule(module).find((symbol) => symbol.name === 'default'));
}

const RAW_ELEMENT_REPLACEMENTS: Record<string, string> = {
  button: 'Button from @agent-fabric/core/ui',
  input: 'Input from @agent-fabric/core/ui',
  select: 'Select from @agent-fabric/core/ui',
  textarea: 'Textarea from @agent-fabric/core/ui',
  table: 'DataTable from @agent-fabric/core/ui',
  dialog: 'Dialog or ConfirmDialog from @agent-fabric/core/ui',
};

const MAX_WIDTH_OR_MARGIN_RE = /\b(?:max-w-[^\s"']+|mx-auto|container)\b/;

function parseSourceFile(rel: string, raw: string): ts.SourceFile {
  const tsCompiler = getTs();
  const kind = rel.endsWith('.tsx')
    ? tsCompiler.ScriptKind.TSX
    : rel.endsWith('.jsx')
      ? tsCompiler.ScriptKind.JSX
      : rel.endsWith('.ts')
        ? tsCompiler.ScriptKind.TS
        : tsCompiler.ScriptKind.JS;
  return tsCompiler.createSourceFile(rel, raw, tsCompiler.ScriptTarget.Latest, true, kind);
}

function lineOfNode(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function hasUseClientDirective(sf: ts.SourceFile): boolean {
  const tsCompiler = getTs();
  const first = sf.statements[0];
  return (
    !!first &&
    tsCompiler.isExpressionStatement(first) &&
    tsCompiler.isStringLiteralLike(first.expression) &&
    first.expression.text === 'use client'
  );
}

function collectCoreImports(sf: ts.SourceFile): Array<{
  module: string;
  imported: string;
  localName: string;
  line: number;
  isTypeOnly: boolean;
}> {
  const tsCompiler = getTs();
  const imports: Array<{
    module: string;
    imported: string;
    localName: string;
    line: number;
    isTypeOnly: boolean;
  }> = [];
  for (const stmt of sf.statements) {
    if (!tsCompiler.isImportDeclaration(stmt) || !tsCompiler.isStringLiteral(stmt.moduleSpecifier)) continue;
    const mod = stmt.moduleSpecifier.text;
    if (!mod.startsWith('@agent-fabric/core')) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    const declTypeOnly = Boolean(clause.isTypeOnly);
    if (clause.namedBindings && tsCompiler.isNamedImports(clause.namedBindings)) {
      for (const spec of clause.namedBindings.elements) {
        const imported = (spec.propertyName ?? spec.name).text;
        const localName = spec.name.text;
        imports.push({
          module: mod,
          imported,
          localName,
          line: lineOfNode(sf, spec),
          isTypeOnly: declTypeOnly || Boolean(spec.isTypeOnly),
        });
      }
    }
  }
  return imports;
}

function checkStrictRootLayout(dir: string, layoutRel: string): UiFinding[] {
  const tsCompiler = getTs();
  let raw: string;
  try {
    raw = readFileSync(join(dir, layoutRel), 'utf8');
  } catch {
    return [];
  }
  const sf = parseSourceFile(layoutRel, raw);
  const imports = collectCoreImports(sf);
  const findings: UiFinding[] = [];

  const serviceMetaLocal = imports.find(
    (i) => !i.isTypeOnly && i.module === '@agent-fabric/core/icons' && i.imported === 'serviceMetadata',
  )?.localName;
  const serviceDocLocal = imports.find(
    (i) =>
      !i.isTypeOnly &&
      (i.module === '@agent-fabric/core/next/document' || i.module === '@agent-fabric/core/next') &&
      i.imported === 'ServiceDocument',
  )?.localName;

  let usesServiceMetadata = false;
  let rendersServiceDocument = false;
  let metadataExportLine: number | undefined;

  const visit = (node: ts.Node): void => {
    if (
      tsCompiler.isVariableDeclaration(node) &&
      tsCompiler.isIdentifier(node.name) &&
      node.name.text === 'metadata'
    ) {
      metadataExportLine = lineOfNode(sf, node);
    }
    if (serviceMetaLocal && tsCompiler.isCallExpression(node) && tsCompiler.isIdentifier(node.expression)) {
      if (node.expression.text === serviceMetaLocal) usesServiceMetadata = true;
    }
    if (tsCompiler.isPropertyAssignment(node) || tsCompiler.isShorthandPropertyAssignment(node)) {
      const propName = tsCompiler.isIdentifier(node.name)
        ? node.name.text
        : tsCompiler.isStringLiteral(node.name)
          ? node.name.text
          : undefined;
      if (propName === 'icons' || propName === 'manifest' || propName === 'themeColor') {
        const corePart =
          propName === 'themeColor'
            ? 'serviceViewport from @agent-fabric/core/icons'
            : 'serviceMetadata from @agent-fabric/core/icons';
        findings.push({
          file: layoutRel,
          line: lineOfNode(sf, node),
          kind: 'own-layout-metadata',
          severity: 'error',
          message: `root layout defines own "${propName}"; use ${corePart}`,
        });
      }
    }
    if (tsCompiler.isJsxOpeningElement(node) || tsCompiler.isJsxSelfClosingElement(node)) {
      const tag = tsCompiler.isIdentifier(node.tagName) ? node.tagName.text : undefined;
      if (tag && serviceDocLocal && tag === serviceDocLocal) {
        rendersServiceDocument = true;
      }
      if (tag === 'html' || tag === 'body' || tag === 'ThemeProvider') {
        findings.push({
          file: layoutRel,
          line: lineOfNode(sf, node),
          kind: 'own-document-wrapper',
          severity: 'error',
          message: `root layout renders <${tag}> directly; use ServiceDocument from @agent-fabric/core/next/document`,
        });
      }
    }
    tsCompiler.forEachChild(node, visit);
  };
  visit(sf);

  if (!usesServiceMetadata) {
    findings.push({
      file: layoutRel,
      line: metadataExportLine ?? 1,
      kind: 'missing-service-metadata',
      severity: 'error',
      message: 'root layout must use serviceMetadata from @agent-fabric/core/icons',
    });
  }
  if (!rendersServiceDocument) {
    findings.push({
      file: layoutRel,
      line: 1,
      kind: 'missing-service-document',
      severity: 'error',
      message: 'root layout must render ServiceDocument from @agent-fabric/core/next/document',
    });
  }
  return findings;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  const tsCompiler = getTs();
  let cur = expr;
  while (
    tsCompiler.isParenthesizedExpression(cur) ||
    tsCompiler.isAsExpression(cur) ||
    tsCompiler.isSatisfiesExpression(cur) ||
    tsCompiler.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function findObjectProperty(
  obj: ts.ObjectLiteralExpression,
  propName: string,
): ts.ObjectLiteralElementLike | undefined {
  const tsCompiler = getTs();
  return obj.properties.find((prop) => {
    if (
      !tsCompiler.isPropertyAssignment(prop) &&
      !tsCompiler.isShorthandPropertyAssignment(prop)
    ) {
      return false;
    }
    const name = tsCompiler.isIdentifier(prop.name)
      ? prop.name.text
      : tsCompiler.isStringLiteral(prop.name)
        ? prop.name.text
        : undefined;
    return name === propName;
  });
}

function checkCustomPageTitles(rel: string, raw: string): UiFinding[] {
  const tsCompiler = getTs();
  const sf = parseSourceFile(rel, raw);
  const imports = collectCoreImports(sf);
  const serviceMetaLocals = new Set(
    imports
      .filter((i) => !i.isTypeOnly && i.module === '@agent-fabric/core/icons' && i.imported === 'serviceMetadata')
      .map((i) => i.localName),
  );
  const findings: UiFinding[] = [];

  const checkReturnedObjectTitles = (node: ts.Node): void => {
    if (tsCompiler.isReturnStatement(node) && node.expression) {
      const expr = unwrapExpression(node.expression);
      if (tsCompiler.isObjectLiteralExpression(expr)) {
        const titleProp = findObjectProperty(expr, 'title');
        if (titleProp) {
          findings.push({
            file: rel,
            line: lineOfNode(sf, titleProp),
            kind: 'custom-page-title',
            severity: 'error',
            message: 'generateMetadata defines custom "title"; use serviceMetadata or pageMetadata from @agent-fabric/core/icons',
          });
        }
      }
    }
    tsCompiler.forEachChild(node, checkReturnedObjectTitles);
  };

  const visit = (node: ts.Node): void => {
    if (tsCompiler.isJsxOpeningElement(node) || tsCompiler.isJsxSelfClosingElement(node)) {
      const tag = tsCompiler.isIdentifier(node.tagName) ? node.tagName.text : undefined;
      if (tag === 'title') {
        findings.push({
          file: rel,
          line: lineOfNode(sf, node),
          kind: 'custom-page-title',
          severity: 'error',
          message: 'custom <title> tag is forbidden; use serviceMetadata or pageMetadata from @agent-fabric/core/icons',
        });
      }
    }

    if (
      tsCompiler.isCallExpression(node) &&
      tsCompiler.isIdentifier(node.expression) &&
      serviceMetaLocals.has(node.expression.text) &&
      node.arguments.length >= 2
    ) {
      const optionsArg = unwrapExpression(node.arguments[1]!);
      if (tsCompiler.isObjectLiteralExpression(optionsArg)) {
        const titleProp = findObjectProperty(optionsArg, 'title');
        if (titleProp) {
          findings.push({
            file: rel,
            line: lineOfNode(sf, titleProp),
            kind: 'custom-page-title',
            severity: 'error',
            message:
              'serviceMetadata() does not allow custom "title"; let core set "<service>" and use pageMetadata(pageName) on sub-pages',
          });
        }
      }
    }

    if (
      tsCompiler.isVariableDeclaration(node) &&
      tsCompiler.isIdentifier(node.name) &&
      node.name.text === 'metadata' &&
      node.initializer
    ) {
      const init = unwrapExpression(node.initializer);
      if (tsCompiler.isObjectLiteralExpression(init)) {
        const titleProp = findObjectProperty(init, 'title');
        if (titleProp) {
          findings.push({
            file: rel,
            line: lineOfNode(sf, titleProp),
            kind: 'custom-page-title',
            severity: 'error',
            message:
              'metadata defines custom "title"; use serviceMetadata or pageMetadata from @agent-fabric/core/icons',
          });
        }
      }
    }

    if (
      tsCompiler.isFunctionDeclaration(node) &&
      node.name?.text === 'generateMetadata' &&
      node.body
    ) {
      checkReturnedObjectTitles(node.body);
    }

    if (
      tsCompiler.isVariableDeclaration(node) &&
      tsCompiler.isIdentifier(node.name) &&
      node.name.text === 'generateMetadata' &&
      node.initializer
    ) {
      const init = unwrapExpression(node.initializer);
      if (tsCompiler.isArrowFunction(init) || tsCompiler.isFunctionExpression(init)) {
        if (tsCompiler.isBlock(init.body)) {
          checkReturnedObjectTitles(init.body);
        } else {
          const expr = unwrapExpression(init.body);
          if (tsCompiler.isObjectLiteralExpression(expr)) {
            const titleProp = findObjectProperty(expr, 'title');
            if (titleProp) {
              findings.push({
                file: rel,
                line: lineOfNode(sf, titleProp),
                kind: 'custom-page-title',
                severity: 'error',
                message:
                  'generateMetadata defines custom "title"; use serviceMetadata or pageMetadata from @agent-fabric/core/icons',
              });
            }
          }
        }
      }
    }

    tsCompiler.forEachChild(node, visit);
  };

  visit(sf);
  return findings;
}

function isReturnedRootJsx(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): boolean {
  const tsCompiler = getTs();
  let cur: ts.Node = tsCompiler.isJsxOpeningElement(node) ? node.parent : node;
  while (cur.parent && tsCompiler.isParenthesizedExpression(cur.parent)) {
    cur = cur.parent;
  }
  return Boolean(
    cur.parent && (tsCompiler.isReturnStatement(cur.parent) || tsCompiler.isArrowFunction(cur.parent)),
  );
}

function hasExportModifier(node: ts.Node): boolean {
  const tsCompiler = getTs();
  if (!tsCompiler.canHaveModifiers(node)) return false;
  return Boolean(
    tsCompiler.getModifiers(node)?.some((m) => m.kind === tsCompiler.SyntaxKind.ExportKeyword),
  );
}

function checkStrictUiFile(
  rel: string,
  raw: string,
  hasApprovedException: boolean,
): { suppressable: UiFinding[]; unapprovedOwn: UiFinding[]; usedApprovedException: boolean } {
  const tsCompiler = getTs();
  const sf = parseSourceFile(rel, raw);
  const imports = collectCoreImports(sf);
  const findings: UiFinding[] = [];
  const unapprovedOwn: UiFinding[] = [];
  let usedApprovedException = false;
  const isClient = hasUseClientDirective(sf);

  if (!isClient) {
    for (const imp of imports) {
      if (!imp.isTypeOnly && imp.module === '@agent-fabric/core/ui' && /^[a-z]/.test(imp.imported)) {
        findings.push({
          file: rel,
          line: imp.line,
          kind: 'server-client-helper-import',
          severity: 'error',
          message: `file without 'use client' imports "${imp.imported}" from @agent-fabric/core/ui (causes 500); add 'use client' or use server-safe helpers from @agent-fabric/core/icons or @agent-fabric/core/next`,
        });
      }
    }
  }

  const suiteShellLocals = new Set(
    imports
      .filter((i) => !i.isTypeOnly && i.module === '@agent-fabric/core/ui' && i.imported === 'SuiteShell')
      .map((i) => i.localName),
  );
  for (const imp of imports) {
    if (!imp.isTypeOnly && imp.module === '@agent-fabric/core/ui' && imp.imported === 'SuiteShell') {
      findings.push({
        file: rel,
        line: imp.line,
        kind: 'direct-suite-shell',
        severity: 'error',
        message: 'SuiteShell used directly; use ServiceShell from @agent-fabric/core/next',
      });
    }
  }

  const settingsPageImp = imports.find(
    (i) => !i.isTypeOnly && i.module === '@agent-fabric/core/ui' && i.imported === 'SettingsPage',
  );
  const standardSectionsLocal = imports.find(
    (i) =>
      !i.isTypeOnly &&
      i.module === '@agent-fabric/core/ui' &&
      i.imported === 'standardSettingsSections',
  )?.localName;
  const coreUiNamespaces = new Set(
    imports
      .filter((i) => !i.isTypeOnly && i.module === '@agent-fabric/core/ui' && i.imported === '*')
      .map((i) => i.localName),
  );
  const pageMetaLocals = new Set(
    imports
      .filter((i) => !i.isTypeOnly && i.module === '@agent-fabric/core/icons' && i.imported === 'pageMetadata')
      .map((i) => i.localName),
  );
  const iconsNamespaces = new Set(
    imports
      .filter((i) => !i.isTypeOnly && i.module === '@agent-fabric/core/icons' && i.imported === '*')
      .map((i) => i.localName),
  );
  let callsStandardSections = false;
  let settingsPageTagLine: number | undefined;
  const standardSectionsVars = new Set<string>();

  const isStandardSectionsCall = (node: ts.Node): node is ts.CallExpression => {
    if (!tsCompiler.isCallExpression(node)) return false;
    if (
      standardSectionsLocal &&
      tsCompiler.isIdentifier(node.expression) &&
      node.expression.text === standardSectionsLocal
    ) {
      return true;
    }
    if (
      tsCompiler.isPropertyAccessExpression(node.expression) &&
      tsCompiler.isIdentifier(node.expression.expression) &&
      coreUiNamespaces.has(node.expression.expression.text) &&
      node.expression.name.text === 'standardSettingsSections'
    ) {
      return true;
    }
    return false;
  };

  const isStandardSectionsExpr = (expr: ts.Expression): boolean => {
    const e = unwrapExpression(expr);
    if (isStandardSectionsCall(e)) return true;
    if (tsCompiler.isIdentifier(e) && standardSectionsVars.has(e.text)) return true;
    if (
      tsCompiler.isCallExpression(e) &&
      tsCompiler.isPropertyAccessExpression(e.expression) &&
      ['filter', 'map', 'slice', 'concat'].includes(e.expression.name.text)
    ) {
      return isStandardSectionsExpr(e.expression.expression);
    }
    return false;
  };

  const objectOverridesRender = (obj: ts.ObjectLiteralExpression): boolean => {
    if (findObjectProperty(obj, 'render')) return true;
    return obj.properties.some(
      (prop) =>
        tsCompiler.isMethodDeclaration(prop) &&
        tsCompiler.isIdentifier(prop.name) &&
        prop.name.text === 'render',
    );
  };

  const callbackOverridesRender = (cb: ts.Node): boolean => {
    let found = false;
    const walk = (n: ts.Node): void => {
      if (found) return;
      if (tsCompiler.isObjectLiteralExpression(n) && objectOverridesRender(n)) {
        found = true;
        return;
      }
      if (
        tsCompiler.isBinaryExpression(n) &&
        n.operatorToken.kind === tsCompiler.SyntaxKind.EqualsToken &&
        tsCompiler.isPropertyAccessExpression(n.left) &&
        n.left.name.text === 'render'
      ) {
        found = true;
        return;
      }
      if (
        tsCompiler.isCallExpression(n) &&
        tsCompiler.isPropertyAccessExpression(n.expression) &&
        tsCompiler.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === 'Object' &&
        n.expression.name.text === 'assign'
      ) {
        for (const arg of n.arguments.slice(1)) {
          const u = unwrapExpression(arg);
          if (tsCompiler.isObjectLiteralExpression(u) && objectOverridesRender(u)) {
            found = true;
            return;
          }
        }
      }
      tsCompiler.forEachChild(n, walk);
    };
    walk(cb);
    return found;
  };

  const isPageOrLayout = /^(?:page|layout)\.[jt]sx?$/i.test(basename(rel));
  const isNextAppPage =
    /^(?:src\/)?app\/(?:.*\/)?page\.[jt]sx?$/i.test(rel) &&
    !/^(?:src\/)?app\/api(?:\/|$)/i.test(rel);

  const containsPageMetadataCall = (node: ts.Node): boolean => {
    let found = false;
    const walk = (n: ts.Node): void => {
      if (found) return;
      if (tsCompiler.isCallExpression(n)) {
        if (tsCompiler.isIdentifier(n.expression) && pageMetaLocals.has(n.expression.text)) {
          found = true;
          return;
        }
        if (
          tsCompiler.isPropertyAccessExpression(n.expression) &&
          tsCompiler.isIdentifier(n.expression.expression) &&
          iconsNamespaces.has(n.expression.expression.text) &&
          n.expression.name.text === 'pageMetadata'
        ) {
          found = true;
          return;
        }
      }
      tsCompiler.forEachChild(n, walk);
    };
    walk(node);
    return found;
  };

  if (isNextAppPage) {
    const namedExports = new Set<string>();
    for (const stmt of sf.statements) {
      if (
        tsCompiler.isExportDeclaration(stmt) &&
        !stmt.moduleSpecifier &&
        stmt.exportClause &&
        tsCompiler.isNamedExports(stmt.exportClause)
      ) {
        for (const spec of stmt.exportClause.elements) {
          namedExports.add(spec.name.text);
        }
      }
    }

    let hasValidPageMetadata = false;
    for (const stmt of sf.statements) {
      if (tsCompiler.isVariableStatement(stmt)) {
        const isExported = hasExportModifier(stmt);
        for (const decl of stmt.declarationList.declarations) {
          if (!tsCompiler.isIdentifier(decl.name)) continue;
          const name = decl.name.text;
          if (
            (name === 'metadata' || name === 'generateMetadata') &&
            (isExported || namedExports.has(name)) &&
            decl.initializer &&
            containsPageMetadataCall(decl.initializer)
          ) {
            hasValidPageMetadata = true;
          }
        }
      } else if (tsCompiler.isFunctionDeclaration(stmt) && stmt.name) {
        const name = stmt.name.text;
        if (
          name === 'generateMetadata' &&
          (hasExportModifier(stmt) || namedExports.has(name)) &&
          stmt.body &&
          containsPageMetadataCall(stmt.body)
        ) {
          hasValidPageMetadata = true;
        }
      }
    }

    if (!hasValidPageMetadata) {
      findings.push({
        file: rel,
        line: 1,
        kind: 'missing-page-metadata',
        severity: 'error',
        message:
          'Next.js page must export metadata or generateMetadata calling pageMetadata(...) from @agent-fabric/core/icons',
      });
    }
  }

  const checkWrapperClassAttr = (attr: ts.JsxAttribute): void => {
    if (attr.name.getText(sf) !== 'className' || !attr.initializer) return;
    let text: string | undefined;
    if (tsCompiler.isStringLiteral(attr.initializer)) {
      text = attr.initializer.text;
    } else if (
      tsCompiler.isJsxExpression(attr.initializer) &&
      attr.initializer.expression &&
      tsCompiler.isStringLiteralLike(attr.initializer.expression)
    ) {
      text = attr.initializer.expression.text;
    }
    if (text && MAX_WIDTH_OR_MARGIN_RE.test(text)) {
      findings.push({
        file: rel,
        line: lineOfNode(sf, attr),
        kind: 'page-max-width-wrapper',
        severity: 'error',
        message:
          'page or layout sets max-width or side margins around whole content; use PageLayout from @agent-fabric/core/ui',
      });
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      tsCompiler.isVariableDeclaration(node) &&
      tsCompiler.isIdentifier(node.name) &&
      node.initializer &&
      isStandardSectionsCall(unwrapExpression(node.initializer))
    ) {
      standardSectionsVars.add(node.name.text);
    }

    if (isStandardSectionsCall(node)) {
      callsStandardSections = true;
      if (node.arguments.length >= 1) {
        const arg0 = unwrapExpression(node.arguments[0]!);
        if (tsCompiler.isObjectLiteralExpression(arg0)) {
          const ownProp = findObjectProperty(arg0, 'own');
          if (ownProp) {
            let isEmpty = false;
            if (tsCompiler.isPropertyAssignment(ownProp)) {
              const init = unwrapExpression(ownProp.initializer);
              if (
                (tsCompiler.isIdentifier(init) && init.text === 'undefined') ||
                (tsCompiler.isArrayLiteralExpression(init) && init.elements.length === 0)
              ) {
                isEmpty = true;
              }
            }
            if (!isEmpty) {
              if (hasApprovedException) {
                usedApprovedException = true;
              } else {
                unapprovedOwn.push({
                  file: rel,
                  line: lineOfNode(sf, ownProp),
                  kind: 'unapproved-own-settings-sections',
                  severity: 'error',
                  message:
                    'standardSettingsSections() "own" sections require an approved ui.exceptions entry in af-verify.json (with reason and approvedBy)',
                });
              }
            }
          }
        }
      }
    }

    if (
      tsCompiler.isCallExpression(node) &&
      tsCompiler.isPropertyAccessExpression(node.expression) &&
      isStandardSectionsExpr(node.expression.expression)
    ) {
      const methodName = node.expression.name.text;
      if (methodName === 'filter') {
        findings.push({
          file: rel,
          line: lineOfNode(sf, node.expression.name),
          kind: 'filtered-standard-settings-sections',
          severity: 'error',
          message:
            'filtering standardSettingsSections() with .filter() is forbidden; configure visibility via standardSettingsSections() options',
        });
      } else if (
        methodName === 'map' &&
        node.arguments.length >= 1 &&
        callbackOverridesRender(unwrapExpression(node.arguments[0]!))
      ) {
        findings.push({
          file: rel,
          line: lineOfNode(sf, node.expression.name),
          kind: 'replaced-standard-settings-render',
          severity: 'error',
          message: 'replacing render() on standardSettingsSections() with .map() is forbidden',
        });
      }
    }

    if (tsCompiler.isJsxOpeningElement(node) || tsCompiler.isJsxSelfClosingElement(node)) {
      const tag = tsCompiler.isIdentifier(node.tagName) ? node.tagName.text : undefined;
      if (tag) {
        if (suiteShellLocals.has(tag)) {
          findings.push({
            file: rel,
            line: lineOfNode(sf, node),
            kind: 'direct-suite-shell',
            severity: 'error',
            message: 'SuiteShell used directly; use ServiceShell from @agent-fabric/core/next',
          });
        }
        if (settingsPageImp && tag === settingsPageImp.localName) {
          settingsPageTagLine ??= lineOfNode(sf, node);
        }
        const replacement = RAW_ELEMENT_REPLACEMENTS[tag];
        if (replacement) {
          findings.push({
            file: rel,
            line: lineOfNode(sf, node),
            kind: 'raw-html-element',
            severity: 'error',
            message: `raw <${tag}> element used; use ${replacement}`,
          });
        }
        if (isPageOrLayout && isReturnedRootJsx(node)) {
          for (const prop of node.attributes.properties) {
            if (tsCompiler.isJsxAttribute(prop)) checkWrapperClassAttr(prop);
          }
        }
      }
    }

    if (
      tsCompiler.isPropertyAccessExpression(node) &&
      tsCompiler.isIdentifier(node.expression) &&
      (node.expression.text === 'window' || node.expression.text === 'globalThis') &&
      (node.name.text === 'confirm' || node.name.text === 'alert')
    ) {
      findings.push({
        file: rel,
        line: lineOfNode(sf, node),
        kind: 'raw-window-dialog',
        severity: 'error',
        message: `${node.expression.text}.${node.name.text}() used; use ConfirmDialog or Dialog from @agent-fabric/core/ui`,
      });
    }

    tsCompiler.forEachChild(node, visit);
  };
  visit(sf);

  if (settingsPageImp && !callsStandardSections) {
    findings.push({
      file: rel,
      line: settingsPageTagLine ?? settingsPageImp.line,
      kind: 'settings-without-standard-sections',
      severity: 'error',
      message: 'SettingsPage used without standardSettingsSections from @agent-fabric/core/ui',
    });
  }

  return { suppressable: findings, unapprovedOwn, usedApprovedException };
}

function checkTailwindConfig(dir: string): UiFinding[] {
  const tsCompiler = getTs();
  const rel = TAILWIND_CONFIG_CANDIDATES.find((candidate) => existsSync(join(dir, candidate)));
  if (!rel) return [];
  let raw: string;
  try {
    raw = readFileSync(join(dir, rel), 'utf8');
  } catch {
    return [];
  }
  const sf = parseSourceFile(rel, raw);
  let importedName: string | undefined;
  for (const stmt of sf.statements) {
    if (
      tsCompiler.isImportDeclaration(stmt) &&
      tsCompiler.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === '@agent-fabric/core/tailwind' &&
      stmt.importClause?.namedBindings &&
      tsCompiler.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const spec of stmt.importClause.namedBindings.elements) {
        if ((spec.propertyName ?? spec.name).text === 'serviceTailwindConfig') {
          importedName = spec.name.text;
        }
      }
    }
  }

  const isAllowedConfigCall = (expr: ts.Expression): boolean => {
    if (!importedName || !tsCompiler.isCallExpression(expr)) return false;
    if (!tsCompiler.isIdentifier(expr.expression) || expr.expression.text !== importedName) return false;
    if (expr.arguments.length === 0) return true;
    if (expr.arguments.length > 1) return false;
    const arg = expr.arguments[0]!;
    if (!tsCompiler.isObjectLiteralExpression(arg)) return false;
    return arg.properties.every((prop) => {
      if (!tsCompiler.isPropertyAssignment(prop) && !tsCompiler.isShorthandPropertyAssignment(prop)) return false;
      const name = tsCompiler.isIdentifier(prop.name) ? prop.name.text : undefined;
      return name === 'content';
    });
  };

  let valid = false;
  let exportLine = 1;
  for (const stmt of sf.statements) {
    if (tsCompiler.isExportAssignment(stmt) && !stmt.isExportEquals) {
      exportLine = lineOfNode(sf, stmt);
      valid = isAllowedConfigCall(stmt.expression);
      break;
    }
    if (
      tsCompiler.isExpressionStatement(stmt) &&
      tsCompiler.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === tsCompiler.SyntaxKind.EqualsToken &&
      stmt.expression.left.getText(sf) === 'module.exports'
    ) {
      exportLine = lineOfNode(sf, stmt);
      valid = isAllowedConfigCall(stmt.expression.right);
      break;
    }
  }

  if (valid) return [];
  return [
    {
      file: rel,
      line: exportLine,
      kind: 'invalid-tailwind-config',
      severity: 'error',
      message: `${rel} must export serviceTailwindConfig({ content: [...] }) from @agent-fabric/core/tailwind`,
    },
  ];
}

function collectRootLayoutCssImports(dir: string, layoutRel: string): Set<string> {
  const tsCompiler = getTs();
  const imported = new Set<string>();
  let raw: string;
  try {
    raw = readFileSync(join(dir, layoutRel), 'utf8');
  } catch {
    return imported;
  }
  const sf = parseSourceFile(layoutRel, raw);
  const layoutDir = dirname(join(dir, layoutRel));

  const addSpec = (spec: string): void => {
    if (!spec.toLowerCase().endsWith('.css')) return;
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const relCss = relative(dir, resolve(layoutDir, spec)).replace(/\\/g, '/');
      if (relCss && !relCss.startsWith('..')) imported.add(relCss);
      return;
    }
    if (spec.startsWith('@/') || spec.startsWith('~/')) {
      const sub = spec.slice(2);
      if (existsSync(join(dir, 'src', sub))) {
        imported.add(`src/${sub}`.replace(/\\/g, '/'));
      } else if (existsSync(join(dir, sub))) {
        imported.add(sub.replace(/\\/g, '/'));
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      tsCompiler.isImportDeclaration(node) &&
      !node.importClause?.isTypeOnly &&
      tsCompiler.isStringLiteral(node.moduleSpecifier)
    ) {
      addSpec(node.moduleSpecifier.text);
    } else if (
      tsCompiler.isCallExpression(node) &&
      tsCompiler.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1 &&
      tsCompiler.isStringLiteral(node.arguments[0]!)
    ) {
      addSpec(node.arguments[0]!.text);
    }
    tsCompiler.forEachChild(node, visit);
  };

  tsCompiler.forEachChild(sf, visit);
  return imported;
}

function checkStrictGlobalsCss(
  rel: string,
  cleaned: string,
  layoutCssFiles: ReadonlySet<string>,
): UiFinding[] {
  const normalizedRel = rel.replace(/\\/g, '/');
  if (basename(rel).toLowerCase() !== 'globals.css' && !layoutCssFiles.has(normalizedRel)) {
    return [];
  }
  const fileLabel = basename(rel);
  const findings: UiFinding[] = [];
  const lines = cleaned.split(/\r?\n/);
  const allowedCoreImport =
    /^@import\s+(?:url\s*\(\s*)?(['"])@agent-fabric\/core\/styles(?:\.css)?\1\s*\)?\s*;$/;
  const allowedTailwind = /^@tailwind\s+(?:base|components|utilities)\s*;$/;
  let hasCoreImport = false;
  lines.forEach((lineText, idx) => {
    const trimmed = lineText.trim();
    if (!trimmed) return;
    if (allowedCoreImport.test(trimmed)) {
      hasCoreImport = true;
      return;
    }
    if (allowedTailwind.test(trimmed)) return;
    findings.push({
      file: rel,
      line: idx + 1,
      kind: 'invalid-globals-css',
      severity: 'error',
      message:
        `${fileLabel} may only import @agent-fabric/core/styles.css and @tailwind directives`,
    });
  });
  if (!hasCoreImport) {
    findings.push({
      file: rel,
      line: 1,
      kind: 'invalid-globals-css',
      severity: 'error',
      message: `${fileLabel} must import @agent-fabric/core/styles.css`,
    });
  }
  return findings;
}

function readOwnVerifyVersion(): string {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.4.1';
  } catch {
    return '0.4.1';
  }
}

function parseMinorTuple(version: string): [number, number] | undefined {
  const match = /(\d+)\.(\d+)/.exec(version);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2])];
}

function checkCorePackageVersions(
  dir: string,
  publishedVersions?: Partial<Record<CorePackageName, string>>,
): UiFinding[] {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(pkgPath, 'utf8');
  } catch {
    return [];
  }
  let parsed: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return [];
  }

  const fallbackVersion = readOwnVerifyVersion();
  const lines = raw.split(/\r?\n/);
  const findings: UiFinding[] = [];

  for (const pkgName of CORE_PACKAGE_NAMES) {
    const declared = parsed.dependencies?.[pkgName] ?? parsed.devDependencies?.[pkgName];
    if (!declared || declared.startsWith('workspace:') || declared.startsWith('file:')) continue;
    const declaredMinor = parseMinorTuple(declared);
    const latestStr = publishedVersions?.[pkgName] ?? fallbackVersion;
    const latestMinor = parseMinorTuple(latestStr);
    if (!declaredMinor || !latestMinor) continue;
    const isOlder =
      declaredMinor[0] < latestMinor[0] ||
      (declaredMinor[0] === latestMinor[0] && declaredMinor[1] < latestMinor[1]);
    if (!isOlder) continue;
    const lineIdx = lines.findIndex((line) => line.includes(`"${pkgName}"`));
    findings.push({
      file: 'package.json',
      line: lineIdx >= 0 ? lineIdx + 1 : 1,
      kind: 'outdated-core-package',
      severity: 'warning',
      message: `${pkgName} (${declared}) is older than newest published minor ${latestMinor[0]}.${latestMinor[1]} (${latestStr})`,
    });
  }

  return findings;
}

interface CorePartCatalogEntry {
  category: string;
  name: string;
  subpath: string;
  description: string;
}

const CORE_PARTS_CATALOG: readonly CorePartCatalogEntry[] = [
  { category: 'screens', name: 'ServiceShell', subpath: '@agent-fabric/core/next', description: 'Canonical service app frame with navigation, user menu, and health status' },
  { category: 'screens', name: 'ServiceDocument', subpath: '@agent-fabric/core/next/document', description: 'Canonical root HTML/body/ThemeProvider wrapper' },
  { category: 'screens', name: 'LoginScreen', subpath: '@agent-fabric/core/ui', description: 'Shared local and OIDC sign-in screen' },
  { category: 'screens', name: 'SettingsPage', subpath: '@agent-fabric/core/ui', description: 'Query-driven settings page shell with responsive section navigation' },
  { category: 'screens', name: 'LocalUsersPanel', subpath: '@agent-fabric/core/ui', description: 'Local user management table and password reset dialogs' },
  { category: 'screens', name: 'AssistantChat', subpath: '@agent-fabric/core/ui', description: 'Streaming assistant chat interface for SSE agent responses' },
  { category: 'settings sections', name: 'standardSettingsSections', subpath: '@agent-fabric/core/ui', description: 'Standard ordered suite settings section builder' },
  { category: 'settings sections', name: 'AuthenticationSection', subpath: '@agent-fabric/core/ui', description: 'Sign-in status, password change, and local user administration section' },
  { category: 'settings sections', name: 'ApiKeysPanel', subpath: '@agent-fabric/core/ui', description: 'API key creation, listing, and revocation settings section' },
  { category: 'settings sections', name: 'ModelRolesPanel', subpath: '@agent-fabric/core/ui', description: 'Model role assignment and testing settings section' },
  { category: 'settings sections', name: 'ProvidersPanel', subpath: '@agent-fabric/core/ui', description: 'AI provider configuration and testing settings section' },
  { category: 'settings sections', name: 'McpServersPanel', subpath: '@agent-fabric/core/ui', description: 'External MCP server registration and tool testing section' },
  { category: 'settings sections', name: 'AuditPanel', subpath: '@agent-fabric/core/ui', description: 'Admin-only audit log viewer settings section' },
  { category: 'settings sections', name: 'AgentsPanel', subpath: '@agent-fabric/core/ui', description: 'Built-in agents: on or off, additional instructions, model role' },
  { category: 'screens', name: 'AssistantPage', subpath: '@agent-fabric/core/ui', description: 'Assistant chat with settings proposals to apply or reject' },
  { category: 'auth', name: 'createOidcClient', subpath: '@agent-fabric/core/auth', description: 'OIDC discovery, PKCE login, callback verification, and role mapping' },
  { category: 'auth', name: 'createSessionManager', subpath: '@agent-fabric/core/auth', description: 'Signed HTTP-only session cookie manager' },
  { category: 'auth', name: 'assertCsrf', subpath: '@agent-fabric/core/auth', description: 'Origin/Referer CSRF guard for state-changing requests' },
  { category: 'auth', name: 'authenticateApiKey', subpath: '@agent-fabric/core/auth', description: 'Bearer API key lookup, hash verification, and scope resolution' },
  { category: 'auth', name: 'createLocalSessionAuthenticator', subpath: '@agent-fabric/core/auth', description: 'Local user cookie session authenticator with revocation checks' },
  { category: 'ops', name: 'createHealthHandler', subpath: '@agent-fabric/core/ops', description: 'Standard /api/health liveness HTTP handler' },
  { category: 'ops', name: 'createReadyHandler', subpath: '@agent-fabric/core/ops', description: 'Standard /api/ready readiness probe handler' },
  { category: 'ops', name: 'createCapabilitiesHandler', subpath: '@agent-fabric/core/ops', description: 'Standard /api/capabilities discovery endpoint handler' },
  { category: 'ops', name: 'createOpenApiHandler', subpath: '@agent-fabric/core/ops', description: 'Standard /api/openapi.json document handler' },
  { category: 'ops', name: 'createLogger', subpath: '@agent-fabric/core/ops', description: 'Structured JSON logger with automatic secret redaction' },
  { category: 'ops', name: 'idempotent', subpath: '@agent-fabric/core/ops', description: 'Idempotency-Key request deduplication wrapper' },
  { category: 'mcp', name: 'createMcpHandler', subpath: '@agent-fabric/core/mcp', description: 'Stateless Streamable HTTP MCP server handler with auth and scope checks' },
  { category: 'mcp', name: 'createMcpClient', subpath: '@agent-fabric/core/mcp', description: 'Resilient MCP client with retries, timeouts, and output limits' },
  { category: 'mcp', name: 'defineMcpEvent', subpath: '@agent-fabric/core/mcp', description: 'Typed MCP event publisher and webhook dispatcher' },
  { category: 'mcp', name: 'subscribeMcpEvents', subpath: '@agent-fabric/core/mcp', description: 'Resilient SSE MCP event subscriber with cursor persistence' },
  { category: 'db', name: 'createDbClient', subpath: '@agent-fabric/core/db', description: 'PostgreSQL/SQLite Drizzle database client factory' },
  { category: 'db', name: 'runAdvisoryMigrations', subpath: '@agent-fabric/core/db', description: 'Advisory-locked SQL migration runner' },
  { category: 'db', name: 'createDbAuditStore', subpath: '@agent-fabric/core/db', description: 'Append-only database audit log store' },
  { category: 'db', name: 'withTenant', subpath: '@agent-fabric/core/db', description: 'Row-level tenant scoping helper for database queries' },
  { category: 'cache', name: 'createCache', subpath: '@agent-fabric/core/cache', description: 'JSON get/set/getOrSet Redis cache wrapper with graceful fallback' },
  { category: 'cache', name: 'createRedisClient', subpath: '@agent-fabric/core/cache', description: 'Configured ioredis client factory from environment or options' },
  { category: 'cache', name: 'createRateLimiter', subpath: '@agent-fabric/core/cache', description: 'Distributed Redis sliding-window rate limiter' },
  { category: 'cache', name: 'createLock', subpath: '@agent-fabric/core/cache', description: 'Distributed Redis mutex/lease lock helper' },
  { category: 'net', name: 'safeFetch', subpath: '@agent-fabric/core/net', description: 'SSRF-safe HTTP fetch blocking private/metadata IP ranges and redirects' },
  { category: 'net', name: 'createGuardedFetch', subpath: '@agent-fabric/core/net', description: 'Reusable SSRF-guarded fetch wrapper with preset policies' },
  { category: 'net', name: 'sendWebhook', subpath: '@agent-fabric/core/net', description: 'SSRF-safe signed outbound webhook delivery helper' },
  { category: 'ai', name: 'createAiClient', subpath: '@agent-fabric/core/ai', description: 'Provider-agnostic OpenAI-compatible chat and embedding client' },
  { category: 'ai', name: 'defineServiceRoles', subpath: '@agent-fabric/core/ai', description: 'Per-service model role bindings from env or app_config' },
  { category: 'ai', name: 'createFallbackLLM', subpath: '@agent-fabric/core/ai', description: 'Ordered multi-target LLM runner with circuit breaker and Retry-After backoff' },
];

/** Reports `@agent-fabric/core` screens, settings sections, and helpers not imported by the service. */
export function reportUnusedCoreParts(dir: string): string {
  const files = collectFilesWithExtensions(dir, ['src', 'app', 'components', '.'], SOURCE_EXTENSIONS);
  const usedNames = new Set<string>();

  for (const rel of files) {
    let raw: string;
    try {
      raw = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    const sf = parseSourceFile(rel, raw);
    for (const imp of collectCoreImports(sf)) {
      if (!imp.isTypeOnly) usedNames.add(imp.imported);
    }
  }

  const unused = CORE_PARTS_CATALOG.filter((entry) => !usedNames.has(entry.name));
  if (unused.length === 0) return 'Unused @agent-fabric/core parts: none';

  const lines: string[] = ['Unused @agent-fabric/core parts:'];
  let currentCategory = '';
  for (const entry of unused) {
    if (entry.category !== currentCategory) {
      currentCategory = entry.category;
      lines.push(`  [${currentCategory}]`);
    }
    lines.push(`    ${entry.name} (${entry.subpath}) — ${entry.description}`);
  }
  return lines.join('\n');
}

const PASSWORD_CHANGE_PATH = /(?:change|reset|update|set|new)-?password/i;
const CORE_SIGN_IN_ROUTE = /\/api\/auth\/(?:login\b|oidc\/login\b)/;
const SIGN_IN_CONTEXT_RE = /(?:login|sign-?in|auth)/i;
const SETTINGS_DIR_RE = /(?:^|\/)settings\//i;
const SECRET_INPUT_HINT_RE =
  /\b(?:secret|hmac|token|api[-_ ]?key|webhook|signing|bearer|credential|passphrase|private[-_ ]?key|client[-_ ]?secret|external)\b|new-password|hmacsecret|externaltoken|apikey/i;
const SIGN_IN_INPUT_HINT_RE =
  /\b(?:username|email|sign[- ]?in|log[- ]?in)\b|current-password/i;

function exprContainsStringValue(node: ts.Node, target: string): boolean {
  const tsCompiler = getTs();
  if (tsCompiler.isStringLiteralLike(node)) return node.text === target;
  let found = false;
  tsCompiler.forEachChild(node, (child) => {
    if (!found && exprContainsStringValue(child, target)) found = true;
  });
  return found;
}

function classifyPasswordInput(node: ts.JsxOpeningLikeElement): 'current-password' | 'password' | null {
  const tsCompiler = getTs();
  let hasPasswordType = false;
  for (const attr of node.attributes.properties) {
    if (!tsCompiler.isJsxAttribute(attr) || !tsCompiler.isIdentifier(attr.name) || !attr.initializer) {
      continue;
    }
    if (
      attr.name.text === 'autoComplete' &&
      exprContainsStringValue(attr.initializer, 'current-password')
    ) {
      return 'current-password';
    }
    if (attr.name.text === 'type' && exprContainsStringValue(attr.initializer, 'password')) {
      hasPasswordType = true;
    }
  }
  return hasPasswordType ? 'password' : null;
}

function collectFormTextAndAttrSignals(formNode: ts.Node, sf: ts.SourceFile): {
  passwordKind: 'current-password' | 'password' | null;
  signals: string;
} {
  const tsCompiler = getTs();
  let passwordKind: 'current-password' | 'password' | null = null;
  const parts: string[] = [];

  const visit = (cur: ts.Node): void => {
    if (tsCompiler.isJsxElement(cur) || tsCompiler.isJsxSelfClosingElement(cur)) {
      const opening = tsCompiler.isJsxElement(cur) ? cur.openingElement : cur;
      const pw = classifyPasswordInput(opening);
      if (pw === 'current-password') passwordKind = 'current-password';
      else if (pw === 'password' && passwordKind === null) passwordKind = 'password';
    }
    if (tsCompiler.isStringLiteralLike(cur)) {
      parts.push(cur.text);
    } else if (tsCompiler.isJsxText(cur)) {
      const text = cur.getText(sf).trim();
      if (text) parts.push(text);
    }
    tsCompiler.forEachChild(cur, visit);
  };

  tsCompiler.forEachChild(formNode, visit);
  return { passwordKind, signals: parts.join(' ') };
}

function isCustomSignInForm(rel: string, sf: ts.SourceFile, formNode: ts.JsxElement): boolean {
  const { passwordKind, signals } = collectFormTextAndAttrSignals(formNode, sf);
  if (passwordKind === null) return false;
  if (passwordKind === 'current-password') return true;

  const componentName = enclosingComponentName(formNode, '');
  const hasSignInContext = SIGN_IN_CONTEXT_RE.test(rel) || SIGN_IN_CONTEXT_RE.test(componentName);
  // A settings form stores the credentials of an external system, so its user name is no sign-in.
  if (
    SETTINGS_DIR_RE.test(rel) &&
    SECRET_INPUT_HINT_RE.test(signals) &&
    !hasSignInContext &&
    !CORE_SIGN_IN_ROUTE.test(sf.text)
  ) {
    return false;
  }

  const hasSignInInput = SIGN_IN_INPUT_HINT_RE.test(signals) || CORE_SIGN_IN_ROUTE.test(signals);
  if (SECRET_INPUT_HINT_RE.test(signals) && !hasSignInInput) {
    return false;
  }

  return hasSignInInput || hasSignInContext;
}

/** The reason a file is a private sign-in view that core's `LoginPage` replaces, else `undefined`. */
function findCustomLoginView(rel: string, sf: ts.SourceFile): string | undefined {
  const tsCompiler = getTs();
  if (!PASSWORD_CHANGE_PATH.test(rel)) {
    let hasLoginForm = false;
    const visitForm = (node: ts.Node): void => {
      if (hasLoginForm) return;
      if (
        tsCompiler.isJsxElement(node) &&
        jsxTagIdentifier(node.openingElement.tagName) === 'form' &&
        isCustomSignInForm(rel, sf, node)
      ) {
        hasLoginForm = true;
        return;
      }
      tsCompiler.forEachChild(node, visitForm);
    };
    tsCompiler.forEachChild(sf, visitForm);
    if (hasLoginForm) return 'own sign-in form';
  }

  const importsLoginScreen = collectCoreImports(sf).some(
    (imp) => !imp.isTypeOnly && imp.module === '@agent-fabric/core/ui' && imp.imported === 'LoginScreen',
  );
  if (importsLoginScreen) {
    let wiresSignInRoute = false;
    const visitRoute = (node: ts.Node): void => {
      if (wiresSignInRoute) return;
      if (
        (tsCompiler.isStringLiteralLike(node) && CORE_SIGN_IN_ROUTE.test(node.text)) ||
        (tsCompiler.isTemplateExpression(node) && CORE_SIGN_IN_ROUTE.test(node.getText(sf)))
      ) {
        wiresSignInRoute = true;
        return;
      }
      tsCompiler.forEachChild(node, visitRoute);
    };
    tsCompiler.forEachChild(sf, visitRoute);
    if (wiresSignInRoute) return 'own wiring of LoginScreen to the sign-in routes';
  }

  return undefined;
}

export function findUiViolations(dir: string, options: UiCheckOptions = {}): UiFinding[] {
  const findings: UiFinding[] = [];
  const strictUi = Boolean(options.strictUi);
  const tokenSeverity: UiFindingSeverity = options.strictUiTokens || strictUi ? 'error' : 'warning';
  const { exceptions, error: configError } = loadUiExceptions(
    dir,
    strictUi && Boolean(options.strictAdapters),
  );
  const usedExceptions = new Set<string>();
  if (configError) {
    findings.push({
      file: 'af-verify.json',
      kind: 'invalid-config',
      severity: 'error',
      message: configError,
    });
  }

  const layoutRel = LAYOUT_CANDIDATES.find((candidate) => existsSync(join(dir, candidate)));
  if (!layoutRel) {
    findings.push({
      file: 'src/app/layout.tsx',
      kind: 'missing-suite-shell',
      severity: 'error',
      message: 'missing root layout (src/app/layout.tsx or app/layout.tsx) rendering <SuiteShell>',
    });
  } else {
    try {
      if (!layoutRendersSuiteShell(dir, layoutRel)) {
        findings.push({
          file: layoutRel,
          kind: 'missing-suite-shell',
          severity: 'error',
          message: 'root layout does not render <SuiteShell>',
        });
      }
    } catch {
      findings.push({
        file: layoutRel,
        kind: 'missing-suite-shell',
        severity: 'error',
        message: 'unable to read root layout to verify <SuiteShell>',
      });
    }
    if (strictUi) {
      const layoutFindings = checkStrictRootLayout(dir, layoutRel);
      if (exceptions.has(layoutRel)) {
        if (layoutFindings.length > 0) usedExceptions.add(layoutRel);
      } else {
        findings.push(...layoutFindings);
      }
    }
  }

  if (strictUi) {
    findings.push(...checkTailwindConfig(dir));
    findings.push(...checkCorePackageVersions(dir, options.publishedVersions));
  }

  const layoutCssFiles = layoutRel ? collectRootLayoutCssImports(dir, layoutRel) : new Set<string>();

  const uiFiles = collectUiFiles(dir);
  for (const rel of uiFiles) {
    let raw: string;
    try {
      raw = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    const cleaned = stripCommentsKeepLines(raw);
    const sf = parseSourceFile(rel, raw);

    for (const line of findDirectSidebarImports(sf)) {
      findings.push({
        file: rel,
        line,
        kind: 'forbidden-sidebar-import',
        severity: 'error',
        message: 'do not import Sidebar directly; use SuiteShell from @agent-fabric/core/ui',
      });
    }

    const customLogin = findCustomLoginView(rel, sf);
    if (customLogin) {
      if (exceptions.has(rel)) {
        usedExceptions.add(rel);
      } else {
        findings.push({
          file: rel,
          kind: 'custom-login-view',
          severity: strictUi ? 'error' : 'warning',
          message: `${customLogin}; render <LoginPage> from @agent-fabric/core/ui`,
        });
      }
    }

    for (const { line, slot } of findAppShellSlotFindings(cleaned)) {
      findings.push({
        file: rel,
        line,
        kind: 'forbidden-appshell-slot',
        severity: 'error',
        message: `AppShell slot "${slot}" is deprecated; migrate to SuiteShell data props`,
      });
    }

    for (const { line, name } of findCustomChromeDefinitions(rel, sf)) {
      findings.push({
        file: rel,
        line,
        kind: 'custom-chrome-component',
        severity: 'error',
        message: `custom chrome component "${name}" is forbidden; use SuiteShell from @agent-fabric/core/ui`,
      });
    }

    const customTitleFindings = checkCustomPageTitles(rel, raw);
    findings.push(...customTitleFindings);

    const suppressableFindings: UiFinding[] = [];
    if (strictUi) {
      const hasApprovedException = Boolean(exceptions.get(rel)?.approvedBy);
      const strictResult = checkStrictUiFile(rel, raw, hasApprovedException);
      const hasCustomTitle = customTitleFindings.length > 0;
      suppressableFindings.push(
        ...strictResult.suppressable.filter(
          (f) => !(hasCustomTitle && f.kind === 'missing-page-metadata'),
        ),
      );
      findings.push(...strictResult.unapprovedOwn);
      if (strictResult.usedApprovedException) {
        usedExceptions.add(rel);
      }
    }

    suppressableFindings.push(...findTailwindTokenFindings(rel, sf, tokenSeverity));

    if (exceptions.has(rel)) {
      if (suppressableFindings.length > 0) usedExceptions.add(rel);
    } else {
      findings.push(...suppressableFindings);
    }
  }

  const cssFiles = Array.from(
    new Set([
      ...collectCssFiles(dir),
      ...[...layoutCssFiles].filter((f) => existsSync(join(dir, f))),
    ]),
  ).sort();

  for (const rel of cssFiles) {
    let raw: string;
    try {
      raw = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    const cleaned = stripCssCommentsKeepLines(raw);
    const cssFindings: UiFinding[] = [];

    cssFindings.push(...checkStrictGlobalsCss(rel, cleaned, layoutCssFiles));

    for (const match of cleaned.matchAll(CSS_GLOBAL_SELECTOR_RE)) {
      cssFindings.push({
        file: rel,
        line: lineNumberAt(cleaned, match.index ?? 0),
        kind: 'css-global-override',
        severity: tokenSeverity,
        message: 'global CSS selector override — prefer @agent-fabric/core/styles.css or add an exception with a reason in af-verify.json',
      });
    }

    for (const { prop, value, offset } of extractCssDeclarations(cleaned)) {
      const declLine = lineNumberAt(cleaned, offset);
      if (/^--af-[a-z0-9-]+$/i.test(prop)) {
        cssFindings.push({
          file: rel,
          line: declLine,
          kind: 'css-global-override',
          severity: tokenSeverity,
          message: `override of core CSS variable "${prop}" — prefer @agent-fabric/core/styles.css or add an exception in af-verify.json`,
        });
      }

      const withoutUrls = value.replace(/url\s*\([^)]*\)/gi, 'url()');
      for (const match of withoutUrls.matchAll(CSS_HEX_COLOR_RE)) {
        cssFindings.push({
          file: rel,
          line: declLine,
          kind: 'css-own-color',
          severity: tokenSeverity,
          message: `own CSS color "${match[0]}" — prefer @agent-fabric/core tokens or add an exception in af-verify.json`,
        });
      }
      const withoutVarCalls = withoutUrls.replace(/var\s*\([^()]*\)/gi, '');
      for (const match of withoutVarCalls.matchAll(CSS_FUNC_COLOR_RE)) {
        const inner = (match[1] ?? '').trim();
        if (!inner) {
          continue;
        }
        cssFindings.push({
          file: rel,
          line: declLine,
          kind: 'css-own-color',
          severity: tokenSeverity,
          message: `own CSS color "${match[0]}" — prefer @agent-fabric/core tokens or add an exception in af-verify.json`,
        });
      }
      if (CSS_COLOR_PROPERTY_RE.test(prop)) {
        const withoutVarsAndUrls = withoutUrls
          .replace(/var\s*\([^)]*\)/gi, '')
          .replace(/['"][^'"]*['"]/g, '');
        for (const match of withoutVarsAndUrls.matchAll(CSS_NAMED_COLOR_RE)) {
          cssFindings.push({
            file: rel,
            line: declLine,
            kind: 'css-own-color',
            severity: tokenSeverity,
            message: `own CSS color "${match[0]}" — prefer @agent-fabric/core tokens or add an exception in af-verify.json`,
          });
        }
      }
    }

    const lines = cleaned.split(/\r?\n/);
    lines.forEach((lineText, idx) => {
      scanTailwindTokensInText(rel, idx + 1, lineText, tokenSeverity, cssFindings);
    });

    if (exceptions.has(rel)) {
      if (cssFindings.length > 0) usedExceptions.add(rel);
    } else {
      findings.push(...cssFindings);
    }
  }

  if (strictUi) {
    for (const excFile of exceptions.keys()) {
      if (!usedExceptions.has(excFile)) {
        findings.push({
          file: 'af-verify.json',
          kind: 'unused-exception',
          severity: 'error',
          message: `unused ui.exceptions entry for "${excFile}" — remove it or fix the file path`,
        });
      }
    }
  }

  return findings;
}

/** `af-verify --checks ui` check. */
export function uiCheck(dir: string, options: UiCheckOptions = {}): CheckFn {
  return () => {
    const started = Date.now();
    const findings = findUiViolations(dir, options);
    const errors = findings.filter((f) => f.severity === 'error');
    const warnings = findings.filter((f) => f.severity === 'warning');

    const output = findings
      .map((f) => {
        const loc = f.line !== undefined ? `${f.file}:${f.line}` : f.file;
        return `${loc}: [${f.severity}] ${f.kind}: ${f.message}`;
      })
      .join('\n');

    let detail: string | undefined;
    if (errors.length > 0) {
      detail = `${errors.length} UI error(s)` + (warnings.length > 0 ? `, ${warnings.length} warning(s)` : '');
    } else if (warnings.length > 0) {
      detail = `${warnings.length} token warning(s)`;
    }

    const result: CheckResult = {
      name: 'ui',
      ok: errors.length === 0,
      detail,
      output,
      durationMs: Date.now() - started,
    };
    return result;
  };
}
