/**
 * `--strict-repo`: the places where a repository's files break the service
 * standard (docs/adoption/service-standard.md), rules 1-4, 9 and 11.
 *
 * Reads files only. The template's files and `shared-versions.json` are copied
 * to `dist/standard/` at build. A service without package.json is in another
 * language: the points that name a Node tool do not apply to it (rule 12).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { complete, names, parseExceptions, type Exception } from './alignment.js';
import type { CheckFn, CheckResult } from './exec.js';

export interface RepoFinding {
  rule: number;
  file: string;
  present: string;
  wanted: string;
}

export interface RepoReport {
  findings: RepoFinding[];
  /** Findings an approved exception covers. */
  excepted: RepoFinding[];
  /** Problems in af-verify.json. */
  errors: string[];
}

export interface RepoOptions {
  /**
   * Repository root, when the service's code root (`dir`) is a subfolder of a
   * mixed-language repository. Repository files (rules 1 and 11) are looked for
   * there first, then in the code root. Defaults to `dir`.
   */
  repoRoot?: string;
}

const RULES = [1, 2, 3, 4, 9, 11];
const WORKFLOW = '.github/workflows/ci.yml';
const REQUIRED = [
  'test/', 'entrypoint.sh', 'af-verify.json', 'compose.yaml', '.env.example', '.dockerignore', 'README.md',
  'CHANGELOG.md', 'LICENSE', 'SECURITY.md', 'CONTRIBUTING.md', 'docs/ARCHITECTURE.md', 'docs/CHARTER.md',
];
/** Other names a required file is found under. */
const OTHER_NAMES: Record<string, readonly string[]> = {
  'test/': ['tests', '__tests__', 'spec'],
  'entrypoint.sh': ['docker-entrypoint.sh'],
  'compose.yaml': ['compose.yml', 'docker-compose.yml', 'docker-compose.yaml'],
  '.env.example': ['.env.sample', '.env.template', 'env.example'],
  'README.md': ['README', 'readme.md'],
  'CHANGELOG.md': ['CHANGELOG', 'changelog.md'],
  LICENSE: ['LICENSE.md', 'LICENSE.txt', 'LICENCE'],
  'docs/ARCHITECTURE.md': ['ARCHITECTURE.md'],
  'docs/CHARTER.md': ['CHARTER.md'],
};
const SCRIPTS = ['build', 'dev', 'icons', 'lint', 'start', 'test', 'typecheck', 'verify'];
const LABELS = ['version', 'revision', 'source'].map((name) => `org.opencontainers.image.${name}`);
/** Addresses core owns below `/api/`. */
const CORE_ADDRESSES = new Set(['assistant', 'audit', 'auth', 'capabilities', 'health', 'keys', 'mcp', 'openapi.json', 'ready']);
/** Other names for core's addresses. */
const ALIASES: Record<string, string> = {
  'api-keys': 'keys', api_keys: 'keys', apikeys: 'keys', 'audit-log': 'audit', 'audit-logs': 'audit',
  healthz: 'health', readyz: 'ready',
};
/** Protocol addresses core owns, and the handler of `@agent-fabric/core/protocol` each is served by. */
const PROTOCOL_ADDRESSES: Record<string, string> = {
  'v1/chat/completions': 'createChatCompletionsHandler',
  'v1/models': 'createModelsHandler',
  'ag-ui': 'createAgUiHandler',
  'ag-ui/[]': 'createAgUiHandler',
};
const ALIAS_RE = new RegExp(`(?<![\\w.-])/api/(${Object.keys(ALIASES).join('|')})(?![\\w-])`);
const SKIPPED_DIRS = new Set(['.git', '.next', '.venv', 'build', 'coverage', 'dist', 'node_modules', 'out', 'vendor', 'venv', '__pycache__']);
const SOURCE_EXTENSIONS = new Set(['.cjs', '.go', '.js', '.jsx', '.mjs', '.py', '.rs', '.sh', '.ts', '.tsx']);
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$|_test\.go$|(^|\/)test_[^/]+\.py$/;

