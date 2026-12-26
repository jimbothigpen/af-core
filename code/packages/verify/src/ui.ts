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
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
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
}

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
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'out', 'coverage', '__tests__']);
const TEST_FILE_RE = /\.(?:test|spec)\.[jt]sx?$/i;

const FORBIDDEN_APPSHELL_SLOTS = ['sidebarHeader', 'sidebarFooter', 'topbar', 'header'] as const;

const RAW_TAILWIND_COLOR_RE =
  /(?<![A-Za-z0-9_-])(?:(?:[a-z0-9-]+:)*)(?:bg|text|border|ring|divide|from|via|to|fill|stroke|placeholder|decoration|outline|shadow|accent|caret)-(?:(?:white|black)(?:\/\d{1,3})?|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d{1,3})?|\[(?:#|rgb|hsl|oklch|oklab)[^\]]*\])(?![A-Za-z0-9_-])/g;

const ARBITRARY_SIZE_RE =
  /(?<![A-Za-z0-9_-])(?:(?:[a-z0-9-]+:)*)(?:w|min-w|max-w|h|min-h|max-h|size|p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|gap-x|gap-y|space-x|space-y|text|rounded|top|right|bottom|left|inset)-\[(?!#|rgb|hsl|oklch|oklab)[^\]]+\](?![A-Za-z0-9_-])/g;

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
function stripCommentsKeepLines(source: string): string {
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
function stripCssCommentsKeepLines(source: string): string {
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
}

function loadUiExceptions(dir: string): { exceptions: Map<string, string>; error?: string } {
  const exceptions = new Map<string, string>();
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
    exceptions.set(normalizeRelPath(entry.file), entry.reason.trim());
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

function findDirectSidebarImports(cleaned: string): number[] {
  const lines: number[] = [];

  const defaultImportRe = /(?:^|[;\n])\s*import\s+Sidebar\s*(?:,|\bfrom\b)/g;
  for (const match of cleaned.matchAll(defaultImportRe)) {
    lines.push(lineNumberAt(cleaned, match.index ?? 0));
  }

  const namedImportRe = /(?:^|[;\n])\s*import\s+(?!type\b)(?:\*\s+as\s+\w+\s*,)?\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g;
  for (const match of cleaned.matchAll(namedImportRe)) {
    const clause = match[1] ?? '';
    const specifiers = clause.split(',').map((part) => part.trim()).filter(Boolean);
    for (const spec of specifiers) {
      if (/^type\s+/.test(spec)) continue;
      const parts = spec.split(/\s+as\s+/);
      const imported = parts[0]?.trim();
      const local = parts[1]?.trim();
      if (imported === 'Sidebar' || local === 'Sidebar') {
        lines.push(lineNumberAt(cleaned, match.index ?? 0));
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

function findCustomChromeDefinitions(cleaned: string): Array<{ line: number; name: string }> {
  const results: Array<{ line: number; name: string }> = [];
  const fnOrClassRe =
    /(?:^|[;\n])\s*(?:export\s+(?:default\s+)?)?(?:function\*?\s+|class\s+)(AppChrome|Sidebar)\b/g;
  for (const match of cleaned.matchAll(fnOrClassRe)) {
    results.push({
      line: lineNumberAt(cleaned, match.index ?? 0),
      name: match[1]!,
    });
  }

  const varRe =
    /(?:^|[;\n])\s*(?:export\s+)?(?:const|let|var)\s+(AppChrome|Sidebar)\s*(?::[^=\n]+)?=/g;
  for (const match of cleaned.matchAll(varRe)) {
    results.push({
      line: lineNumberAt(cleaned, match.index ?? 0),
      name: match[1]!,
    });
  }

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

  const coreImport = (node: ts.Node): boolean => {
    let declaration: ts.Node | undefined = node;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    return !!declaration && ts.isImportDeclaration(declaration)
      && !declaration.importClause?.isTypeOnly
      && ts.isStringLiteral(declaration.moduleSpecifier)
      && declaration.moduleSpecifier.text === '@agent-fabric/core/ui';
  };

  const followsSymbol = (symbol: ts.Symbol | undefined): boolean => {
    if (!symbol) return false;
    for (const declaration of symbol.declarations ?? []) {
      if (ts.isImportSpecifier(declaration) && !declaration.isTypeOnly
        && (declaration.propertyName ?? declaration.name).text === 'SuiteShell'
        && coreImport(declaration)) return true;
      if (ts.isExportSpecifier(declaration)) {
        const exportedFrom = declaration.parent.parent;
        if (!declaration.isTypeOnly && !exportedFrom.isTypeOnly
          && exportedFrom.moduleSpecifier && ts.isStringLiteral(exportedFrom.moduleSpecifier)
          && exportedFrom.moduleSpecifier.text === '@agent-fabric/core/ui'
          && (declaration.propertyName ?? declaration.name).text === 'SuiteShell') return true;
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
      if (expression.name.text === 'SuiteShell' && namespace?.declarations?.some(
        (declaration) => ts.isNamespaceImport(declaration) && coreImport(declaration),
      )) return true;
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

/** Scans a service directory for Suite Chrome contract violations and token drift. */
export function findUiViolations(dir: string, options: UiCheckOptions = {}): UiFinding[] {
  const findings: UiFinding[] = [];
  const tokenSeverity: UiFindingSeverity = options.strictUiTokens ? 'error' : 'warning';
  const { exceptions, error: configError } = loadUiExceptions(dir);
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
  }

  const uiFiles = collectUiFiles(dir);
  for (const rel of uiFiles) {
    let raw: string;
    try {
      raw = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    const cleaned = stripCommentsKeepLines(raw);

    for (const line of findDirectSidebarImports(cleaned)) {
      findings.push({
        file: rel,
        line,
        kind: 'forbidden-sidebar-import',
        severity: 'error',
        message: 'do not import Sidebar directly; use SuiteShell from @agent-fabric/core/ui',
      });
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

    for (const { line, name } of findCustomChromeDefinitions(cleaned)) {
      findings.push({
        file: rel,
        line,
        kind: 'custom-chrome-component',
        severity: 'error',
        message: `custom chrome component "${name}" is forbidden; use SuiteShell from @agent-fabric/core/ui`,
      });
    }

    if (exceptions.has(rel)) continue;

    const lines = cleaned.split(/\r?\n/);
    lines.forEach((lineText, idx) => {
      const lineNo = idx + 1;
      for (const match of lineText.matchAll(RAW_TAILWIND_COLOR_RE)) {
        findings.push({
          file: rel,
          line: lineNo,
          kind: 'raw-tailwind-color',
          severity: tokenSeverity,
          message: `raw Tailwind color class "${match[0]}" — prefer @agent-fabric/core tokens (af-light/af-dark/af-accent/af-status)`,
        });
      }
      for (const match of lineText.matchAll(ARBITRARY_SIZE_RE)) {
        findings.push({
          file: rel,
          line: lineNo,
          kind: 'arbitrary-size-class',
          severity: tokenSeverity,
          message: `arbitrary-size class "${match[0]}" — prefer Tailwind scale or @agent-fabric/core primitives`,
        });
      }
    });
  }

  for (const rel of collectCssFiles(dir)) {
    if (exceptions.has(rel)) continue;
    let raw: string;
    try {
      raw = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    const cleaned = stripCssCommentsKeepLines(raw);

    for (const match of cleaned.matchAll(CSS_GLOBAL_SELECTOR_RE)) {
      findings.push({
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
        findings.push({
          file: rel,
          line: declLine,
          kind: 'css-global-override',
          severity: tokenSeverity,
          message: `override of core CSS variable "${prop}" — prefer @agent-fabric/core/styles.css or add an exception in af-verify.json`,
        });
      }

      const withoutUrls = value.replace(/url\s*\([^)]*\)/gi, 'url()');
      for (const match of withoutUrls.matchAll(CSS_HEX_COLOR_RE)) {
        findings.push({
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
        findings.push({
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
          findings.push({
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
      const lineNo = idx + 1;
      for (const match of lineText.matchAll(RAW_TAILWIND_COLOR_RE)) {
        findings.push({
          file: rel,
          line: lineNo,
          kind: 'raw-tailwind-color',
          severity: tokenSeverity,
          message: `raw Tailwind color class "${match[0]}" — prefer @agent-fabric/core tokens (af-light/af-dark/af-accent/af-status)`,
        });
      }
      for (const match of lineText.matchAll(ARBITRARY_SIZE_RE)) {
        findings.push({
          file: rel,
          line: lineNo,
          kind: 'arbitrary-size-class',
          severity: tokenSeverity,
          message: `arbitrary-size class "${match[0]}" — prefer Tailwind scale or @agent-fabric/core primitives`,
        });
      }
    });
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
