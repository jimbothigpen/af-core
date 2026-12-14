/**
 * Consolidation adapter rule for `af-verify` (consolidation spec §6).
 *
 * After `@agent-fabric/core` owns a module, a service must not keep a full
 * private copy. A service file at an adapter path is allowed only when it is a
 * thin adapter: it carries the `af-verify-adapter` marker, has a real
 * `import`/`export … from` statement for `@agent-fabric/core` (or a subpath),
 * and stays within the spec's ≤50-line adapter budget.
 *
 * The check is opt-in until the rsch/wiki/mmry swaps land: pass
 * `--checks adapters` (or `--only adapters`) to run it. It then becomes part of
 * the default gate in a later release.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, relative } from 'node:path';
import type tsNamespace from 'typescript';
import type { CheckFn, CheckResult } from './exec.js';

const require = createRequire(import.meta.url);
let cachedTs: typeof tsNamespace | undefined;

/** Loads the TypeScript compiler lazily so non-adapter CLI subcommands avoid loading it. */
function getTs(): typeof tsNamespace {
  cachedTs ??= require('typescript') as typeof tsNamespace;
  return cachedTs;
}

/** Comment marker that declares a file an intentional core adapter. */
export const ADAPTER_MARKER = 'af-verify-adapter';

/** Core package the adapter must import. */
export const ADAPTER_PACKAGE = '@agent-fabric/core';

/** Maximum adapter length from consolidation spec §1. */
export const MAX_ADAPTER_LINES = 50;

/** Exact files that must be adapters once core owns the module. */
export const ADAPTER_FILES: readonly string[] = [
  'src/lib/auth/oidc.ts',
  'src/lib/auth/session.ts',
  'src/lib/auth/apiKeys.ts',
  'src/lib/db/client.ts',
  'src/lib/config/secrets.ts',
  'src/lib/utils/urlSecurity.ts',
];

/**
 * Directory roots whose every file must be an adapter.
 *
 * `src/lib/models/providers/**` is Tier 3 (extracted in the `@agent-fabric/models`
 * 4.4 release), so it is intentionally excluded here; flip this on when the
 * provider layer moves out of core-adapter scope.
 */
export const ADAPTER_DIRS: readonly string[] = [];

export interface AdapterFinding {
  file: string;
  reason: string;
}

/** Masked form of a source file: comments, regexes, template text, and JSX text neutralized. */
interface MaskedSource {
  /**
   * Source with comments, regexes, template literal text, and JSX text blanked
   * (preserving newlines), and string literals replaced by `\u0001<index>\u0002`.
   */
  text: string;
  /** String literal values by index. */
  strings: string[];
}

const STRING_TOKEN = /\u0001(\d+)\u0002/;

export { STRING_TOKEN };

function blankPreserveNewlines(slice: string): string {
  return slice.replace(/[^\r\n]/g, ' ');
}

function countErrorNodes(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): number {
  let count = 0;
  function walk(node: tsNamespace.Node): void {
    if ((node.flags & ts.NodeFlags.ThisNodeHasError) !== 0) count += 1;
    ts.forEachChild(node, walk);
  }
  walk(sf);
  return count;
}

function pickFewerErrors(
  ts: typeof tsNamespace,
  primary: tsNamespace.SourceFile,
  fallback: tsNamespace.SourceFile,
): tsNamespace.SourceFile {
  return countErrorNodes(ts, fallback) < countErrorNodes(ts, primary) ? fallback : primary;
}

