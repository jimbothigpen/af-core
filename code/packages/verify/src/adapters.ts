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
import { join, relative } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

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

/** Masked form of a source file: comments, strings, and regex literals neutralized. */
interface MaskedSource {
  /** Source with comments dropped, regexes masked, and string literals replaced by `\u0001<index>\u0002`. */
  text: string;
  /** String literal values by index. */
  strings: string[];
}

const STRING_TOKEN = /\u0001(\d+)\u0002/;

export { STRING_TOKEN };

const REGEX_PREFIX_TOKENS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '<',
  '>',
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'in',
  'instanceof',
  'new',
  'else',
  'yield',
  'await',
  'of',
  'do',
  'default',
]);

function consumeRegexLiteral(source: string, start: number): number {
  const n = source.length;
  let i = start + 1;
  let inClass = false;
  let closed = false;
  while (i < n) {
    const c = source[i]!;
    if (c === '\n' || c === '\r') break;
    if (c === '\\') {
      if (i + 1 < n && (source[i + 1] === '\n' || source[i + 1] === '\r')) break;
      i = Math.min(i + 2, n);
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      i += 1;
      continue;
    }
    if (c === '[') {
      inClass = true;
      i += 1;
      continue;
    }
    if (c === '/') {
      i += 1;
      closed = true;
      break;
    }
    i += 1;
  }
  if (closed) {
    while (i < n && /[a-zA-Z]/.test(source[i]!)) i += 1;
  }
  return i;
}

function maskSource(source: string): MaskedSource {
  const strings: string[] = [];
  let out = '';
  let i = 0;
  const n = source.length;
  let canStartRegex = true;
  let afterDot = false;

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i = consumeRegexLiteral(source, i);
      out += '/.../';
      canStartRegex = false;
      afterDot = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let value = '';
      i += 1;
      while (i < n) {
        const c = source[i]!;
        if (c === '\\') {
          value += source[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      out += `\u0001${strings.length}\u0002`;
      strings.push(value);
      canStartRegex = false;
      afterDot = false;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      out += ch;
      i += 1;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out += ch + next;
      i += 2;
      canStartRegex = false;
      afterDot = false;
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[a-zA-Z0-9_$]/.test(source[i]!)) i += 1;
      const ident = source.slice(start, i);
      out += ident;
      canStartRegex = !afterDot && REGEX_PREFIX_KEYWORDS.has(ident);
      afterDot = false;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[0-9a-zA-Z_]/.test(source[i]!)) i += 1;
      out += source.slice(start, i);
      canStartRegex = false;
      afterDot = false;
      continue;
    }
    out += ch;
    i += 1;
    canStartRegex = REGEX_PREFIX_TOKENS.has(ch);
    afterDot = ch === '.';
  }
  return { text: out, strings };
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
export function importsCore(source: string): boolean {
  const { text, strings } = maskSource(source);
  for (const pattern of [IMPORT_FROM, SIDE_EFFECT_IMPORT]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (isCoreSpecifier(strings[Number(match[1])] ?? '')) return true;
    }
  }
  return false;
}

/** True when the file declares itself an adapter and really imports core. */
export function isAdapter(content: string): boolean {
  if (!content.includes(ADAPTER_MARKER)) return false;
  if (!importsCore(content)) return false;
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

function adapterReason(content: string): string {
  if (!content.includes(ADAPTER_MARKER)) {
    return `missing the "${ADAPTER_MARKER}" marker`;
  }
  if (!importsCore(content)) {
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
    if (isAdapter(content)) continue;
    findings.push({
      file: rel,
      reason: `not a core adapter (${adapterReason(content)}); make it a ≤${MAX_ADAPTER_LINES}-line adapter that imports ${ADAPTER_PACKAGE}, or delete the duplicated module`,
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