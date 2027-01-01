/**
 * `--strict-repo`: the places where a repository's files break the service
 * standard (docs/adoption/service-standard.md), rules 1-4, 9 and 11.
 *
 * Reads files only. The template's files and `shared-versions.json` are copied
 * to `dist/standard/` at build. A service without package.json is in another
 * language: the points that name a Node tool do not apply to it (rule 12).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as ts from 'typescript';
import { complete, names, parseExceptions, parseSources, type Exception } from './alignment.js';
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
/** Where core's handler of a protocol address comes from. */
export interface CoreHandler {
  /** The subpath of core that has the handlers. */
  module: string;
  /** The exports of it that answer the address. */
  handlers: readonly string[];
  /** The property of the result of `createServiceAgents`, when it serves the address. */
  agent?: string;
}

const protocol = (handler: string, agent?: string): CoreHandler =>
  ({ module: '@agent-fabric/core/protocol', handlers: [handler], ...(agent ? { agent } : {}) });

/** Protocol addresses core owns. */
const PROTOCOL_ADDRESSES: Record<string, CoreHandler> = {
  'v1/chat/completions': protocol('createChatCompletionsHandler', 'chatCompletions'),
  'v1/models': protocol('createModelsHandler', 'models'),
  'ag-ui': protocol('createAgUiHandler', 'agui'),
  'ag-ui/[]': protocol('createAgUiHandler'),
};
/** Exports of a route file that answer a request; `default` is the pages router. */
const REQUEST_EXPORTS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'default']);
const require = createRequire(import.meta.url);
const ALIAS_RE = new RegExp(`(?<![\\w.-])/api/(${Object.keys(ALIASES).join('|')})(?![\\w-])`);
const SKIPPED_DIRS = new Set(['.git', '.next', '.venv', 'build', 'coverage', 'dist', 'node_modules', 'out', 'vendor', 'venv', '__pycache__']);
const SOURCE_EXTENSIONS = new Set(['.cjs', '.go', '.js', '.jsx', '.mjs', '.py', '.rs', '.sh', '.ts', '.tsx']);
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$|_test\.go$|(^|\/)test_[^/]+\.py$/;
/** Manifest files of a non-Node component at a repository root. */
const NON_NODE_MANIFESTS = [
  'go.mod', 'go.work', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json',
];
const NODE_IMAGE_RE = /^(?:docker\.io\/library\/)?node(?::|@|\/)/i;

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

/** Whether the Dockerfile at `root` belongs to a Node service and gets the Node image layout. */
function nodeLayoutApplies(root: string, hasNodeManifest: boolean): boolean {
  if (read(root, 'package.json') !== undefined) return true;
  if (!hasNodeManifest) return false;
  return !NON_NODE_MANIFESTS.some((file) => read(root, file) !== undefined);
}