/** The template files packed at build; in this repository's sources, the template itself. */
function standardFile(file: string): string {
  const packed = new URL('./standard/', import.meta.url);
  const base = existsSync(packed) ? packed : new URL('../../../template/', import.meta.url);
  return readFileSync(fileURLToPath(new URL(file, base)), 'utf8');
}

interface Manifest {
  private?: unknown;
  license?: unknown;
  engines?: { node?: string };
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  prettier?: unknown;
  eslintConfig?: unknown;
}

type Add = (rule: number, file: string, present: string, wanted: string) => void;

const read = (dir: string, file: string): string | undefined => {
  const path = join(dir, file);
  return existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'utf8') : undefined;
};

function files(dir: string, under = ''): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap((entry) => {
    const path = under ? `${under}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : files(dir, path);
    return entry.isFile() ? [path] : [];
  }).sort();
}

function checkFiles(dir: string, repoRoot: string, manifest: Manifest | undefined, add: Add): void {
  /** The roots a repository file may live in: the repository root, then the code root. */
  const roots = repoRoot === dir ? [dir] : [repoRoot, dir];
  /** Whether a required file (a file, or a directory when its name ends in `/`) is there. */
  const present = (file: string): boolean => roots.some((root) => {
    const path = join(root, file);
    return existsSync(path) && statSync(path).isDirectory() === file.endsWith('/');
  });
  const required = [...REQUIRED];
  const dependencies = { ...manifest?.dependencies, ...manifest?.devDependencies };
  if (manifest) required.push('eslint.config.mjs', 'vitest.config.mjs');
  if (dependencies.next) required.push('next.config.mjs');
  if (dependencies.tailwindcss) required.push('tailwind.config.mjs', 'postcss.config.mjs');
  for (const file of required) {
    if (present(file)) continue;
    const other = OTHER_NAMES[file]?.find((name) => roots.some((root) => existsSync(join(root, name))));
    add(1, file, other ?? 'missing', file);
  }
  const top = new Set(roots.flatMap((root) => readdirSync(root)));
  for (const file of [...top].sort()) {
    const config = /^(.+\.config)\.(js|cjs|ts|mts|cts)$/.exec(file);
    if (config) add(1, file, file, `${config[1]}.mjs`);
    if (/^\.prettierrc|^prettier\.config\./.test(file)) add(1, file, 'Prettier configuration', 'none');
    if (/^\.eslintrc/.test(file)) add(1, file, 'lint configuration', 'only the template\'s eslint.config.mjs');
  }
  if (manifest?.prettier !== undefined) add(1, 'package.json', 'key "prettier"', 'no Prettier configuration');
  if (manifest?.eslintConfig !== undefined) add(1, 'package.json', 'key "eslintConfig"', 'no lint configuration');
  const lintRoot = roots.find((root) => read(root, 'eslint.config.mjs') !== undefined);
  const lint = lintRoot === undefined ? undefined : read(lintRoot, 'eslint.config.mjs');
  if (lint !== undefined && lint !== standardFile('eslint.config.mjs')) {
    add(1, 'eslint.config.mjs', 'differs from the template', 'the template\'s file unchanged');
  }
  const licenseRoot = roots.find((root) => read(root, 'LICENSE') !== undefined);
  const license = licenseRoot === undefined ? undefined : read(licenseRoot, 'LICENSE');
  if (license !== undefined && !/^\s*MIT License/.test(license)) {
    add(1, 'LICENSE', license.trim().split('\n')[0] ?? '', 'MIT License');
  }
}

function checkPackage(manifest: Manifest, add: Add): void {
  const shared = JSON.parse(standardFile('shared-versions.json')) as {
    engines: { node: string };
    packages: Record<string, string>;
    optionalPackages: Record<string, string>;
  };
  const differs = (present: string, wanted: string): void => add(2, 'package.json', present, wanted);
  const wanted = { ...shared.packages, ...shared.optionalPackages };
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    for (const [name, range] of Object.entries(manifest[field] ?? {})) {
      if (Object.hasOwn(wanted, name) && wanted[name] !== range) differs(`${name} ${range}`, `${name} ${wanted[name]}`);
    }
  }
  const node = manifest.engines?.node;
  if (node !== shared.engines.node) differs(`engines.node ${node ?? 'missing'}`, `engines.node ${shared.engines.node}`);
  if (manifest.private !== true) differs(`private ${String(manifest.private ?? 'missing')}`, 'private true');
  if (manifest.license !== 'MIT') differs(`license ${String(manifest.license ?? 'missing')}`, 'license MIT');

  for (const name of SCRIPTS) {
    if (!manifest.scripts?.[name]) add(3, 'package.json', `no script "${name}"`, `script "${name}"`);
  }
  const test = manifest.scripts?.test;
  if (test && !/(^|[\s;&|])vitest($|[\s;&|])/.test(test)) add(3, 'package.json', `test: ${test}`, 'tests run with vitest');
}

interface Instruction {
  name: string;
  args: string;
}

function stages(dockerfile: string): { from: string; alias?: string; body: Instruction[] }[] {
  const text = dockerfile.replace(/^[ \t]*#.*(\r?\n|$)/gm, '').replace(/\\[ \t]*\r?\n/g, ' ');
  const result: { from: string; alias?: string; body: Instruction[] }[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*([A-Za-z]+)\s+(.*?)\s*$/.exec(line);
    if (!match) continue;
    const name = match[1]!.toUpperCase();
    const args = match[2]!;
    if (name === 'FROM') {
      const [from = '', as, alias] = args.split(/\s+/).filter((word) => !word.startsWith('--'));
      result.push({ from, ...(as?.toLowerCase() === 'as' && alias ? { alias: alias.toLowerCase() } : {}), body: [] });
    } else result.at(-1)?.body.push({ name, args });
  }
  return result;
}

function checkImage(dir: string, repoRoot: string, node: boolean, add: Add): void {
  const differs = (present: string, wanted: string): void => add(4, 'Dockerfile', present, wanted);
  const dockerfile = read(dir, 'Dockerfile') ?? (repoRoot === dir ? undefined : read(repoRoot, 'Dockerfile'));
  if (dockerfile === undefined) return differs('missing', 'Dockerfile');
  const all = stages(dockerfile);
  const image = stages(standardFile('Dockerfile'))[0]!.from;

  // The final image holds what its own stage and the stages it starts from set.
  const chain: Instruction[] = [];
  let index = all.length - 1;
  while (index >= 0) {
    const stage = all[index]!;
    chain.unshift(...stage.body);
    index = all.slice(0, index).findLastIndex((earlier) => earlier.alias === stage.from.toLowerCase());
  }
  if (node) {
    const aliases = new Set(all.flatMap((stage) => stage.alias ?? []));
    const others = new Set(all.map((stage) => stage.from).filter((from) => from !== 'scratch' && !aliases.has(from.toLowerCase())));
    for (const from of others) if (from !== image) differs(`FROM ${from}`, `FROM ${image}`);
  }
  const last = (name: string): string | undefined => chain.findLast((step) => step.name === name)?.args;
  const user = last('USER');
  if (user !== 'node' && user !== 'node:node') differs(user ? `USER ${user}` : 'no USER', 'USER node');
  const ports = chain.filter((step) => step.name === 'EXPOSE').flatMap((step) => step.args.split(/\s+/));
  if (!ports.some((port) => port === '3000' || port === '3000/tcp')) {
    differs(ports.length ? `EXPOSE ${ports.join(' ')}` : 'no EXPOSE', 'EXPOSE 3000');
  }
  const health = last('HEALTHCHECK');
  if (!health || !/\/api\/health(?![\w/-])/.test(health)) {
    differs(health ? `HEALTHCHECK ${health}` : 'no HEALTHCHECK', 'HEALTHCHECK on /api/health');
  }
  const labels = new Set(chain.filter((step) => step.name === 'LABEL').flatMap((step) =>
    [...step.args.matchAll(/"?([\w.-]+)"?(?:=|\s+)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+)/g)]
      .filter((match) => !['""', "''"].includes(match[2]!))
      .map((match) => match[1]!)));
  for (const label of LABELS) if (!labels.has(label)) differs(`no label ${label}`, `label ${label}`);
}
/** Core addresses whose first part is open to no other route. */
const CORE_PATHS = new Set(['a2a', 'user/preferences']);

const plural = (word: string): boolean => /s$/.test(word) && !/(ss|us|is)$/.test(word);

/** What is wrong with a Next.js route's address, if anything. */
function addressProblem(segments: readonly string[]): { present: string; wanted: string } | undefined {
  const present = `/api/${segments.join('/')}`.replace(/\[+(?:\.\.\.)?([^\]]+)\]+/g, '{$1}');
  const [first] = segments;
  if (first === undefined || first.startsWith('[...') || first.startsWith('[[...')) return undefined;
  if (Object.hasOwn(ALIASES, first)) return { present, wanted: `/api/${[ALIASES[first], ...segments.slice(1)].join('/')}` };
  if (CORE_ADDRESSES.has(first) || CORE_PATHS.has(segments.join('/'))) return undefined;
  const nouns = segments.filter((segment, i) => i === 0 || (!segment.startsWith('[') && segments[i + 1]?.startsWith('[')));
  if (nouns.every((noun) => !noun.startsWith('[') && plural(noun))) return undefined;
  return { present, wanted: '/api/<things>/{id} with plural nouns' };
}

/** Source file behind a local import of `from` (`./x`, or `@/x` below `src/` or the root). */
function localImport(dir: string, from: string, specifier: string): string | undefined {
  let bases: string[];
  if (specifier.startsWith('.')) bases = [join(dirname(from), specifier)];
  else if (specifier.startsWith('@/')) bases = [join('src', specifier.slice(2)), specifier.slice(2)];
  else return undefined;
  for (const base of bases) {
    const stem = base.replace(/\.[cm]?jsx?$/, '');
    for (const candidate of [base, ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'].map((end) => stem + end)]) {
      if (SOURCE_EXTENSIONS.has(extname(candidate)) && read(dir, candidate) !== undefined) return candidate;
    }
  }
  return undefined;
}

/** Whether the route, or a local module it imports, takes `handler` from `@agent-fabric/core/protocol`. */
function usesCoreHandler(dir: string, route: string, handler: string): boolean {
  const imported = new RegExp(`^[ \\t]*(?:import|export)\\s*\\{[^}]*\\b${handler}\\b[^}]*\\}\\s*from\\s*['"]@agent-fabric/core/protocol['"]`, 'm');
  const seen = new Set([route]);
  const queue = [route];
  for (const file of queue) {
    const text = (read(dir, file) ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
    if (imported.test(text)) return true;
    for (const match of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const next = localImport(dir, file, match[1]!);
      if (next && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function checkAddresses(dir: string, add: Add): void {
  for (const file of files(dir)) {
    if (!SOURCE_EXTENSIONS.has(extname(file)) || TEST_PATH_RE.test(file)) continue;
    const route = /^(?:src\/)?(?:app\/api\/(.*\/)?route|pages\/api\/(.*))\.[cm]?[jt]sx?$/.exec(file);
    if (route) {
      const segments = (route[1] ?? route[2] ?? '').split('/')
        .filter((segment) => segment && segment !== 'index' && !/^(\(.*\)|@.*)$/.test(segment));
      const address = segments.map((segment) => (/^\[[^.\]]+\]$/.test(segment) ? '[]' : segment)).join('/');
      if (Object.hasOwn(PROTOCOL_ADDRESSES, address)) {
        const handler = PROTOCOL_ADDRESSES[address]!;
        if (!usesCoreHandler(dir, file, handler)) {
          add(9, file, `own /api/${segments.join('/').replace('[', '{').replace(']', '}')}`, `${handler} of @agent-fabric/core/protocol`);
        }
      } else {
        const problem = addressProblem(segments);
        if (problem) add(9, file, problem.present, problem.wanted);
      }
    }
    readFileSync(join(dir, file), 'utf8').split('\n').forEach((line, i) => {
      const alias = ALIAS_RE.exec(line)?.[1];
      if (alias) add(9, file, `/api/${alias} (line ${i + 1})`, `/api/${ALIASES[alias]}`);
    });
  }
}

function checkWorkflows(repoRoot: string, dir: string, add: Add): void {
  const roots = repoRoot === dir ? [dir] : [repoRoot, dir];
  const root = roots.find((candidate) => read(candidate, WORKFLOW) !== undefined);
  const workflow = root === undefined ? undefined : read(root, WORKFLOW);
  if (workflow !== standardFile(WORKFLOW)) {
    add(11, WORKFLOW, workflow === undefined ? 'missing' : 'differs from the template', 'the template\'s file unchanged');
  }
}

/** `repo.exceptions` of af-verify.json, in the form of `alignment.exceptions` with `rule-<n>` as the id. */
function loadExceptions(dir: string, repoRoot: string, errors: string[]): Map<string, Exception> {
  const exceptions = new Map<string, Exception>();
  const fail = (message: string): void => {
    errors.push(`af-verify.json: ${message}`);
  };
  const root = read(dir, 'af-verify.json') === undefined && repoRoot !== dir ? repoRoot : dir;
  let repo: unknown;
  try {
    repo = (JSON.parse(read(root, 'af-verify.json') ?? '{}') as { repo?: unknown } | null)?.repo;
  } catch (error) {
    errors.push(`invalid af-verify.json: ${error instanceof Error ? error.message : String(error)}`);
    return exceptions;
  }
  if (repo === undefined) return exceptions;
  if (typeof repo !== 'object' || repo === null || Array.isArray(repo)) {
    fail('repo must be an object');
    return exceptions;
  }
  for (const key of Object.keys(repo)) if (key !== 'exceptions') fail(`unknown key repo.${key} (exceptions)`);
  parseExceptions((repo as { exceptions?: unknown }).exceptions, 'repo', exceptions, fail);
  return exceptions;
}

export function checkRepo(dir: string, options: RepoOptions = {}): RepoReport {
  const repoRoot = options.repoRoot ?? dir;
  const all: RepoFinding[] = [];
  const errors: string[] = [];
  const add: Add = (rule, file, present, wanted) => void all.push({ rule, file, present, wanted });

  const text = read(dir, 'package.json');
  let manifest: Manifest | undefined;
  if (text !== undefined) {
    try {
      manifest = JSON.parse(text) as Manifest;
    } catch {
      manifest = {};
      add(2, 'package.json', 'invalid JSON', 'a package.json');
    }
  }
  checkFiles(dir, repoRoot, manifest, add);
  if (manifest) checkPackage(manifest, add);
  checkImage(dir, repoRoot, manifest !== undefined, add);
  checkAddresses(dir, add);
  checkWorkflows(repoRoot, dir, add);

  const exceptions = loadExceptions(dir, repoRoot, errors);
  const covered = new Set<RepoFinding>();
  for (const [id, exception] of exceptions) {
    const rule = RULES.find((number) => `rule-${number}` === id);
    if (rule === undefined) {
      errors.push(`af-verify.json: unknown id "${id}" in repo.exceptions (${RULES.map((number) => `rule-${number}`).join(', ')})`);
      continue;
    }
    if (!complete(exception)) continue;
    for (const path of exception.files!) {
      const found = all.filter((finding) => finding.rule === rule && names(path, finding.file));
      if (found.length === 0) errors.push(`exception for "${id}": no finding in ${path}; remove it from files`);
      for (const finding of found) covered.add(finding);
    }
  }
  return {
    findings: all.filter((finding) => !covered.has(finding)),
    excepted: all.filter((finding) => covered.has(finding)),
    errors,
  };
}

export function repoCheck(dir: string, options: RepoOptions = {}): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'repo', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const { findings, excepted, errors } = checkRepo(dir, options);
      const line = (finding: RepoFinding): string =>
        `rule ${finding.rule} ${finding.file}: present ${finding.present}; wanted ${finding.wanted}`;
      const output = [
        ...findings.map((finding) => `FAIL ${line(finding)}`),
        ...errors.map((error) => `FAIL ${error}`),
        ...excepted.map((finding) => `excepted ${line(finding)}`),
      ].join('\n');
      const count = findings.length + errors.length;
      const detail = count ? `${count} finding(s)` : excepted.length ? `${excepted.length} excepted` : undefined;
      return result(count === 0, detail, output);
    } catch (error) {
      return result(false, 'could not run', error instanceof Error ? error.message : String(error));
    }
  };
}
