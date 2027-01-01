/**
 * `--strict-contract`: a service deviating from what `@agent-fabric/core` offers
 * needs a reason with the operator's approval.
 *
 * This file reads the source (settings names, documentation, error answers),
 * handles the exceptions in `af-verify.json` and writes the report. The probes
 * of a running service are in `http.ts`.
 *
 * The contract itself (`coreEnv`, `httpContract`, `lintTools`, `errorCodes`) is
 * taken from the `@agent-fabric/core` the service has installed.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as ts from 'typescript';
import type { CheckFn, CheckResult } from './exec.js';
import { contractProbes, isRecord, type FederatedToolPrefix } from './http.js';

export const CONTRACT_RULES = [
  'env-read',
  'env-docs',
  'error-response',
  'compose-secrets',
  'rights',
  'lists',
  'audit-actions',
  'redis-names',
  'logging',
  'server-actions',
  'api-coverage',
  'http-addresses',
  'http-unknown-address',
  'http-wrong-method',
  'http-bad-body',
  'mcp-tools',
  'mcp-refusal',
] as const;
export type ContractRule = (typeof CONTRACT_RULES)[number];

const SOURCE_RULES: readonly ContractRule[] = [
  'env-read',
  'env-docs',
  'error-response',
  'compose-secrets',
  'rights',
  'audit-actions',
  'redis-names',
  'logging',
  'server-actions',
];

/** The parts of `@agent-fabric/core/contract` the check uses. */
export interface CoreContract {
  coreEnv: Readonly<Record<string, unknown>>;
  errorCodes: Readonly<Record<string, unknown>>;
  httpContract: Readonly<
    Record<
      string,
      {
        path: string;
        when?: 'localLogin' | 'localKeys' | 'oidc';
        methods: Readonly<Record<string, { right: string; statuses: readonly number[]; fields: readonly string[] }>>;
      }
    >
  >;
  lintTools(tools: readonly unknown[], service: string): Array<{ tool: string; rule: string; message: string }>;
  rightVerbs?: readonly string[];
  /** `serviceWildcards` is absent in a core whose matcher does not take `service`. */
  rightsContract?: { serviceWildcards?: readonly string[] };
  auditContract?: {
    verbs: readonly string[];
    mcpToolAction: string;
    excludedReadThings: readonly string[];
    excludedThings: readonly string[];
  };
  isAuditExcluded?: (action: string, resourceType?: string | null) => boolean;
}

/** One checked item: kept when `message` is absent. */
export interface ContractItem {
  rule: ContractRule;
  /** Narrower target of an exception, as in `http-addresses:audit`. */
  subject?: string;
  /** Source file, relative to the service directory. */
  file?: string;
  line?: number;
  message?: string;
}

export interface ContractOutcome {
  items: ContractItem[];
  /** What could not be checked, and why. */
  notes: string[];
}

export interface ContractReportRow {
  rule: string;
  /** `null` when the rule was not checked. */
  kept: number | null;
  broken: number | null;
  excepted: number | null;
}

export interface ContractReport {
  service: string;
  rows: ContractReportRow[];
}

export interface ContractCheckOptions {
  /** Running service to probe; without it only the source is checked. */
  baseUrl?: string;
  /** Cookie file of a signed-in user, for the probes with a session. */
  cookieFile?: string;
  /** Bearer token for `tools/list` and one refused call. */
  mcpToken?: string;
  /** Per-request timeout. Default 10s. */
  timeoutMs?: number;
  /** Append the report table to the output. */
  report?: boolean;
}

/** Names Next.js and its standalone server define. */
const NEXT_NAMES = new Set([
  'NEXT_RUNTIME',
  'NEXT_PHASE',
  'NEXT_TELEMETRY_DISABLED',
  'NEXT_DEPLOYMENT_ID',
  'NEXT_MANUAL_SIG_HANDLE',
  'PORT',
  'HOSTNAME',
  'KEEP_ALIVE_TIMEOUT',
]);

/** Names that belong to the operating system, so no setting of a service; `LC_*` too. Shared with `alignment.ts`. */
const SYSTEM_NAMES = new Set(['PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'PWD']);

export const isSystemEnvName = (name: string): boolean => SYSTEM_NAMES.has(name) || name.startsWith('LC_');

const SKIP_DIRS = new Set([
  'node_modules', '.next', '.git', 'dist', 'build', 'out', 'coverage', 'scripts', 'test', 'tests', '__tests__', '__mocks__', 'e2e',
  '.venv', 'venv', '__pycache__',
]);
export const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const SKIP_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$|^(?:vitest|jest|playwright)\.config\./i;
/** Test files and directories (including `*-test` / `*-tests`), matching `alignment.ts`. */
const TEST_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|e2e|[^/]+-tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:vitest|jest|playwright)\.config\./i;
export const ENV_EXAMPLE_RE = /^\.?env(?:\.[\w-]+)*\.(?:example|sample|template)$|^\.env\.(?:example|sample|template)$/i;
export const YAML_EXT_RE = /\.ya?ml$/i;
const MD_EXT_RE = /\.md$/i;
const OWN_IMAGE_ALLOWLIST = new Set(['node', 'app', 'web', 'server', 'worker']);

/** Detect Docker Compose YAML files by top-level `services:` or `secrets:` structure. */
export function isComposeYaml(text: string): boolean {
  let hasServices = false;
  let hasSecrets = false;
  let inServices = false;
  let inSecrets = false;
  let hasServiceChild = false;
  let hasSecretComposeProp = false;
  for (const raw of text.split(/\r?\n/)) {
    const content = raw.replace(/(^|\s)#.*$/, '$1').trimEnd();
    if (!content.trim()) continue;
    const indent = content.length - content.trimStart().length;
    const body = content.trim();
    if (indent === 0) {
      const key = body.split(':')[0]!;
      inServices = key === 'services';
      inSecrets = key === 'secrets';
      if (inServices) hasServices = true;
      if (inSecrets) hasSecrets = true;
    } else if (inServices) {
      if (/^[A-Za-z0-9_.-]+\s*:/.test(body)) hasServiceChild = true;
    } else if (inSecrets) {
      if (/^(?:external|file|name|driver)\s*:/.test(body)) hasSecretComposeProp = true;
    }
  }
  return (hasServices && hasServiceChild) || (hasSecrets && hasSecretComposeProp);
}

/** Allowlist check: true when a compose service runs this service's own image/build rather than third-party software. */
function isOwnComposeService(image: string, hasBuild: boolean, serviceShort: string | undefined): boolean {
  if (hasBuild || !image || /\$\{[^}]+\}/.test(image)) return true;
  const repo = (image.split('@')[0]!.split(':')[0]!.split('/').at(-1) ?? '').toLowerCase();
  if (!repo) return true;
  if (repo.startsWith('af-') || OWN_IMAGE_ALLOWLIST.has(repo)) return true;
  if (!serviceShort) return false;
  return (
    repo === serviceShort ||
    repo === `af-${serviceShort}` ||
    repo.startsWith(`${serviceShort}-`) ||
    repo.startsWith(`af-${serviceShort}-`)
  );
}

const ENV_HELPERS = new Set([
  'getEnvOrFile', 'getEnvBool', 'getEnvInt', 'getEnvBoolStrict', 'getEnvIntStrict',
  'requireEnvOrFile', 'requireValidSecretEnv', 'readCoreEnv',
]);

const require = createRequire(import.meta.url);
let typescript: typeof ts | undefined;
const getTs = (): typeof ts => (typescript ??= require('typescript') as typeof ts);

export async function loadCoreContract(dir: string): Promise<CoreContract> {
  const pkgPath = join(resolve(dir), 'package.json');
  const sources = existsSync(pkgPath) ? [pkgPath] : [import.meta.url];
  let path: string | undefined;
  for (const from of sources) {
    try {
      path = createRequire(from).resolve('@agent-fabric/core/contract');
      break;
    } catch {
      // Try the next place.
    }
  }
  if (!path) {
    throw new Error('cannot load @agent-fabric/core/contract from the service; install @agent-fabric/core 0.4.3 or newer');
  }
  const loaded = (await import(pathToFileURL(path).href)) as Partial<CoreContract>;
  if (!loaded.coreEnv || !loaded.errorCodes || !loaded.httpContract || !loaded.lintTools) {
    throw new Error('the installed @agent-fabric/core has no full contract; install 0.4.3 or newer');
  }
  return loaded as CoreContract;
}

export function collectFiles(root: string, matches: (name: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path);
      } else if (entry.isFile() && matches(entry.name)) {
        found.push(path);
      }
    }
  };
  walk(root);
  return found.sort();
}

interface Source {
  file: string;
  ast: ts.SourceFile;
}

function parseSources(dir: string): Source[] {
  const t = getTs();
  return collectFiles(dir, (name) => SOURCE_EXTENSIONS.has(extname(name)) && !SKIP_FILE_RE.test(name)).map((path) => {
    const kind = /\.[jt]sx$/.test(path) ? t.ScriptKind.TSX : /\.[cm]?js$/.test(path) ? t.ScriptKind.JS : t.ScriptKind.TS;
    return {
      file: relative(dir, path).replace(/\\/g, '/'),
      ast: t.createSourceFile(path, readFileSync(path, 'utf8'), t.ScriptTarget.Latest, true, kind),
    };
  });
}

