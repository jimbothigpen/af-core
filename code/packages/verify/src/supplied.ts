/**
 * `supplied`: what core gives every service and a service therefore does not set
 * itself: the font, the shown version, and one version for the core packages.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';
import { stripCommentsKeepLines, stripCssCommentsKeepLines } from './ui.js';

export interface SuppliedFinding {
  file: string;
  message: string;
}

const CORE = '@agent-fabric/core';
const PACKAGES = [CORE, '@agent-fabric/verify', '@agent-fabric/models'];
const SKIPPED_DIRS = new Set(['.git', '.next', 'build', 'coverage', 'dist', 'node_modules', 'out', 'vendor', '.venv', 'venv', '__pycache__']);
const SOURCE_RE = /\.([cm]?[jt]sx?|s?css)$/;
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$/;
const FONT_LOADS = [
  /next\/font(\/\w+)?(?=['"])/,
  /(?<=['"~])@fontsource(-variable)?(?=\/)/,
  /@font-face/,
  /fonts\.(googleapis|gstatic)\.com/,
  /\bfontClassName\b/,
];

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function sources(dir: string, under = ''): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap((entry) => {
    const path = under ? `${under}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : sources(dir, path);
    return entry.isFile() && SOURCE_RE.test(path) && !TEST_PATH_RE.test(path) ? [path] : [];
  }).sort();
}

/** The text between the bracket at `open` and its partner. */
function enclosed(source: string, open: number): string {
  let depth = 0;
  let quote = '';
  for (let i = open; i < source.length; i += 1) {
    const char = source[i]!;
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') quote = char;
    else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char) && --depth === 0) return source.slice(open + 1, i);
  }
  return source.slice(open + 1);
}

/** Whether an expression is, or names a constant that is, an object with its own `version` key. */
function setsVersion(source: string, expression: string): boolean {
  let object = expression.trim();
  if (/^[A-Za-z_$][\w$]*$/.test(object)) {
    const declared = new RegExp(`\\b(?:const|let|var)\\s+${object.replaceAll('$', '\\$')}\\b[^=;]*=\\s*(?=\\{)`).exec(source);
    if (!declared) return false;
    object = `{${enclosed(source, declared.index + declared[0].length)}}`;
  }
  if (!object.startsWith('{')) return false;
  let body = enclosed(object, 0);
  // Empty every nested bracket pair and string, so only the object's own keys remain.
  body = body.replace(/(["'])version\1(?=\s*:)/g, 'version').replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
  for (let previous = ''; previous !== body; ) {
    previous = body;
    body = body.replace(/\(([^()[\]{}]+)\)|\[([^()[\]{}]+)\]|\{([^()[\]{}]+)\}/g, '""');
  }
  return body.split(',').some((part) => /^\s*version\s*(:|$)/.test(part));
}

function versionSettings(source: string): string[] {
  const found: string[] = [];
  for (const call of source.matchAll(/\bcreateHealthHandler\s*\(/g)) {
    if (setsVersion(source, enclosed(source, call.index + call[0].length - 1))) found.push('createHealthHandler');
  }
  for (const tag of source.matchAll(/<ServiceShell(?=[\s/>])/g)) {
    for (let i = tag.index + tag[0].length; i < source.length && source[i] !== '>'; i += 1) {
      if (source[i] !== '{') continue;
      const value = enclosed(source, i);
      if (/\bservice\s*=\s*$/.test(source.slice(tag.index, i)) && setsVersion(source, value)) found.push('ServiceShell');
      i += value.length + 1;
    }
  }
  return found;
}

function installedVersion(dir: string, name: string): string | undefined {
  for (let at = resolve(dir); ; at = dirname(at)) {
    const path = join(at, 'node_modules', name, 'package.json');
    if (existsSync(path)) return (JSON.parse(readFileSync(path, 'utf8')) as { version?: string }).version;
    if (dirname(at) === at) return undefined;
  }
}

function packageFindings(dir: string, declared: Record<string, string>): SuppliedFinding[] {
  const findings: SuppliedFinding[] = [];
  const core = installedVersion(dir, CORE);
  for (const name of PACKAGES.slice(1)) {
    const range = declared[name];
    if (range !== undefined && range !== declared[CORE]) {
      findings.push({ file: 'package.json', message: `${name} ${range} differs from ${CORE} ${declared[CORE]}; declare the same` });
    }
    const version = installedVersion(dir, name);
    if (core && version && version !== core) {
      findings.push({ file: 'node_modules', message: `${name} ${version} differs from ${CORE} ${core}; install ${core}` });
    }
  }
  const browserVersion = '1.60.0';
  const browserRange = declared['playwright-core'];
  if (browserRange !== undefined && browserRange !== browserVersion) {
    findings.push({ file: 'package.json', message: `playwright-core ${browserRange} must be exactly ${browserVersion} to match the shared browsers` });
  }
  const browserInstalled = installedVersion(dir, 'playwright-core');
  if (browserInstalled !== undefined && browserInstalled !== browserVersion) {
    findings.push({ file: 'node_modules', message: `playwright-core ${browserInstalled} must be exactly ${browserVersion} to match the shared browsers` });
  }
  return findings;
}

/** Nothing to report for a directory that does not depend on core. */
export function checkSupplied(dir: string): SuppliedFinding[] {
  const path = join(dir, 'package.json');
  if (!existsSync(path)) return [];
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Manifest;
  const declared = { ...manifest.devDependencies, ...manifest.dependencies };
  if (declared[CORE] === undefined) return [];

  const findings = packageFindings(dir, declared);
  for (const file of sources(dir)) {
    const raw = readFileSync(join(dir, file), 'utf8');
    const css = /\.s?css$/.test(file);
    const source = css ? stripCssCommentsKeepLines(raw) : stripCommentsKeepLines(raw);
    for (const pattern of FONT_LOADS) {
      const load = pattern.exec(source)?.[0];
      if (load) findings.push({ file, message: `own font load (${load}); core's styles.css supplies the font` });
    }
    if (css) continue;
    if (/^\s*(['"])use client\1/.test(source) && /<ServiceShell(?=[\s/>])/.test(source)) {
      findings.push({ file, message: 'ServiceShell is rendered by a client component; render it from a server component, so core gives it the version' });
    }
    for (const target of versionSettings(source)) {
      findings.push({ file, message: `${target} is given a version; leave it out, core resolves it` });
    }
  }
  return findings;
}

export function suppliedCheck(dir: string): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'supplied', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const findings = checkSupplied(dir);
      const output = findings.map((finding) => `FAIL ${finding.file}: ${finding.message}`).join('\n');
      return result(findings.length === 0, findings.length ? `${findings.length} finding(s)` : undefined, output);
    } catch (error) {
      return result(false, 'could not run', error instanceof Error ? error.message : String(error));
    }
  };
}