function parseSource(ts: typeof tsNamespace, source: string, filePath?: string): tsNamespace.SourceFile {
  const ext = filePath ? extname(filePath).toLowerCase() : '';
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    return ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  }
  if (ext === '.tsx') {
    return ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  }
  if (ext === '.jsx') {
    return ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JSX);
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const jsxSf = ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JSX);
    if (countErrorNodes(ts, jsxSf) === 0) return jsxSf;
    const jsSf = ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    return pickFewerErrors(ts, jsxSf, jsSf);
  }
  const tsxSf = ts.createSourceFile(filePath ?? 'source.tsx', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  if (countErrorNodes(ts, tsxSf) === 0) return tsxSf;
  const tsSf = ts.createSourceFile(filePath ?? 'source.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  return pickFewerErrors(ts, tsxSf, tsSf);
}

/**
 * Masks comments, regex literals, template literal text, JSX text, and string
 * literals using TypeScript's parser and scanner while preserving line/column layout.
 */
function maskSource(source: string, filePath?: string): MaskedSource {
  const ts = getTs();
  const sf = parseSource(ts, source, filePath);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, sf.languageVariant, source);
  const strings: string[] = [];
  const chunks: string[] = [];
  let cursor = 0;

  function maskTrivia(from: number, to: number): void {
    if (from >= to) return;
    scanner.setText(source, from, to - from);
    while (scanner.getTokenPos() < to) {
      const tok = scanner.scan();
      if (tok === ts.SyntaxKind.EndOfFileToken) break;
      const start = scanner.getTokenStart();
      const end = Math.min(scanner.getTextPos(), to);
      if (
        tok === ts.SyntaxKind.SingleLineCommentTrivia ||
        tok === ts.SyntaxKind.MultiLineCommentTrivia ||
        tok === ts.SyntaxKind.ShebangTrivia
      ) {
        if (start > cursor) chunks.push(source.slice(cursor, start));
        chunks.push(blankPreserveNewlines(source.slice(start, end)));
        cursor = end;
      }
      if (end >= to) break;
    }
    if (to > cursor) {
      chunks.push(source.slice(cursor, to));
      cursor = to;
    }
  }

  function visit(node: tsNamespace.Node): void {
    const kind = node.kind;
    // JSDoc nodes live inside leading trivia; skip descending so maskTrivia blanks the entire comment.
    if (kind === ts.SyntaxKind.JSDoc) return;

    if (
      ts.isStringLiteral(node) ||
      kind === ts.SyntaxKind.RegularExpressionLiteral ||
      kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
      kind === ts.SyntaxKind.TemplateHead ||
      kind === ts.SyntaxKind.TemplateMiddle ||
      kind === ts.SyntaxKind.TemplateTail ||
      kind === ts.SyntaxKind.JsxText ||
      kind === ts.SyntaxKind.JsxTextAllWhiteSpaces
    ) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      maskTrivia(cursor, start);
      const raw = source.slice(start, end);
      if (ts.isStringLiteral(node)) {
        const idx = strings.length;
        strings.push(node.text);
        const token = `\u0001${idx}\u0002`;
        const tail = raw.length > token.length ? blankPreserveNewlines(raw.slice(token.length)) : '';
        chunks.push(token + tail);
      } else if (kind === ts.SyntaxKind.TemplateHead && raw.endsWith('${')) {
        chunks.push(`${blankPreserveNewlines(raw.slice(0, -2))}\${`);
      } else if (kind === ts.SyntaxKind.TemplateMiddle && raw.startsWith('}') && raw.endsWith('${')) {
        chunks.push(`}${blankPreserveNewlines(raw.slice(1, -2))}\${`);
      } else if (kind === ts.SyntaxKind.TemplateTail && raw.startsWith('}')) {
        chunks.push(`}${blankPreserveNewlines(raw.slice(1))}`);
      } else {
        chunks.push(blankPreserveNewlines(raw));
      }
      cursor = end;
      return;
    }

    const children = node.getChildren(sf);
    if (children.length === 0) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      maskTrivia(cursor, start);
      if (end > cursor) {
        chunks.push(source.slice(cursor, end));
        cursor = end;
      }
      return;
    }
    for (const child of children) visit(child);
  }

  visit(sf);
  maskTrivia(cursor, source.length);
  return { text: chunks.join(''), strings };
}