function walkNodes(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walkNodes(child, visit));
}

const lineOf = (node: ts.Node): number => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

function unwrap(node: ts.Expression): ts.Expression {
  const t = getTs();
  let current = node;
  while (
    t.isParenthesizedExpression(current) ||
    t.isAsExpression(current) ||
    t.isNonNullExpression(current) ||
    t.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function literalText(node: ts.Node | undefined): string | undefined {
  const t = getTs();
  return node && (t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

function propertyName(name: ts.PropertyName | undefined): string | undefined {
  const t = getTs();
  if (!name) return undefined;
  if (t.isIdentifier(name) || t.isStringLiteral(name) || t.isNumericLiteral(name)) return name.text;
  return t.isComputedPropertyName(name) ? literalText(name.expression) : undefined;
}

/** `const NAME = …` of every file, so that tables and values can be followed. */
function constants(sources: readonly Source[]): (name: string, from: ts.Node) => ts.Expression | undefined {
  const t = getTs();
  const local = new Map<ts.SourceFile, Map<string, ts.Expression>>();
  const all = new Map<string, ts.Expression>();
  for (const { ast } of sources) {
    const own = new Map<string, ts.Expression>();
    local.set(ast, own);
    walkNodes(ast, (node) => {
      if (t.isVariableDeclaration(node) && t.isIdentifier(node.name) && node.initializer &&
        t.getCombinedNodeFlags(node) & t.NodeFlags.Const) {
        own.set(node.name.text, node.initializer);
        all.set(node.name.text, node.initializer);
      }
    });
  }
  return (name, from) => local.get(from.getSourceFile())?.get(name) ?? all.get(name);
}

type Lookup = ReturnType<typeof constants>;

interface ServiceEnvNames {
  names: Set<string>;
  unreadable: ContractItem[];
}

function serviceEnvNames(sources: readonly Source[], lookup: Lookup): ServiceEnvNames {
  const t = getTs();
  const names = new Set<string>();
  const unreadable: ContractItem[] = [];
  const addKeys = (expression: ts.Expression, seen: Set<ts.Node>): boolean => {
    const node = unwrap(expression);
    if (t.isIdentifier(node)) {
      const value = lookup(node.text, node);
      return value !== undefined && !seen.has(value) && addKeys(value, seen.add(value));
    }
    if (!t.isObjectLiteralExpression(node)) return false;
    let readable = true;
    for (const property of node.properties) {
      if (t.isSpreadAssignment(property)) readable = addKeys(property.expression, seen) && readable;
      else {
        const name = propertyName(property.name);
        if (name === undefined) readable = false;
        else names.add(name);
      }
    }
    return readable;
  };

  for (const { file, ast } of sources) {
    walkNodes(ast, (node) => {
      if (!t.isCallExpression(node) || !t.isIdentifier(node.expression) || node.expression.text !== 'defineServiceEnv') return;
      const table = node.arguments[1];
      if (!table || !addKeys(table, new Set())) {
        unreadable.push({
          rule: 'env-read', file, line: lineOf(node),
          message: 'the defineServiceEnv table cannot be read from the source; write it as an object literal',
        });
      }
      const options = node.arguments[2];
      if (options && t.isObjectLiteralExpression(options)) {
        for (const property of options.properties) {
          if (!t.isPropertyAssignment(property) || propertyName(property.name) !== 'alsoKnown') continue;
          let list = unwrap(property.initializer);
          if (t.isIdentifier(list)) list = unwrap(lookup(list.text, list) ?? list);
          if (t.isArrayLiteralExpression(list)) {
            for (const element of list.elements) {
              const name = literalText(element);
              if (name) names.add(name);
            }
          }
        }
      }
    });
  }
  return { names, unreadable };
}

// ── package-free processes ─────────────────────────────────────────────────

/** A second process of the service, in an image without node_modules, as `processes` of af-verify.json names it. */
export interface PackageFreeProcesses {
  /** Each proven process's env reader, with the names of its `envContract`. */
  readers: ReadonlyMap<string, ReadonlySet<string>>;
  /** Declarations that prove nothing; their processes get no reader. */
  errors: string[];
}

/** The modules a file loads at run time; `undefined` stands for a name the source does not show. */
function runtimeModules(ast: ts.SourceFile): Array<string | undefined> {
  const t = getTs();
  const found: Array<string | undefined> = [];
  walkNodes(ast, (node) => {
    if (t.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly) found.push(literalText(node.moduleSpecifier));
    } else if (t.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly) found.push(literalText(node.moduleSpecifier));
    } else if (t.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && t.isExternalModuleReference(node.moduleReference)) {
        found.push(literalText(node.moduleReference.expression));
      }
    } else if (t.isCallExpression(node) && (node.expression.kind === t.SyntaxKind.ImportKeyword ||
      (t.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      found.push(literalText(node.arguments[0]));
    }
  });
  return found;
}

/** The keys of `export const envContract = { … }`. */
function envContractNames(ast: ts.SourceFile): Set<string> | undefined {
  const t = getTs();
  for (const statement of ast.statements) {
    if (!t.isVariableStatement(statement) ||
      !statement.modifiers?.some((modifier) => modifier.kind === t.SyntaxKind.ExportKeyword)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!t.isIdentifier(name) || name.text !== 'envContract' || !initializer) continue;
      const table = unwrap(initializer);
      if (!t.isObjectLiteralExpression(table)) return undefined;
      const keys = table.properties.map((property) =>
        t.isSpreadAssignment(property) ? undefined : propertyName(property.name));
      return keys.every((key) => key !== undefined) ? new Set(keys as string[]) : undefined;
    }
  }
  return undefined;
}

/**
 * Proves each declared process: everything its entry loads is a Node built-in or
 * a file of the service, so it can run without packages and cannot use core. Its
 * env reader is one of those files and exports the process's `envContract`.
 */
export function loadProcesses(dir: string): PackageFreeProcesses {
  const readers = new Map<string, Set<string>>();
  const errors: string[] = [];
  let declared: unknown;
  try {
    declared = (JSON.parse(readFileSync(join(dir, 'af-verify.json'), 'utf8')) as { processes?: unknown } | null)?.processes;
  } catch {
    // No file, or one that the exception lists report.
    return { readers, errors };
  }
  if (declared === undefined) return { readers, errors };
  if (!Array.isArray(declared)) return { readers, errors: ['processes must be a list'] };

  const known = new Set(collectFiles(dir, (name) => SOURCE_EXTENSIONS.has(extname(name)) || extname(name) === '.json')
    .map((path) => relative(dir, path).replace(/\\/g, '/')));
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string): ts.SourceFile => {
    const t = getTs();
    const ast = parsed.get(file) ??
      t.createSourceFile(file, readFileSync(join(dir, file), 'utf8'), t.ScriptTarget.Latest, true);
    parsed.set(file, ast);
    return ast;
  };

  (declared as unknown[]).forEach((process, index) => {
    const fail = (message: string): void => void errors.push(`processes[${index}]: ${message}`);
    const { entry, env } = (process ?? {}) as { entry?: unknown; env?: unknown };
    if (typeof entry !== 'string' || typeof env !== 'string') return fail('needs entry and env, both files of the service');
    const start = entry.replace(/^\.\//, '');
    const reader = env.replace(/^\.\//, '');
    if (!known.has(start)) return fail(`no source file ${start}`);

    const loaded = new Set([start]);
    for (const file of loaded) {
      if (!SOURCE_EXTENSIONS.has(extname(file))) continue;
      for (const module of runtimeModules(parse(file))) {
        if (module === undefined) return fail(`${file} loads a module the source does not name`);
        // `node:module` makes a `require` that the source cannot be followed through.
        if (isBuiltin(module) && !/^(?:node:)?module$/.test(module)) continue;
        const target = module.startsWith('.') ? resolveLocalSource(file, module, known) : undefined;
        if (!target) return fail(`${file} loads "${module}"; only Node built-ins and files of the service are allowed`);
        loaded.add(target);
      }
    }

    if (!loaded.has(reader)) return fail(`the env reader ${reader} is not loaded by ${start}`);
    const names = envContractNames(parse(reader));
    if (!names) return fail(`${reader} must export envContract as an object literal of the names it reads`);
    readers.set(reader, new Set([...(readers.get(reader) ?? []), ...names]));
  });
  return { readers, errors };
}

/**
 * Names that settings had before, with the present name. Core does not read them;
 * the list only words the finding.
 */
const OLD_NAMES: ReadonlyMap<string, string> = new Map([
  ['AUTH_SESSION_TTL_SECONDS', 'AUTH_SESSION_MAX_AGE_SECONDS'],
  ['DATABASE_SSL_MODE', 'DB_SSL'],
  ['OIDC_ISSUER_URL', 'OIDC_ISSUER'],
  ['NEXTAUTH_URL', 'PUBLIC_URL'],
  ['APP_VERSION', 'BUILD_VERSION'],
  ['NEXT_PUBLIC_VERSION', 'BUILD_VERSION'],
  ['COMMIT_SHA', 'GIT_COMMIT'],
  ['GIT_SHA', 'GIT_COMMIT'],
  ['APP_REVISION', 'GIT_COMMIT'],
  ['REDIS_SENTINEL_HOSTS', 'REDIS_SENTINELS'],
  ['REDIS_SENTINEL_NODES', 'REDIS_SENTINELS'],
  ['DATABASE_HOST', 'DB_HOST'],
  ['DATABASE_PORT', 'DB_PORT'],
  ['DATABASE_NAME', 'DB_NAME'],
  ['DATABASE_USER', 'DB_USER'],
  ['DATABASE_PASSWORD', 'DB_PASSWORD'],
  ['DATABASE_POOL_MAX', 'DB_POOL_MAX'],
]);

interface Naming {
  /** Undefined when the name may be used; otherwise what is wrong with it. */
  refusal(name: string): string | undefined;
}

function naming(
  dir: string,
  contract: CoreContract,
  own: ReadonlySet<string>,
  services: readonly string[],
  table = "the service's defineServiceEnv",
): Naming {
  let packageName: string | undefined;
  try {
    packageName = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string }).name;
  } catch {
    packageName = undefined;
  }
  const prefixes = [packageName, ...services]
    .filter((name): name is string => Boolean(name))
    .map((name) => `AF_${name.replace(/^@[^/]+\//, '').replace(/^af-/, '').replace(/[^a-z0-9]+/gi, '_').toUpperCase()}_ROLE_`);

  const known = (name: string): boolean =>
    Object.hasOwn(contract.coreEnv, name) || own.has(name) || NEXT_NAMES.has(name) || name === 'NODE_ENV' ||
    prefixes.some((prefix) => name.startsWith(prefix));

  return {
    refusal(name) {
      const base = name.endsWith('_FILE') ? name.slice(0, -'_FILE'.length) : name;
      if (known(name) || known(base)) return undefined;
      const now = OLD_NAMES.get(base);
      if (now) return `${name} is an old name; use ${now}`;
      return `${name} is neither in coreEnv nor in ${table}`;
    },
  };
}

/** Every setting the source reads: `process.env`, its aliases, core's helpers and settings schemas. */
function envReads(sources: readonly Source[], lookup: Lookup, namesOf: (file: string) => Naming): ContractItem[] {
  const t = getTs();
  const items: ContractItem[] = [];

  for (const { file, ast } of sources) {
    if (TEST_PATH_RE.test(file)) continue;
    const names = namesOf(file);
    const aliases = new Set<string>();
    const isProcessEnv = (expression: ts.Expression): boolean => {
      const node = unwrap(expression);
      return t.isPropertyAccessExpression(node) && node.name.text === 'env' &&
        t.isIdentifier(node.expression) && node.expression.text === 'process';
    };
    walkNodes(ast, (node) => {
      if ((t.isVariableDeclaration(node) || t.isParameter(node)) && t.isIdentifier(node.name)) {
        const initializer = node.initializer && unwrap(node.initializer);
        const fromEnv = initializer !== undefined &&
          (isProcessEnv(initializer) ||
            (t.isBinaryExpression(initializer) && isProcessEnv(initializer.right)));
        if (fromEnv || node.type?.getText() === 'NodeJS.ProcessEnv') aliases.add(node.name.text);
      }
    });
    const isEnv = (expression: ts.Expression): boolean => {
      const node = unwrap(expression);
      return isProcessEnv(node) || (t.isIdentifier(node) && aliases.has(node.text));
    };

    const seen = new Set<string>();
    const read = (name: string, node: ts.Node): void => {
      const message = names.refusal(name);
      // One item per file and name, however often it is read there.
      if (isSystemEnvName(name) || seen.has(name)) return;
      seen.add(name);
      items.push({ rule: 'env-read', subject: name, file, line: lineOf(node), ...(message ? { message } : {}) });
    };
    const written = (node: ts.Node): boolean =>
      (t.isBinaryExpression(node.parent) && node.parent.left === node &&
        node.parent.operatorToken.kind === t.SyntaxKind.EqualsToken) || t.isDeleteExpression(node.parent);
    const destructured = (pattern: ts.ObjectBindingPattern): void => {
      for (const element of pattern.elements) {
        if (element.dotDotDotToken) continue;
        const name = element.propertyName
          ? propertyName(element.propertyName)
          : t.isIdentifier(element.name) ? element.name.text : undefined;
        if (name) read(name, element);
      }
    };

    walkNodes(ast, (node) => {
      if (t.isPropertyAccessExpression(node) && isEnv(node.expression)) {
        // Through an alias only names in capitals count: `env.get(…)` is no setting.
        if (!written(node) && (isProcessEnv(node.expression) || /^[A-Z][A-Z0-9_]*$/.test(node.name.text))) {
          read(node.name.text, node);
        }
      } else if (t.isElementAccessExpression(node) && isEnv(node.expression)) {
        if (written(node)) return;
        const argument = node.argumentExpression;
        const name = literalText(argument) ??
          (t.isIdentifier(argument) ? literalText(lookup(argument.text, argument)) : undefined);
        if (name !== undefined) read(name, node);
        else if (isProcessEnv(node.expression)) {
          items.push({
            rule: 'env-read', file, line: lineOf(node),
            message: `process.env[${argument.getText()}] reads a name the source does not show`,
          });
        }
      } else if (t.isVariableDeclaration(node) && t.isObjectBindingPattern(node.name) &&
        node.initializer && isEnv(node.initializer)) {
        destructured(node.name);
      } else if (t.isCallExpression(node)) {
        const callee = t.isIdentifier(node.expression) ? node.expression.text : undefined;
        if (callee && ENV_HELPERS.has(callee)) {
          const argument = node.arguments[0];
          const name = literalText(argument) ??
            (argument && t.isIdentifier(argument) ? literalText(lookup(argument.text, argument)) : undefined);
          if (name !== undefined) read(name, node);
        } else if (t.isPropertyAccessExpression(node.expression) &&
          /^(?:safeParse|parse)(?:Async)?$/.test(node.expression.name.text) &&
          node.arguments[0] && isProcessEnv(node.arguments[0])) {
          items.push({
            rule: 'env-read', file, line: lineOf(node),
            message: 'process.env is parsed by an own schema; declare the settings with defineServiceEnv',
          });
        } else if (callee === 'defineSettings' && node.arguments[0]) {
          walkNodes(node.arguments[0], (field) => {
            if (t.isPropertyAssignment(field) && propertyName(field.name) === 'env') {
              const name = literalText(field.initializer);
              if (name) read(name, field);
            }
          });
        }
      }
    });
  }
  return items;
}

interface Mention {
  name: string;
  line: number;
}

export function envExampleMentions(text: string): Mention[] {
  return text.split(/\r?\n/).flatMap((line, index) => {
    const name = /^\s*#?\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=/.exec(line)?.[1];
    return name ? [{ name, line: index + 1 }] : [];
  });
}

interface ComposeService {
  image: string;
  hasBuild: boolean;
  mentions: Mention[];
}

/** Environment names of a compose file, read by indentation. */
export function composeMentions(text: string, serviceShort: string | undefined): Mention[] {
  const services: ComposeService[] = [];
  const shared: Mention[] = [];
  let section = '';
  let serviceIndent: number | undefined;
  let environmentIndent: number | undefined;
  let service: ComposeService | undefined;

  const interpolations = (value: string, line: number): Mention[] =>
    [...value.matchAll(/(?<!\$)\$\{?([A-Z][A-Z0-9_]*)/g)].map((match) => ({ name: match[1]!, line }));

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const content = raw.replace(/(^|\s)#.*$/, '$1').trimEnd();
    if (!content.trim()) return;
    const indent = content.length - content.trimStart().length;
    const body = content.trim();
    if (indent === 0) {
      section = body.split(':')[0]!;
      serviceIndent = environmentIndent = undefined;
      return;
    }
    if (section.startsWith('x-')) {
      const key = /^(?:-\s+)?["']?([A-Z][A-Z0-9_]*)["']?\s*[:=]/.exec(body)?.[1];
      if (key) shared.push({ name: key, line }, ...interpolations(body, line));
      return;
    }
    if (section !== 'services') return;
    serviceIndent ??= indent;
    if (indent === serviceIndent) {
      service = { image: '', hasBuild: false, mentions: [] };
      services.push(service);
      environmentIndent = undefined;
      return;
    }
    if (!service) return;
    // A list may stand at the same depth as its `environment:` key.
    if (environmentIndent !== undefined && (indent > environmentIndent || (indent === environmentIndent && body.startsWith('-')))) {
      const name = /^(?:-\s+)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?:[:=]|["']?$)/.exec(body)?.[1];
      if (name && /^[A-Z]/.test(name)) service.mentions.push({ name, line });
      service.mentions.push(...interpolations(body, line));
      return;
    }
    environmentIndent = body === 'environment:' || body.startsWith('environment: ') ? indent : undefined;
    if (body === 'build:' || body.startsWith('build:')) service.hasBuild = true;
    if (body.startsWith('image:')) service.image = body.slice('image:'.length).trim().replace(/["']/g, '');
  });

  const theirs = services.filter((entry) => !isOwnComposeService(entry.image, entry.hasBuild, serviceShort));
  const theirNames = new Set(theirs.flatMap((entry) => entry.mentions.map((mention) => mention.name)));
  return [
    ...shared,
    ...services.filter((entry) => !theirs.includes(entry)).flatMap((entry) => entry.mentions),
  ].filter((mention) => !theirNames.has(mention.name));
}

/** Names a README shows as settings: in code, or followed by `=`. Old names count anywhere. */
function readmeMentions(text: string): Mention[] {
  const mentions: Mention[] = [];
  const word = /(?<![A-Za-z0-9_<>*-])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![A-Za-z0-9_<*])/g;
  let fenced = false;
  text.split(/\r?\n/).forEach((content, index) => {
    const line = index + 1;
    if (/^\s*(?:```|~~~)/.test(content)) {
      fenced = !fenced;
      return;
    }
    const code = fenced ? content : [...content.matchAll(/`([^`]+)`/g)].map((match) => match[1]).join(' ');
    for (const match of code.matchAll(word)) mentions.push({ name: match[0], line });
    for (const match of content.matchAll(/(?<![A-Za-z0-9_<>?&-])([A-Z][A-Z0-9_]{2,})=/g)) {
      mentions.push({ name: match[1]!, line });
    }
    for (const match of content.matchAll(word)) {
      if (OLD_NAMES.has(match[0])) mentions.push({ name: match[0], line });
    }
  });
  return mentions;
}

function envDocs(dir: string, names: Naming, serviceShort: string | undefined): ContractItem[] {
  const items: ContractItem[] = [];
  for (const path of collectFiles(dir, (name) => ENV_EXAMPLE_RE.test(name) || YAML_EXT_RE.test(name) || MD_EXT_RE.test(name))) {
    const file = relative(dir, path).replace(/\\/g, '/');
    const name = file.split('/').at(-1)!;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    const isReadme = MD_EXT_RE.test(name);
    const isYaml = YAML_EXT_RE.test(name);
    if (isYaml && !isComposeYaml(text)) continue;
    const mentions = isReadme
      ? readmeMentions(text)
      : isYaml ? composeMentions(text, serviceShort) : envExampleMentions(text);
    const seen = new Set<string>();
    for (const mention of mentions) {
      if (seen.has(mention.name)) continue;
      seen.add(mention.name);
      const message = names.refusal(mention.name);
      const base = mention.name.endsWith('_FILE') ? mention.name.slice(0, -'_FILE'.length) : mention.name;
      // Markdown guides name settings of other programs and tests; only report old names there.
      if (isReadme && message && !OLD_NAMES.has(base)) continue;
      items.push({ rule: 'env-docs', subject: mention.name, file, line: mention.line, ...(message ? { message } : {}) });
    }
  }
  return items;
}

/** The numbers an expression can be, as far as the source shows them. */
function numbers(expression: ts.Expression, lookup: Lookup, depth = 0): number[] {
  const t = getTs();
  const node = unwrap(expression);
  if (depth > 5) return [];
  if (t.isNumericLiteral(node)) return [Number(node.text)];
  if (t.isConditionalExpression(node)) {
    return [...numbers(node.whenTrue, lookup, depth + 1), ...numbers(node.whenFalse, lookup, depth + 1)];
  }
  if (t.isBinaryExpression(node)) {
    return [...numbers(node.left, lookup, depth + 1), ...numbers(node.right, lookup, depth + 1)];
  }
  if (t.isIdentifier(node)) {
    const value = lookup(node.text, node);
    return value ? numbers(value, lookup, depth + 1) : [];
  }
  return [];
}

function statusExpression(init: ts.Expression | undefined, lookup: Lookup): ts.Expression | undefined {
  const t = getTs();
  if (!init) return undefined;
  let node = unwrap(init);
  if (t.isIdentifier(node)) node = unwrap(lookup(node.text, node) ?? node);
  if (!t.isObjectLiteralExpression(node)) return undefined;
  for (const property of node.properties) {
    if (propertyName(property.name) !== 'status') continue;
    if (t.isPropertyAssignment(property)) return property.initializer;
    if (t.isShorthandPropertyAssignment(property)) return property.name;
  }
  return undefined;
}

/** A service's own helper whose status comes from a parameter. */
interface Helper {
  name: string;
  index: number;
  fallback: number[];
  item: ContractItem;
}

function errorResponses(sources: readonly Source[], lookup: Lookup): ContractItem[] {
  const t = getTs();
  const items: ContractItem[] = [];
  const helpers: Helper[] = [];
  const isResponseName = (node: ts.Expression): boolean =>
    t.isIdentifier(node) && (node.text === 'Response' || node.text === 'NextResponse');
  const refuse = (status: number): string =>
    `answers ${status} by itself; use core's helpers (apiError, PublicError, publicError)`;

  for (const { file, ast } of sources) {
    walkNodes(ast, (node) => {
      let init: ts.Expression | undefined;
      if (t.isNewExpression(node) && isResponseName(node.expression)) init = node.arguments?.[1];
      else if (t.isCallExpression(node) && t.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'json' && isResponseName(node.expression.expression)) init = node.arguments[1];
      else return;

      const item: ContractItem = { rule: 'error-response', file, line: lineOf(node) };
      const status = statusExpression(init, lookup);
      const high = status ? numbers(status, lookup).find((value) => value >= 400) : undefined;
      if (high !== undefined) {
        items.push({ ...item, message: refuse(high) });
        return;
      }
      const helper = status && helperOf(node, status);
      if (helper) helpers.push({ ...helper, item });
      else items.push(item);
    });
  }

  function helperOf(node: ts.Node, status: ts.Expression): Omit<Helper, 'item'> | undefined {
    const used = unwrap(status);
    if (!t.isIdentifier(used)) return undefined;
    for (let current = node.parent; current; current = current.parent) {
      if (!t.isFunctionLike(current)) continue;
      const index = current.parameters.findIndex((p) => t.isIdentifier(p.name) && p.name.text === used.text);
      if (index === -1) continue;
      const name = current.name?.getText() ??
        (t.isVariableDeclaration(current.parent) ? current.parent.name.getText() : undefined);
      const initializer = current.parameters[index]!.initializer;
      return name ? { name, index, fallback: initializer ? numbers(initializer, lookup) : [] } : undefined;
    }
    return undefined;
  }

  for (const helper of helpers) {
    let high = helper.fallback.find((value) => value >= 400);
    for (const { ast } of sources) {
      walkNodes(ast, (node) => {
        if (high !== undefined || !t.isCallExpression(node) || !t.isIdentifier(node.expression)) return;
        if (node.expression.text !== helper.name) return;
        const argument = node.arguments[helper.index];
        if (argument) high = numbers(argument, lookup).find((value) => value >= 400);
      });
    }
    items.push(high === undefined ? helper.item : { ...helper.item, message: refuse(high) });
  }
  return items;
}

export function shortServiceName(dir: string, services: readonly string[]): string | undefined {
  let raw = services[0];
  if (!raw) {
    try {
      raw = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string }).name;
    } catch {
      raw = undefined;
    }
  }
  if (!raw) return undefined;
  return raw.replace(/^@[^/]+\//, '').replace(/^af-/, '').toLowerCase();
}

function objectProperty(node: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  const t = getTs();
  for (const property of node.properties) {
    if (propertyName(property.name) !== key) continue;
    if (t.isPropertyAssignment(property)) return property.initializer;
    if (t.isShorthandPropertyAssignment(property)) return property.name;
  }
  return undefined;
}

function resolveExpr(expr: ts.Expression | undefined, lookup: Lookup, seen = new Set<ts.Node>()): ts.Expression | undefined {
  const t = getTs();
  if (!expr) return undefined;
  const node = unwrap(expr);
  if (t.isIdentifier(node)) {
    const value = lookup(node.text, node);
    if (value && !seen.has(value)) return resolveExpr(value, lookup, seen.add(value));
  }
  return node;
}

function resolveString(expr: ts.Expression | undefined, lookup: Lookup): string | undefined {
  const node = resolveExpr(expr, lookup);
  return literalText(node);
}

function composeSecrets(dir: string, names: Naming, serviceShort: string | undefined): ContractItem[] {
  const items: ContractItem[] = [];
  const svcPrefix = serviceShort ? serviceShort.replace(/[^a-z0-9]+/g, '_') : undefined;

  for (const path of collectFiles(dir, (name) => YAML_EXT_RE.test(name))) {
    const file = relative(dir, path).replace(/\\/g, '/');
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    if (!isComposeYaml(text)) continue;
    const topSecrets: Mention[] = [];
    const ownServiceSecrets: Mention[] = [];
    const thirdPartySecrets = new Set<string>();

    let section = '';
    let serviceIndent: number | undefined;
    let secretsIndent: number | undefined;
    let currentImage = '';
    let currentHasBuild = false;
    let inTopSecrets = false;

    text.split(/\r?\n/).forEach((raw, index) => {
      const line = index + 1;
      const content = raw.replace(/(^|\s)#.*$/, '$1').trimEnd();
      if (!content.trim()) return;
      const indent = content.length - content.trimStart().length;
      const body = content.trim();
      if (indent === 0) {
        section = body.split(':')[0]!;
        serviceIndent = secretsIndent = undefined;
        inTopSecrets = section === 'secrets';
        return;
      }
      if (inTopSecrets) {
        if (indent === 2 || /^\S+:/.test(body)) {
          const key = /^["']?([A-Za-z0-9_.-]+)["']?\s*:/.exec(body)?.[1];
          if (key && indent <= 4 && !['external', 'file', 'name', 'driver'].includes(key)) {
            topSecrets.push({ name: key, line });
          }
        }
        return;
      }
      if (section !== 'services') return;
      serviceIndent ??= indent;
      if (indent === serviceIndent) {
        currentImage = '';
        currentHasBuild = false;
        secretsIndent = undefined;
        return;
      }
      if (body === 'build:' || body.startsWith('build:')) {
        currentHasBuild = true;
        return;
      }
      if (body.startsWith('image:')) {
        currentImage = body.slice('image:'.length).trim().replace(/["']/g, '');
        return;
      }
      if (secretsIndent !== undefined && (indent > secretsIndent || (indent === secretsIndent && body.startsWith('-')))) {
        const name = /^(?:-\s+(?:source:\s*)?)["']?([A-Za-z0-9_.-]+)["']?$/.exec(body)?.[1];
        if (name) {
          if (!isOwnComposeService(currentImage, currentHasBuild, serviceShort)) thirdPartySecrets.add(name);
          else ownServiceSecrets.push({ name, line });
        }
        return;
      }
      secretsIndent = body === 'secrets:' ? indent : undefined;
    });

    const seen = new Set<string>();
    const all = [...ownServiceSecrets, ...topSecrets.filter((m) => !thirdPartySecrets.has(m.name))];
    for (const mention of all) {
      if (seen.has(mention.name)) continue;
      seen.add(mention.name);
      const pattern = svcPrefix
        ? new RegExp(`^af_${svcPrefix}_([a-z0-9_]+)_v(\\d+)$`)
        : /^af_([a-z0-9_]+)_([a-z0-9_]+)_v(\d+)$/;
      const match = pattern.exec(mention.name);
      let message: string | undefined;
      if (!match) {
        message = `${mention.name} must match af_${svcPrefix ?? '<service>'}_<setting>_v<n> (lower case)`;
      } else {
        const settingLower = svcPrefix ? match[1]! : match[2]!;
        const refusal = names.refusal(settingLower.toUpperCase());
        if (refusal) message = `${mention.name}: ${refusal}`;
      }
      items.push({ rule: 'compose-secrets', subject: mention.name, file, line: mention.line, ...(message ? { message } : {}) });
    }
  }
  return items;
}

function rightsChecks(
  sources: readonly Source[],
  lookup: Lookup,
  contract: CoreContract,
  serviceShort: string | undefined,
  notes: string[],
): ContractItem[] {
  const t = getTs();
  const items: ContractItem[] = [];
  const allowedVerbs = new Set([...(contract.rightVerbs ?? ['read', 'write', 'delete', 'run', 'approve']), 'admin']);
  const seenLocations = new Set<string>();

  const checkScopeValue = (expr: ts.Expression, file: string): void => {
    const resolved = resolveExpr(expr, lookup);
    if (!resolved) return;
    if (t.isObjectLiteralExpression(resolved)) {
      for (const key of ['name', 'id']) {
        const value = objectProperty(resolved, key);
        if (value) checkScopeValue(value, file);
      }
      return;
    }
    const line = lineOf(expr);
    const locKey = `${file}:${line}:${expr.getText()}`;
    if (seenLocations.has(locKey)) return;
    seenLocations.add(locKey);

    const text = literalText(resolved);
    if (text === undefined) {
      notes.push(`${file}:${line}: right name is built at runtime`);
      return;
    }
    let message: string | undefined;
    if (text !== text.toLowerCase()) {
      message = `"${text}" must be lower case`;
    } else {
      const parts = text.split(':');
      const svc = parts[0] ?? '';
      if (serviceShort && svc !== serviceShort) {
        message = `"${text}" must start with "${serviceShort}:"`;
      } else if (parts.length === 2) {
        if (parts[1] !== 'admin') {
          message = `"${text}" has two parts; only ${serviceShort ?? '<service>'}:admin may have two parts`;
        }
      } else if (parts.length === 3) {
        if (!/^[a-z][a-z0-9_-]*$/.test(parts[1] ?? '')) {
          message = `"${text}" has invalid resource "${parts[1]}"`;
        } else if (!allowedVerbs.has(parts[2] ?? '')) {
          message = `"${text}" uses unknown verb "${parts[2]}"; allowed: ${[...allowedVerbs].join(', ')}`;
        }
      } else {
        message = `"${text}" must be <service>:<thing>:<verb> or <service>:admin`;
      }
    }
    items.push({ rule: 'rights', subject: text, file, line, ...(message ? { message } : {}) });
  };

  const inspectScopeArray = (expr: ts.Expression | undefined, file: string, seen = new Set<ts.Node>()): void => {
    const arr = resolveExpr(expr, lookup);
    if (!arr || !t.isArrayLiteralExpression(arr) || seen.has(arr)) return;
    seen.add(arr);
    for (const element of arr.elements) {
      if (t.isSpreadElement(element)) inspectScopeArray(element.expression, file, seen);
      else checkScopeValue(element, file);
    }
  };

  const inspectEntriesScopes = (expr: ts.Expression | undefined, file: string, seen = new Set<ts.Node>()): void => {
    const arr = resolveExpr(expr, lookup);
    if (!arr || !t.isArrayLiteralExpression(arr) || seen.has(arr)) return;
    seen.add(arr);
    for (const element of arr.elements) {
      if (t.isSpreadElement(element)) {
        inspectEntriesScopes(element.expression, file, seen);
        continue;
      }
      const entry = resolveExpr(element, lookup);
      if (entry && t.isObjectLiteralExpression(entry)) {
        inspectScopeArray(objectProperty(entry, 'scopes'), file);
      }
    }
  };

  for (const { file, ast } of sources) {
    if (TEST_PATH_RE.test(file)) continue;
    walkNodes(ast, (node) => {
      if (!t.isCallExpression(node) || !t.isIdentifier(node.expression)) return;
      const callee = node.expression.text;
      const arg0 = resolveExpr(node.arguments[0], lookup);
      if (!arg0 || !t.isObjectLiteralExpression(arg0)) return;
      if (callee === 'createCapabilitiesHandler' || callee === 'buildCapabilitiesPayload') {
        inspectScopeArray(objectProperty(arg0, 'scopes'), file);
        inspectEntriesScopes(objectProperty(arg0, 'mcpTools'), file);
        inspectEntriesScopes(objectProperty(arg0, 'events'), file);
      } else if (callee === 'createMcpHandler') {
        inspectEntriesScopes(objectProperty(arg0, 'tools'), file);
        inspectEntriesScopes(objectProperty(arg0, 'events'), file);
      } else if (callee === 'defineMcpEvent') {
        inspectScopeArray(objectProperty(arg0, 'scopes'), file);
      }
    });
  }
  return items;
}

const CORE_MCP_MODULE = '@agent-fabric/core/mcp';
const MCP_HANDLERS = new Set(['createMcpHandler', 'createLazyMcpGatewayHandler']);

/** Every use of core's default scope matcher, and of one made without `service` (rule 6). */
function scopeMatcherChecks(
  sources: readonly Source[],
  lookup: Lookup,
  contract: CoreContract,
  serviceShort: string | undefined,
): ContractItem[] {
  if (!contract.rightsContract?.serviceWildcards) return [];
  const t = getTs();
  const items: ContractItem[] = [];
  const wanted = `createScopeMatcher({ service: '${serviceShort ?? '<service>'}' })`;

  for (const { file, ast } of sources) {
    if (TEST_PATH_RE.test(file)) continue;
    const add = (node: ts.Node, problem?: string): void => {
      items.push({
        rule: 'rights',
        subject: 'scope-matcher',
        file,
        line: lineOf(node),
        ...(problem ? { message: `${problem}; use ${wanted}` } : {}),
      });
    };
    // Local name -> name exported by core. Same-named functions of other libraries are not core's.
    const imported = new Map<string, string>();
    for (const statement of ast.statements) {
      if (!t.isImportDeclaration(statement) || literalText(statement.moduleSpecifier) !== CORE_MCP_MODULE) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !t.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) {
        if (statement.importClause?.isTypeOnly || element.isTypeOnly) continue;
        const name = (element.propertyName ?? element.name).text;
        imported.set(element.name.text, name);
        if (name === 'defaultScopeMatcher') add(element, 'defaultScopeMatcher does not name the service');
      }
    }

    /** `undefined` when the options cannot be read from the source. */
    const namesService = (options: ts.ObjectLiteralExpression): boolean | undefined => {
      if (objectProperty(options, 'service')) return true;
      return options.properties.some(t.isSpreadAssignment) ? undefined : false;
    };

    walkNodes(ast, (node) => {
      if (!t.isCallExpression(node) || !t.isIdentifier(node.expression)) return;
      const callee = imported.get(node.expression.text);
      if (!callee) return;
      const arg = node.arguments[0];
      const options = resolveExpr(arg, lookup);
      if (callee === 'createScopeMatcher') {
        if (!arg) return add(node, 'createScopeMatcher() does not name the service');
        if (!options || !t.isObjectLiteralExpression(options)) return;
        const named = namesService(options);
        if (named !== undefined) add(node, named ? undefined : 'createScopeMatcher() does not name the service');
        return;
      }
      if (!MCP_HANDLERS.has(callee) || !options || !t.isObjectLiteralExpression(options)) return;
      const matcher = objectProperty(options, 'scopeMatcher');
      if (!matcher) {
        if (!options.properties.some(t.isSpreadAssignment)) add(node, `${callee} takes the default scope matcher`);
        return;
      }
      const value = resolveExpr(matcher, lookup);
      if (!value || !t.isObjectLiteralExpression(value)) return;
      const named = namesService(value);
      if (named !== undefined) add(matcher, named ? undefined : 'scopeMatcher does not name the service');
    });
  }
  return items;
}

const AUDIT_EXCLUDED_READ_THINGS = new Set(['health', 'readiness', 'ready', 'page', 'pages']);
const AUDIT_EXCLUDED_THINGS = new Set(['heartbeat', 'heartbeats']);
const AUDIT_READ_VERBS = new Set(['read', 'get', 'view', 'list']);

function fallbackIsAuditExcluded(action: string, resourceType?: string | null): boolean {
  const parts = action.trim().toLowerCase().split('.');
  const normType = resourceType?.trim().toLowerCase() ?? '';
  if (parts.some((p) => AUDIT_EXCLUDED_THINGS.has(p)) || AUDIT_EXCLUDED_THINGS.has(normType)) return true;
  if (AUDIT_READ_VERBS.has(parts.at(-1) ?? '')) {
    return AUDIT_EXCLUDED_READ_THINGS.has(parts[0] ?? '') || AUDIT_EXCLUDED_READ_THINGS.has(normType);
  }
  return false;
}

function auditActionChecks(
  sources: readonly Source[],
  lookup: Lookup,
  contract: CoreContract,
  notes: string[],
): ContractItem[] {
  const t = getTs();
  const items: ContractItem[] = [];
  const isExcluded = contract.isAuditExcluded ?? fallbackIsAuditExcluded;
  const mcpToolAction = contract.auditContract?.mcpToolAction ?? 'mcp.tool.call';

  for (const { file, ast } of sources) {
    if (TEST_PATH_RE.test(file)) continue;
    const writers = new Set<string>();
    walkNodes(ast, (node) => {
      if (t.isVariableDeclaration(node) && t.isIdentifier(node.name) && node.initializer) {
        const init = unwrap(node.initializer);
        if (
          t.isCallExpression(init) &&
          t.isIdentifier(init.expression) &&
          (init.expression.text === 'createAuditWriter' || init.expression.text === 'createMutationAuditor')
        ) {
          writers.add(node.name.text);
        }
      }
    });

    walkNodes(ast, (node) => {
      if (!t.isCallExpression(node) || !t.isIdentifier(node.expression)) return;
      const callee = node.expression.text;
      let inputExpr: ts.Expression | undefined;
      if (callee === 'writeAuditLog' || callee === 'buildAuditLogRow' || writers.has(callee)) {
        inputExpr = node.arguments[0];
      } else if (callee === 'writeMutationAudit' || callee === 'writeAudit') {
        inputExpr = node.arguments[1];
      } else {
        return;
      }

      const inputObj = resolveExpr(inputExpr, lookup);
      if (!inputObj || !t.isObjectLiteralExpression(inputObj)) return;
      const actionExpr = objectProperty(inputObj, 'action');
      if (!actionExpr) return;
      const line = lineOf(actionExpr);
      const action = resolveString(actionExpr, lookup);
      if (action === undefined) {
        notes.push(`${file}:${line}: audit action is built at runtime`);
        return;
      }
      const resourceType = resolveString(objectProperty(inputObj, 'resourceType'), lookup);
      let message: string | undefined;
      if (action !== action.toLowerCase()) {
        message = `"${action}" must be lower case`;
      } else if (isExcluded(action, resourceType)) {
        message = `"${action}" must not be audited (reads of health, readiness and pages, and heartbeats, are not audited)`;
      } else if (action.startsWith('mcp.tool.') && action !== mcpToolAction) {
        message = `"${action}" must be "${mcpToolAction}" with the tool name in resource_id`;
      } else if (action !== mcpToolAction && !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(action)) {
        message = `"${action}" must be <thing>.<verb> in lower case`;
      }
      items.push({ rule: 'audit-actions', subject: action, file, line, ...(message ? { message } : {}) });
    });
  }
  return items;
}

function redisNameChecks(
  sources: readonly Source[],
  lookup: Lookup,
  serviceShort: string | undefined,
  notes: string[],
): ContractItem[] {
  const t = getTs();
  const items: ContractItem[] = [];
  const redisFactories = new Set(['createCache', 'createLock', 'createRateLimiter']);

  for (const { file, ast } of sources) {
    if (TEST_PATH_RE.test(file)) continue;
    walkNodes(ast, (node) => {
      if (!t.isCallExpression(node) || !t.isIdentifier(node.expression)) return;
      if (!redisFactories.has(node.expression.text)) return;
      const line = lineOf(node);
      const opts = resolveExpr(node.arguments[0], lookup);
      if (!opts || !t.isObjectLiteralExpression(opts)) return;
      const prefixExpr = objectProperty(opts, 'keyPrefix');
      if (!prefixExpr) {
        items.push({
          rule: 'redis-names',
          file,
          line,
          message: `keyPrefix is missing; pass af:${serviceShort ?? '<service>'}:<purpose>:...`,
        });
        return;
      }
      const prefix = resolveString(prefixExpr, lookup);
      if (prefix === undefined) {
        notes.push(`${file}:${lineOf(prefixExpr)}: Redis keyPrefix is built at runtime`);
        return;
      }
      const match = /^af:([a-z0-9-]+):([a-z0-9_-]+(?::[a-z0-9_-]+)*):$/.exec(prefix);
      let message: string | undefined;
      if (!match) {
        message = `"${prefix}" must match af:${serviceShort ?? '<service>'}:<purpose>:...`;
      } else if (serviceShort && match[1] !== serviceShort) {
        message = `"${prefix}" must use service "${serviceShort}" (af:${serviceShort}:...)`;
      }
      items.push({ rule: 'redis-names', subject: prefix, file, line: lineOf(prefixExpr), ...(message ? { message } : {}) });
    });
  }
  return items;
}

function hasTopDirective(ast: ts.SourceFile, directive: string): boolean {
  const t = getTs();
  for (const stmt of ast.statements) {
    if (!t.isExpressionStatement(stmt) || !t.isStringLiteral(stmt.expression)) return false;
    if (stmt.expression.text === directive) return true;
  }
  return false;
}

function resolveLocalSource(from: string, mod: string, known: ReadonlySet<string>): string | undefined {
  let bases: string[];
  if (mod.startsWith('.')) bases = [join(dirname(from), mod)];
  else if (mod.startsWith('@/')) bases = [join('src', mod.slice(2)), mod.slice(2)];
  else return undefined;
  for (const raw of bases) {
    const base = raw.replace(/\\/g, '/');
    const bare = base.replace(/\.[cm]?js$/, '');
    const found = [
      base,
      ...['.ts', '.tsx', '.js', '.jsx', '.mjs'].flatMap((ext) => [`${bare}${ext}`, `${base}/index${ext}`]),
    ].find((path) => known.has(path));
    if (found) return found;
  }
  return undefined;
}

function browserFiles(sources: readonly Source[]): Set<string> {
  const t = getTs();
  const known = new Set(sources.map((s) => s.file));
  const imported = new Map<string, string[]>();
  const importers = new Map<string, string[]>();
  for (const { file, ast } of sources) {
    if (TEST_PATH_RE.test(file)) continue;
    const modules: string[] = [];
    for (const stmt of ast.statements) {
      if (t.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) {
        const mod = literalText(stmt.moduleSpecifier);
        if (mod) modules.push(mod);
      } else if (
        t.isExportDeclaration(stmt) &&
        !stmt.isTypeOnly &&
        stmt.moduleSpecifier &&
        (!stmt.exportClause || t.isNamespaceExport(stmt.exportClause))
      ) {
        const mod = literalText(stmt.moduleSpecifier);
        if (mod) modules.push(mod);
      }
    }
    for (const mod of modules) {
      const to = resolveLocalSource(file, mod, known);
      if (!to) continue;
      imported.set(file, [...(imported.get(file) ?? []), to]);
      importers.set(to, [...(importers.get(to) ?? []), file]);
    }
  }
  const server = new Set(sources.filter(({ ast }) => hasTopDirective(ast, 'use server')).map((s) => s.file));
  const marked = new Set(
    sources
      .filter(({ file, ast }) => !server.has(file) && (hasTopDirective(ast, 'use client') || file.startsWith('public/')))
      .map((s) => s.file),
  );
  const browser = new Set(marked);
  for (const file of browser) {
    for (const next of imported.get(file) ?? []) {
      if (!server.has(next)) browser.add(next);
    }
  }
  let dropped = true;
  while (dropped) {
    dropped = false;
    for (const file of browser) {
      if (!marked.has(file) && (importers.get(file) ?? []).some((from) => !browser.has(from))) {
        browser.delete(file);
        dropped = true;
      }
    }
  }
  return browser;
}

function loggingChecks(sources: readonly Source[], lookup: Lookup): ContractItem[] {
  const t = getTs();
  const items: ContractItem[] = [];
  const browser = browserFiles(sources);

  for (const { file, ast } of sources) {
    if (TEST_PATH_RE.test(file)) continue;
    const isClient = browser.has(file);

    walkNodes(ast, (node) => {
      if (
        !isClient &&
        t.isCallExpression(node) &&
        t.isPropertyAccessExpression(node.expression) &&
        t.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'console'
      ) {
        items.push({
          rule: 'logging',
          subject: `console.${node.expression.name.text}`,
          file,
          line: lineOf(node),
          message: `console.${node.expression.name.text} in server code; use core's createLogger`,
        });
      } else if (t.isCallExpression(node) && t.isIdentifier(node.expression) && node.expression.text === 'createLogger') {
        const line = lineOf(node);
        const opts = resolveExpr(node.arguments[1], lookup);
        const fields = opts && t.isObjectLiteralExpression(opts) ? resolveExpr(objectProperty(opts, 'fields'), lookup) : undefined;
        const hasVersion = fields && t.isObjectLiteralExpression(fields) && objectProperty(fields, 'version') !== undefined;
        items.push({
          rule: 'logging',
          subject: 'createLogger',
          file,
          line,
          ...(hasVersion ? {} : { message: 'createLogger must include version in options.fields' }),
        });
      }
    });
  }
  return items;
}

function serverActionChecks(sources: readonly Source[]): ContractItem[] {
  const t = getTs();
  const items: ContractItem[] = [];
  for (const { file, ast } of sources) {
    if (TEST_PATH_RE.test(file)) continue;
    let reported = false;
    const checkBlock = (statements: ts.NodeArray<ts.Statement> | undefined): void => {
      if (!statements) return;
      for (const stmt of statements) {
        if (!t.isExpressionStatement(stmt) || !t.isStringLiteral(stmt.expression)) break;
        if (stmt.expression.text === 'use server') {
          items.push({
            rule: 'server-actions',
            subject: file,
            file,
            line: lineOf(stmt),
            message: '"use server" is not an API; expose an /api/ route instead',
          });
          reported = true;
          break;
        }
      }
    };
    checkBlock(ast.statements);
    if (!reported) {
      walkNodes(ast, (node) => {
        if (reported) return;
        if (t.isBlock(node)) checkBlock(node.statements);
      });
    }
  }
  if (items.length === 0) items.push({ rule: 'server-actions', subject: 'source' });
  return items;
}

/** Names the source declares with `defineServiceEnv('af-…', …)`. */
function declaredServices(sources: readonly Source[]): string[] {
  const t = getTs();
  const services: string[] = [];
  for (const { ast } of sources) {
    walkNodes(ast, (node) => {
      if (t.isCallExpression(node) && t.isIdentifier(node.expression) && node.expression.text === 'defineServiceEnv') {
        const service = literalText(node.arguments[0]);
        if (service) services.push(service);
      }
    });
  }
  return services;
}

/** Source-level contract checks (rules 1-3, 5-8, 10, 13). */
export function contractSourceOutcome(dir: string, contract: CoreContract): ContractOutcome {
  const sources = parseSources(dir);
  const lookup = constants(sources);
  const own = serviceEnvNames(sources, lookup);
  const services = declaredServices(sources);
  const names = naming(dir, contract, own.names, services);
  const processes = loadProcesses(dir);
  // A process's env reader is judged by its own contract; its names may be documented anywhere.
  const readerNames = new Map([...processes.readers].map(([file, declared]) =>
    [file, naming(dir, contract, declared, [], 'the envContract of the process')]));
  const documented = naming(
    dir, contract, new Set([...own.names, ...[...processes.readers.values()].flatMap((declared) => [...declared])]), services);
  const serviceShort = shortServiceName(dir, services);
  const notes: string[] = [];
  const items: ContractItem[] = [
    ...own.unreadable,
    ...processes.errors.map((message): ContractItem => ({ rule: 'env-read', file: 'af-verify.json', line: 1, message })),
    ...envReads(sources, lookup, (file) => readerNames.get(file) ?? names),
    ...envDocs(dir, documented, serviceShort),
    ...errorResponses(sources, lookup),
    ...composeSecrets(dir, documented, serviceShort),
    ...rightsChecks(sources, lookup, contract, serviceShort, notes),
    ...scopeMatcherChecks(sources, lookup, contract, serviceShort),
    ...auditActionChecks(sources, lookup, contract, notes),
    ...redisNameChecks(sources, lookup, serviceShort, notes),
    ...loggingChecks(sources, lookup),
    ...serverActionChecks(sources),
  ];
  return { items, notes };
}

export function contractSourceItems(dir: string, contract: CoreContract): ContractItem[] {
  return contractSourceOutcome(dir, contract).items;
}

export interface ContractException {
  file?: string;
  rule?: string;
  reason: string;
  approvedBy: string;
}

export function loadContractExceptions(dir: string): { exceptions: ContractException[]; error?: string } {
  const path = join(dir, 'af-verify.json');
  if (!existsSync(path)) return { exceptions: [] };
  const fail = (message: string) => ({ exceptions: [], error: `invalid af-verify.json: ${message}` });
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const list = (parsed as { contract?: { exceptions?: unknown } } | null)?.contract?.exceptions;
  if (list === undefined) return { exceptions: [] };
  if (!Array.isArray(list)) return fail('contract.exceptions must be a list');

  const exceptions: ContractException[] = [];
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  for (const entry of list as unknown[]) {
    if (!entry || typeof entry !== 'object') return fail('contract.exceptions entries must be objects');
    const record = entry as Record<string, unknown>;
    const file = text(record.file)?.replace(/\\/g, '/').replace(/^\.\//, '');
    const rule = text(record.rule);
    const label = rule ?? file;
    if (!label) return fail('a contract.exceptions entry needs a file or a rule');
    if (rule && !(CONTRACT_RULES as readonly string[]).includes(rule.split(':')[0]!)) {
      return fail(`unknown contract rule "${rule}" (rules: ${CONTRACT_RULES.join(', ')})`);
    }
    const reason = text(record.reason);
    if (!reason) return fail(`contract.exceptions entry for "${label}" requires a non-empty reason`);
    const approvedBy = text(record.approvedBy);
    if (!approvedBy) return fail(`contract.exceptions entry for "${label}" requires approvedBy (who and when)`);
    exceptions.push({ ...(file ? { file } : {}), ...(rule ? { rule } : {}), reason, approvedBy });
  }
  return { exceptions };
}

/**
 * The `contract.federatedTools` list of `af-verify.json`: prefixes of tools this
 * service relays from another service, each with a reason. Their tools are not
 * linted as own tools. The service's own prefix is refused.
 */
export function loadFederatedTools(
  dir: string,
  serviceShort: string | undefined,
): { federated: FederatedToolPrefix[]; error?: string } {
  const path = join(dir, 'af-verify.json');
  if (!existsSync(path)) return { federated: [] };
  const fail = (message: string) => ({ federated: [], error: `invalid af-verify.json: ${message}` });
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const list = (parsed as { contract?: { federatedTools?: unknown } } | null)?.contract?.federatedTools;
  if (list === undefined) return { federated: [] };
  if (!Array.isArray(list)) return fail('contract.federatedTools must be a list');

  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const ownPrefix = serviceShort ? `${serviceShort}_` : undefined;
  const federated: FederatedToolPrefix[] = [];
  for (const [index, entry] of (list as unknown[]).entries()) {
    const where = `contract.federatedTools[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return fail(`${where} must be an object with prefix and reason`);
    }
    const record = entry as Record<string, unknown>;
    const prefix = text(record.prefix);
    if (!prefix) return fail(`${where} requires a non-empty prefix`);
    const reason = text(record.reason);
    if (!reason) return fail(`${where} requires a non-empty reason`);
    if (!/^[a-z][a-z0-9_]*_$/.test(prefix)) {
      return fail(`${where}: prefix "${prefix}" must be a lower-case tool prefix ending in "_" (e.g. "wiki_")`);
    }
    if (ownPrefix && prefix === ownPrefix) {
      return fail(`${where}: prefix "${prefix}" is the service's own prefix`);
    }
    federated.push({ prefix, reason });
  }
  return { federated };
}

/** An entry with both `file` and `rule` holds only where both fit. */
function covers(exception: ContractException, item: ContractItem): boolean {
  if (exception.file !== undefined && exception.file !== item.file) return false;
  return exception.rule === undefined || exception.rule === item.rule || exception.rule === `${item.rule}:${item.subject}`;
}
const location = (item: ContractItem): string =>
  item.file ? `${item.file}${item.line ? `:${item.line}` : ''}` : item.subject ?? '';

export function formatContractReport(report: ContractReport): string {
  const cell = (value: number | null): string => (value === null ? '-' : String(value));
  return [
    `contract report: ${report.service}`,
    '| rule | kept | broken | excepted |',
    '| --- | ---: | ---: | ---: |',
    ...report.rows.map((row) => `| ${row.rule} | ${cell(row.kept)} | ${cell(row.broken)} | ${cell(row.excepted)} |`),
  ].join('\n');
}

/** Reads the tables that `--report` printed, from the saved output of one or more runs. */
export function parseContractReports(text: string): ContractReport[] {
  const reports: ContractReport[] = [];
  let report: ContractReport | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const service = /^contract report: (.+)$/.exec(line)?.[1];
    if (service) {
      report = { service, rows: [] };
      reports.push(report);
      continue;
    }
    const row = /^\| ([a-z-]+) \| (\d+|-) \| (\d+|-) \| (\d+|-) \|$/.exec(line);
    if (report && row) {
      const value = (cell: string): number | null => (cell === '-' ? null : Number(cell));
      report.rows.push({ rule: row[1]!, kept: value(row[2]!), broken: value(row[3]!), excepted: value(row[4]!) });
    }
  }
  return reports;
}

/** One column per service; each cell is `kept/broken/excepted`. */
export function formatContractComparison(reports: readonly ContractReport[]): string {
  const rules = [...new Set(reports.flatMap((report) => report.rows.map((row) => row.rule)))];
  const cell = (report: ContractReport, rule: string): string => {
    const row = report.rows.find((entry) => entry.rule === rule);
    return !row || row.kept === null ? '-' : `${row.kept}/${row.broken}/${row.excepted}`;
  };
  return [
    'kept/broken/excepted',
    `| rule | ${reports.map((report) => report.service).join(' | ')} |`,
    `| --- |${' ---: |'.repeat(reports.length)}`,
    ...rules.map((rule) => `| ${rule} | ${reports.map((report) => cell(report, rule)).join(' | ')} |`),
  ].join('\n');
}

export function compareContractReportFiles(files: readonly string[]): string {
  const reports = files.flatMap((file) => {
    const found = parseContractReports(readFileSync(file, 'utf8'));
    if (found.length === 0) throw new Error(`${file} holds no contract report; save the output of --report`);
    return found;
  });
  return formatContractComparison(reports);
}

/** Applies the exceptions to what was checked and counts per rule. */
export function judgeContract(
  outcome: ContractOutcome,
  exceptions: readonly ContractException[],
  checked: ReadonlySet<ContractRule>,
  service: string,
): { ok: boolean; lines: string[]; report: ContractReport } {
  const used = new Set<ContractException>();
  const broken: ContractItem[] = [];
  const excepted: ContractItem[] = [];
  for (const item of outcome.items) {
    if (!item.message) continue;
    const matching = exceptions.filter((exception) => covers(exception, item));
    for (const exception of matching) used.add(exception);
    (matching.length > 0 ? excepted : broken).push(item);
  }
  // An exception for a rule that did not run cannot be judged.
  const unused = exceptions.filter((exception) =>
    !used.has(exception) &&
    (exception.rule ? checked.has(exception.rule.split(':')[0] as ContractRule) : SOURCE_RULES.some((rule) => checked.has(rule))));

  const lines = [
    ...broken.map((item) => `FAIL ${item.rule} ${location(item)}: ${item.message}`),
    ...unused.map((exception) =>
      `FAIL af-verify.json: unused contract.exceptions entry for "${[exception.rule, exception.file].filter(Boolean).join(' ')}" — remove it`),
    ...excepted.map((item) => `excepted ${item.rule} ${location(item)}: ${item.message}`),
    ...outcome.notes.map((note) => `not checked: ${note}`),
  ];
  const rows = CONTRACT_RULES.map((rule): ContractReportRow => {
    const items = outcome.items.filter((item) => item.rule === rule);
    if (!checked.has(rule) && items.length === 0) return { rule, kept: null, broken: null, excepted: null };
    return {
      rule,
      kept: items.filter((item) => !item.message).length,
      broken: broken.filter((item) => item.rule === rule).length,
      excepted: excepted.filter((item) => item.rule === rule).length,
    };
  });
  return { ok: broken.length === 0 && unused.length === 0, lines, report: { service, rows } };
}

async function listChecks(options: ContractCheckOptions): Promise<ContractItem[]> {
  const subject = 'openapi';
  try {
    const response = await fetch(`${options.baseUrl!.replace(/\/+$/, '')}/api/openapi.json`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    const document: unknown = await response.json();
    if (!response.ok || !isRecord(document) || !isRecord(document.paths)) {
      return [{ rule: 'lists', subject, message: 'GET /api/openapi.json: missing or invalid OpenAPI document' }];
    }
    const resolveRef = (value: unknown, seen = new Set<string>()): Record<string, unknown> => {
      if (!isRecord(value)) return {};
      if (typeof value.$ref !== 'string') return value;
      const ref = value.$ref;
      if (!ref.startsWith('#/') || seen.has(ref)) return {};
      let target: unknown = document;
      for (const part of ref.slice(2).split('/')) {
        target = isRecord(target) ? target[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined;
      }
      return { ...resolveRef(target, seen.add(ref)), ...Object.fromEntries(Object.entries(value).filter(([key]) => key !== '$ref')) };
    };
    const properties = (value: unknown, seen = new Set<unknown>()): Record<string, unknown> => {
      if (seen.has(value)) return {};
      seen.add(value);
      const schema = resolveRef(value);
      const result: Record<string, unknown> = {};
      if (Array.isArray(schema.allOf)) {
        for (const part of schema.allOf) Object.assign(result, properties(part, seen));
      }
      return Object.assign(result, isRecord(schema.properties) ? schema.properties : {});
    };
    const items: ContractItem[] = [];
    for (const [path, rawPath] of Object.entries(document.paths)) {
      const pathItem = resolveRef(rawPath);
      if (!isRecord(pathItem.get)) continue;
      const operation = pathItem.get;
      const parameters = [pathItem.parameters, operation.parameters].flatMap((value) => Array.isArray(value) ? value : []).map((value) => resolveRef(value));
      const query = new Set(parameters.filter((value) => value.in === 'query').map((value) => value.name));
      const responses = isRecord(operation.responses) ? operation.responses : {};
      for (const [status, rawResponse] of Object.entries(responses)) {
        if (!/^2\d\d$|^2XX$/i.test(status)) continue;
        const answer = resolveRef(rawResponse);
        const content = isRecord(answer.content) ? answer.content : {};
        for (const [mediaType, rawMedia] of Object.entries(content)) {
          const media = resolveRef(rawMedia);
          const schema = resolveRef(media.schema);
          const fields = properties(media.schema);
          if (resolveRef(fields.items).type !== 'array') continue;
          const problems: string[] = [];
          const complete = operation['x-complete-list'] === true || answer['x-complete-list'] === true || schema['x-complete-list'] === true;
          if (!complete) {
            if (!Object.hasOwn(fields, 'nextCursor')) problems.push('missing nextCursor');
            for (const name of ['limit', 'cursor']) {
              if (!query.has(name)) problems.push(`missing query ${name}`);
            }
          }
          for (const name of ['next', 'next_cursor', 'hasMore']) {
            if (Object.hasOwn(fields, name)) problems.push(`answer field ${name} is not allowed`);
          }
          for (const name of ['offset', 'page']) {
            if (query.has(name)) problems.push(`query ${name} is not allowed`);
          }
          if (!query.has('q')) {
            for (const name of ['search', 'query', 'searchQuery', 'search_query', 'text']) {
              if (query.has(name)) problems.push(`query ${name} is not allowed: the search word is q`);
            }
          }
          items.push({
            rule: 'lists', subject: `GET ${path} ${status} ${mediaType}`,
            ...(problems.length ? { message: problems.join('; ') } : {}),
          });
        }
      }
    }
    return items;
  } catch (error) {
    return [{ rule: 'lists', subject, message: `GET /api/openapi.json: ${error instanceof Error ? error.message : String(error)}` }];
  }
}

export function contractCheck(dir: string, options: ContractCheckOptions = {}): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'contract', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const { exceptions, error } = loadContractExceptions(dir);
      if (error) return result(false, 'invalid exceptions', error);
      const { federated, error: federatedError } = loadFederatedTools(dir, shortServiceName(dir, declaredServices(parseSources(dir))));
      if (federatedError) return result(false, 'invalid federated tools', federatedError);
      const contract = await loadCoreContract(dir);

      const outcome = contractSourceOutcome(dir, contract);
      const checked = new Set<ContractRule>(SOURCE_RULES);
      let service: string | undefined;
      if (options.baseUrl) {
        outcome.items.push(...await listChecks(options));
        checked.add('lists');
        const probes = await contractProbes(contract, {
          baseUrl: options.baseUrl,
          cookieFile: options.cookieFile,
          mcpToken: options.mcpToken,
          federatedTools: federated,
          timeoutMs: options.timeoutMs,
        });
        outcome.items.push(...probes.items);
        outcome.notes.push(...probes.notes);
        for (const item of probes.items) checked.add(item.rule);
        service = probes.service;
      } else {
        outcome.notes.push('the running service (give --url <base-url>)');
      }
      service ??= (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string }).name ?? dir;

      const judged = judgeContract(outcome, exceptions, checked, service);
      const failures = judged.lines.filter((line) => line.startsWith('FAIL ')).length;
      const detail = [
        judged.ok ? '' : `${failures} deviation(s)`,
        outcome.notes.length ? `${outcome.notes.length} part(s) not checked` : '',
      ].filter(Boolean).join(', ');
      const output = [...judged.lines, ...(options.report ? [formatContractReport(judged.report)] : [])].join('\n');
      return result(judged.ok, detail || undefined, output);
    } catch (error) {
      return result(false, 'could not run', error instanceof Error ? error.message : String(error));
    }
  };
}