function checkImage(dir: string, repoRoot: string, node: boolean, add: Add): void {
  const differs = (present: string, wanted: string): void => add(4, 'Dockerfile', present, wanted);
  const own = read(dir, 'Dockerfile');
  const dockerfile = own ?? (repoRoot === dir ? undefined : read(repoRoot, 'Dockerfile'));
  if (dockerfile === undefined) return differs('missing', 'Dockerfile');
  const root = own !== undefined ? dir : repoRoot;
  const all = stages(dockerfile);
  const image = stages(standardFile('Dockerfile'))[0]!.from;
  const nodeLayout = nodeLayoutApplies(root, node);

  // The final image holds what its own stage and the stages it starts from set.
  const chain: Instruction[] = [];
  let index = all.length - 1;
  while (index >= 0) {
    const stage = all[index]!;
    chain.unshift(...stage.body);
    index = all.slice(0, index).findLastIndex((earlier) => earlier.alias === stage.from.toLowerCase());
  }
  const aliases = new Set(all.flatMap((stage) => stage.alias ?? []));
  const others = new Set(all.map((stage) => stage.from).filter((from) => from !== 'scratch' && !aliases.has(from.toLowerCase())));
  if (nodeLayout) {
    for (const from of others) if (from !== image) differs(`FROM ${from}`, `FROM ${image}`);
  } else {
    // Another language's component keeps its own base images; a Node stage still uses the template's.
    for (const from of others) if (NODE_IMAGE_RE.test(from) && from !== image) differs(`FROM ${from}`, `FROM ${image}`);
  }
  if (nodeLayout) {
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

/** What a name stands for: a declaration of a file, or something imported. */
type Target = { node: ts.Node } | { file: string; module: string; name: string };
/** What is looked for: the route's core handler, or the result of `createServiceAgents`. */
type Wanted = 'handler' | 'agents';

/**
 * Whether what the route exports uses core's handler: one of
 * `core.module`, or the address of the result of
 * `createServiceAgents`, directly or through local modules. Importing either
 * without using it does not count. Every exported request method has to.
 */
export function usesCoreHandler(dir: string, route: string, core: CoreHandler): boolean {
  const t = require('typescript') as typeof ts;
  const parsed = new Map<string, ts.SourceFile | undefined>();
  const parse = (file: string): ts.SourceFile | undefined => {
    if (!parsed.has(file)) parsed.set(file, parseSources(dir, [file])[0]?.ast);
    return parsed.get(file);
  };
  const literal = (node: ts.Node | undefined): string | undefined =>
    node && t.isStringLiteralLike(node) ? node.text : undefined;
  const has = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
    t.canHaveModifiers(node) && (t.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);

  /** The identifier or binding element that declares `name` in a binding. */
  function bound(binding: ts.BindingName, name: string): ts.Node | undefined {
    if (t.isIdentifier(binding)) return binding.text === name ? binding.parent : undefined;
    for (const element of binding.elements) {
      const found = t.isBindingElement(element) ? bound(element.name, name) : undefined;
      if (found) return found;
    }
    return undefined;
  }

  function declared(file: string, statements: readonly ts.Statement[], name: string): Target | undefined {
    for (const statement of statements) {
      if (t.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const node = bound(declaration.name, name);
          if (node) return { node };
        }
      } else if ((t.isFunctionDeclaration(statement) || t.isClassDeclaration(statement)) && statement.name?.text === name) {
        return { node: statement };
      } else if (t.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
        const module = literal(statement.moduleSpecifier)!;
        const clause = statement.importClause;
        if (clause?.name?.text === name) return { file, module, name: 'default' };
        const bindings = clause?.namedBindings;
        const element = bindings && t.isNamedImports(bindings)
          ? bindings.elements.find((item) => !item.isTypeOnly && item.name.text === name)
          : undefined;
        if (element) return { file, module, name: (element.propertyName ?? element.name).text };
      }
    }
    return undefined;
  }

  function lookup(id: ts.Identifier): Target | undefined {
    const file = id.getSourceFile().fileName;
    for (let scope: ts.Node = id.parent; scope; scope = scope.parent) {
      if (t.isFunctionLike(scope) && scope.parameters.some((parameter) => bound(parameter.name, id.text))) return undefined;
      if (t.isSourceFile(scope) || t.isBlock(scope) || t.isModuleBlock(scope) || t.isCaseOrDefaultClause(scope)) {
        const found = declared(file, scope.statements, id.text);
        if (found) return found;
      }
    }
    return undefined;
  }

  /** The names a file exports, each with what it stands for. */
  function exportsOf(file: string, seen = new Set<string>()): Map<string, Target> {
    const found = new Map<string, Target>();
    const source = parse(file);
    if (!source || seen.has(file)) return found;
    seen.add(file);
    for (const statement of source.statements) {
      if (t.isExportAssignment(statement)) {
        found.set('default', { node: statement.expression });
      } else if (t.isExportDeclaration(statement)) {
        if (statement.isTypeOnly) continue;
        const module = literal(statement.moduleSpecifier);
        const clause = statement.exportClause;
        if (clause && t.isNamedExports(clause)) {
          for (const element of clause.elements) {
            if (element.isTypeOnly) continue;
            const name = (element.propertyName ?? element.name).text;
            const target = module ? { file, module, name } : declared(file, source.statements, name);
            if (target) found.set(element.name.text, target);
          }
        } else if (!clause && module) {
          const next = localImport(dir, file, module);
          if (next) for (const [name, target] of exportsOf(next, seen)) found.set(name, target);
        }
      } else if (has(statement, t.SyntaxKind.ExportKeyword)) {
        if (t.isVariableStatement(statement)) {
          const add = (binding: ts.BindingName): void => {
            if (t.isIdentifier(binding)) found.set(binding.text, { node: binding.parent });
            else for (const element of binding.elements) if (t.isBindingElement(element)) add(element.name);
          };
          for (const declaration of statement.declarationList.declarations) add(declaration.name);
        } else if (t.isFunctionDeclaration(statement) || t.isClassDeclaration(statement)) {
          const name = has(statement, t.SyntaxKind.DefaultKeyword) ? 'default' : statement.name?.text;
          if (name) found.set(name, { node: statement });
        }
      }
    }
    return found;
  }

  /** The declaration behind a target, following imports of local modules. */
  function declaration(target: Target | undefined): ts.Node | undefined {
    const seen = new Set<string>();
    while (target && !('node' in target)) {
      const next = localImport(dir, target.file, target.module);
      if (!next || seen.has(`${next} ${target.name}`)) return undefined;
      seen.add(`${next} ${target.name}`);
      target = exportsOf(next).get(target.name);
    }
    return target?.node;
  }

  function reaches(target: Target, wanted: Wanted, seen: Set<ts.Node>): boolean {
    if (!('node' in target)) {
      if (wanted === 'agents' && target.module === '@agent-fabric/core/agent') return target.name === 'createServiceAgents';
      if (wanted === 'handler' && target.module === core.module) return core.handlers.includes(target.name);
    }
    const node = declaration(target);
    if (!node || seen.has(node)) return false;
    seen.add(node);
    // A destructured name also depends on what is taken apart.
    let outer = node;
    while (t.isBindingElement(outer)) outer = outer.parent.parent;
    return contains(node, wanted, seen) ||
      (outer !== node && t.isVariableDeclaration(outer) && !!outer.initializer && contains(outer.initializer, wanted, seen)) ||
      (t.isVariableDeclaration(outer) && t.isIdentifier(outer.name) && assignedValue(outer, wanted, seen));
  }

  function assignedValue(declared: ts.VariableDeclaration, wanted: Wanted, seen: Set<ts.Node>): boolean {
    const visit = (node: ts.Node): boolean => {
      if (t.isBinaryExpression(node) && t.isIdentifier(node.left) &&
        (node.operatorToken.kind === t.SyntaxKind.EqualsToken ||
          node.operatorToken.kind === t.SyntaxKind.QuestionQuestionEqualsToken ||
          node.operatorToken.kind === t.SyntaxKind.BarBarEqualsToken) &&
        declaration(lookup(node.left)) === declared && contains(node.right, wanted, seen)) return true;
      return node.forEachChild((child) => visit(child) || undefined) ?? false;
    };
    return visit(declared.getSourceFile());
  }

  function contains(node: ts.Node, wanted: Wanted, seen: Set<ts.Node>): boolean {
    if (t.isTypeNode(node)) return false;
    if (wanted === 'handler' && core.agent && takesAddress(node, core.agent)) return true;
    if (t.isIdentifier(node) && isReference(node)) {
      const target = lookup(node);
      if (target && reaches(target, wanted, seen)) return true;
    }
    return node.forEachChild((child) => contains(child, wanted, seen) || undefined) ?? false;
  }

  /** Whether an identifier reads a value, rather than naming a property. */
  function isReference(id: ts.Identifier): boolean {
    const parent = id.parent;
    if (t.isBindingElement(parent)) return parent.propertyName !== id;
    return !((t.isPropertyAccessExpression(parent) || t.isPropertyAssignment(parent) || t.isMethodDeclaration(parent)) &&
      parent.name === id);
  }

  const fromAgents = (node: ts.Node): boolean => contains(node, 'agents', new Set());

  /** `agents.models`, `const { models } = agents`, or `f('models')` where `f` reads `agents[name]`. */
  function takesAddress(node: ts.Node, address: string): boolean {
    if (t.isPropertyAccessExpression(node)) return node.name.text === address && fromAgents(node.expression);
    if (t.isElementAccessExpression(node)) {
      return literal(node.argumentExpression) === address && fromAgents(node.expression);
    }
    if (t.isBindingElement(node)) {
      const key = node.propertyName ?? node.name;
      const from = node.parent.parent;
      return t.isIdentifier(key) && key.text === address && t.isVariableDeclaration(from) &&
        !!from.initializer && fromAgents(from.initializer);
    }
    if (!t.isCallExpression(node) || !t.isIdentifier(node.expression)) return false;
    const index = node.arguments.findIndex((argument) => literal(argument) === address);
    if (index < 0) return false;
    let called = declaration(lookup(node.expression));
    if (called && t.isVariableDeclaration(called)) called = called.initializer;
    if (!called || !t.isFunctionLike(called)) return false;
    const parameter = called.parameters[index]?.name;
    if (!parameter || !t.isIdentifier(parameter)) return false;
    const selects = (inner: ts.Node): boolean =>
      (t.isElementAccessExpression(inner) && t.isIdentifier(inner.argumentExpression) &&
        inner.argumentExpression.text === parameter.text && fromAgents(inner.expression)) ||
      (inner.forEachChild((child) => selects(child) || undefined) ?? false);
    return selects(called);
  }

  const exported = [...exportsOf(route)];
  const requests = exported.filter(([name]) => REQUEST_EXPORTS.has(name));
  const uses = ([, target]: [string, Target]): boolean => reaches(target, 'handler', new Set());
  return requests.length > 0 ? requests.every(uses) : exported.some(uses);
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
        const core = PROTOCOL_ADDRESSES[address]!;
        if (!usesCoreHandler(dir, file, core)) {
          add(9, file, `own /api/${segments.join('/').replace('[', '{').replace(']', '}')}`, `${core.handlers.join(' or ')} of ${core.module}`);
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

function checkWorkflows(repoRoot: string, add: Add): void {
  const workflow = read(repoRoot, WORKFLOW);
  if (workflow === undefined) {
    add(11, WORKFLOW, 'missing', 'the template\'s file unchanged');
    return;
  }
  // The template runs npm at the repository root; a non-Node root keeps its own CI workflow.
  if (read(repoRoot, 'package.json') === undefined) return;
  if (workflow !== standardFile(WORKFLOW)) {
    add(11, WORKFLOW, 'differs from the template', 'the template\'s file unchanged');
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
  checkWorkflows(repoRoot, add);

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
