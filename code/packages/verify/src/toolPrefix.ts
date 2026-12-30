/**
 * MCP tool prefix check for `af-verify`.
 *
 * Finds `createMcpHandler(…)` calls in service sources and notes those that do
 * not declare `toolPrefix`. It is advisory: the result is always `ok`, because
 * core itself refuses a tool name that breaks a declared prefix.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import type tsNamespace from 'typescript';
import type { CheckFn, CheckResult } from './exec.js';

const require = createRequire(import.meta.url);

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'build', 'out', 'coverage', 'test', 'tests', '__tests__',
  '.venv', 'venv', '__pycache__',
]);
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_OR_TYPES_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;

function sourceFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : sourceFiles(path);
    return entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_OR_TYPES_FILE.test(entry.name) ? [path] : [];
  });
}

/** Lines of `createMcpHandler` calls whose options do not visibly declare `toolPrefix`. */
function undeclaredCalls(source: string, path: string): number[] {
  // Loaded lazily, as in `adapters`, and only for files that mention the factory.
  const ts = require('typescript') as typeof tsNamespace;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const visit = (node: tsNamespace.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'createMcpHandler') {
      const options = node.arguments[0];
      const declared = options !== undefined && ts.isObjectLiteralExpression(options)
        && options.properties.some((property) => property.name?.getText(file) === 'toolPrefix');
      if (!declared) lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

/** `af-verify` `tool-prefix` check. */
export function toolPrefixCheck(dir: string): CheckFn {
  return () => {
    const started = Date.now();
    const notes: string[] = [];
    for (const path of sourceFiles(dir)) {
      let source: string;
      try {
        source = readFileSync(path, 'utf8');
      } catch {
        continue;
      }
      if (!source.includes('createMcpHandler')) continue;
      for (const line of undeclaredCalls(source, path)) {
        notes.push(`${relative(dir, path)}:${line}: createMcpHandler without toolPrefix`);
      }
    }
    const result: CheckResult = {
      name: 'tool-prefix',
      ok: true,
      detail: notes.length === 0 ? undefined : `note: ${notes.length} MCP handler(s) without toolPrefix`,
      output: notes.join('\n'),
      durationMs: Date.now() - started,
    };
    return result;
  };
}