/** `import … from '<spec>'`, `import '<spec>'`, and `export … from '<spec>'`. */
const IMPORT_FROM = /(?:^|[;\s}])(?:import|export)\b[^;]*?\bfrom\s*\u0001(\d+)\u0002/g;
const SIDE_EFFECT_IMPORT = /(?:^|[;\s}])import\s*\u0001(\d+)\u0002/g;

/** True when `specifier` is the core package or one of its subpaths. */
export function isCoreSpecifier(specifier: string): boolean {
  return specifier === ADAPTER_PACKAGE || specifier.startsWith(`${ADAPTER_PACKAGE}/`);
}

/**
 * True when the source has a real `import`/`export … from` statement of the
 * core package (or subpath) **outside comments and string literals**. Lookalike
 * packages (`@agent-fabric/core-foo`, `@agent-fabric/core/../x` oddities aside)
 * do not match because the specifier must equal the package or start with
 * `` `@agent-fabric/core/` ``.
 */
export function importsCore(source: string, filePath?: string): boolean {
  const { text, strings } = maskSource(source, filePath);
  for (const pattern of [IMPORT_FROM, SIDE_EFFECT_IMPORT]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (isCoreSpecifier(strings[Number(match[1])] ?? '')) return true;
    }
  }
  return false;
}

/** True when the file declares itself an adapter and really imports core. */
export function isAdapter(content: string, filePath?: string): boolean {
  if (!content.includes(ADAPTER_MARKER)) return false;
  if (!importsCore(content, filePath)) return false;
  const lines = content.split(/\r?\n/).length;
  return lines <= MAX_ADAPTER_LINES;
}

function collectDirFiles(dir: string, root: string, files: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) collectDirFiles(full, root, files);
    else files.push(relative(root, full));
  }
}

function adapterReason(content: string, filePath?: string): string {
  if (!content.includes(ADAPTER_MARKER)) {
    return `missing the "${ADAPTER_MARKER}" marker`;
  }
  if (!importsCore(content, filePath)) {
    return `no real import of ${ADAPTER_PACKAGE} (or ${ADAPTER_PACKAGE}/<subpath>)`;
  }
  const lines = content.split(/\r?\n/).length;
  return `adapter is ${lines} lines (max ${MAX_ADAPTER_LINES})`;
}

/**
 * Returns every adapter-path file in `dir` that is not a valid core adapter.
 *
 * Only the TypeScript source paths in the spec are considered; the check is a
 * no-op for repos that never had the module.
 */
export function findAdapterViolations(dir: string): AdapterFinding[] {
  const findings: AdapterFinding[] = [];
  const candidates: string[] = [];

  for (const rel of ADAPTER_FILES) {
    if (existsSync(join(dir, rel))) candidates.push(rel);
  }
  for (const rel of ADAPTER_DIRS) {
    const abs = join(dir, rel);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;
    const files: string[] = [];
    collectDirFiles(abs, dir, files);
    candidates.push(...files);
  }

  for (const rel of candidates) {
    let content: string;
    try {
      content = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    if (isAdapter(content, rel)) continue;
    findings.push({
      file: rel,
      reason: `not a core adapter (${adapterReason(content, rel)}); make it a ≤${MAX_ADAPTER_LINES}-line adapter that imports ${ADAPTER_PACKAGE}, or delete the duplicated module`,
    });
  }
  return findings;
}

/** `af-verify --checks adapters` check. */
export function adapterCheck(dir: string): CheckFn {
  return () => {
    const started = Date.now();
    const findings = findAdapterViolations(dir);
    const output = findings.map((finding) => `${finding.file}: ${finding.reason}`).join('\n');
    const result: CheckResult = {
      name: 'adapters',
      ok: findings.length === 0,
      detail: findings.length === 0 ? undefined : `${findings.length} non-adapter file(s)`,
      output,
      durationMs: Date.now() - started,
    };
    return result;
  };
}

/** Exported for tests. */
export const __private = { maskSource, collectDirFiles };