/**
 * `settings-sections`: every service with a web interface has each standard
 * settings section and serves the API route behind it. Only an approved
 * exception in af-verify.json (`settingsSections.exceptions`: `id`, `reason`,
 * `approvedBy`) leaves one out; `alignment.noPlace` and an exception written in
 * the source do not.
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import type * as ts from 'typescript';
import {
  BELOW_SIGN_ON_RE, SCRIPT_PATH_RE, TEST_PATH_RE, collectFiles, importsOf, parseSources, programPaths,
  reached, routeFileAnswers, startProgram, walkNodes, type Imported, type Scan,
} from './alignment.js';
import type { CheckFn, CheckResult } from './exec.js';

const require = createRequire(import.meta.url);
let typescript: typeof ts | undefined;
const getTs = (): typeof ts => (typescript ??= require('typescript') as typeof ts);

const CORE = '@agent-fabric/core';
const BUILDER = 'standardSettingsSections';

/** The parts of core's `standardSettingsSections`. */
const SECTIONS = [
  'authentication', 'general', 'preferences', 'apiKeys', 'providers',
  'modelRoles', 'agents', 'mcpServers', 'infrastructure', 'audit',
] as const;

interface Route {
  /** Exception id: the section, or `localUsers` / `signOn` for what stands behind sign-in. */
  id: string;
  address: string;
  /** What makes these routes; a catch-all or a start program that reaches it serves them. */
  makes: readonly string[];
}

const route = (id: string, address: string, ...makes: string[]): Route => ({ id, address, makes });

const ROUTES: readonly Route[] = [
  route('general', '/api/settings', 'createSettingsRoutes', 'createSettingsHandlers'),
  route('preferences', '/api/user/preferences', 'createPreferencesRoutes', 'createPreferencesHandlers'),
  route('apiKeys', '/api/keys', 'createApiKeyRoutes', 'createApiKeyHandlers'),
  route('providers', '/api/providers', 'createProviderRoutes', 'createProviderHandlers'),
  route('modelRoles', '/api/model-roles', 'createModelRoleRoutes'),
  route('agents', '/api/agents', 'createAgentDefinitionRoutes', 'createAgentDefinitionHandlers'),
  route('mcpServers', '/api/mcp-servers', 'createMcpServerRoutes', 'createMcpServerHandlers'),
  route('infrastructure', '/api/infra-settings', 'createInfraSettingsRoutes'),
  route('audit', '/api/audit', 'createAuditRoutes'),
  route('localUsers', '/api/auth/local-users', 'createLocalUsersHandlers'),
  ...['login', 'callback', 'logout'].map((step) =>
    route('signOn', `/api/auth/oidc/${step}`, 'createOidcHandlers', 'createOidcRoutes')),
];

const IDS: ReadonlySet<string> = new Set<string>([...SECTIONS, ...ROUTES.map((item) => item.id)]);

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether the service depends on core and has a web interface. */
export function applies(dir: string, files: readonly string[], scans: readonly Scan[]): boolean {
  const declared = new Set(files
    .filter((file) => basename(file) === 'package.json' && !TEST_PATH_RE.test(file))
    .flatMap((file) => {
      try {
        const manifest = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, object | undefined> | null;
        return Object.keys({ ...manifest?.devDependencies, ...manifest?.dependencies });
      } catch {
        return [];
      }
    }));
  return declared.has(CORE) &&
    (declared.has('next') || scans.some((scan) => scan.imports.some((item) => item.module === `${CORE}/ui`)));
}

/** What a part passed to the builder gives: the section, a locked placeholder, an exception, or nothing. */
type Given = 'section' | 'unavailable' | 'exception' | 'nothing';

/** The better of two branches; an exception on either branch can leave the section out. */
const either = (a: Given, b: Given): Given =>
  (['exception', 'section', 'unavailable'] as const).find((given) => a === given || b === given) ?? 'nothing';

/** The `const` of this name in the same file. */
function constant(name: ts.Identifier): ts.Expression | undefined {
  const t = getTs();
  let found: ts.Expression | undefined;
  walkNodes(name.getSourceFile(), (node) => {
    if (t.isVariableDeclaration(node) && t.isIdentifier(node.name) && node.name.text === name.text) {
      found ??= node.initializer;
    }
  });
  return found;
}

function unwrap(node: ts.Expression): ts.Expression {
  const t = getTs();
  return t.isParenthesizedExpression(node) || t.isAsExpression(node) || t.isSatisfiesExpression(node) || t.isNonNullExpression(node)
    ? unwrap(node.expression)
    : node;
}

function classify(expression: ts.Expression, seen = new Set<ts.Node>()): Given {
  const t = getTs();
  const node = unwrap(expression);
  if (seen.has(node)) return 'section';
  seen.add(node);
  if (node.kind === t.SyntaxKind.NullKeyword || node.kind === t.SyntaxKind.FalseKeyword) return 'nothing';
  if (t.isIdentifier(node)) {
    if (node.text === 'undefined') return 'nothing';
    const value = constant(node);
    return value ? classify(value, seen) : 'section';
  }
  if (t.isConditionalExpression(node)) return either(classify(node.whenTrue, seen), classify(node.whenFalse, seen));
  if (t.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === t.SyntaxKind.AmpersandAmpersandToken) return classify(node.right, seen);
    if (operator === t.SyntaxKind.BarBarToken || operator === t.SyntaxKind.QuestionQuestionToken) {
      return either(classify(node.left, seen), classify(node.right, seen));
    }
  }
  if (t.isObjectLiteralExpression(node)) {
    const keys = node.properties.map((property) => property.name?.getText());
    if (keys.includes('exception')) return 'exception';
    if (keys.includes('unavailable')) return 'unavailable';
  }
  return 'section';
}

/** The parts an argument of the builder names, following spreads of constants of the same file. */
function partsOf(expression: ts.Expression, seen = new Set<ts.Node>()): Map<string, Given> {
  const t = getTs();
  const parts = new Map<string, Given>();
  const node = unwrap(expression);
  if (seen.has(node)) return parts;
  seen.add(node);
  if (t.isIdentifier(node)) {
    const value = constant(node);
    return value ? partsOf(value, seen) : parts;
  }
  if (!t.isObjectLiteralExpression(node)) return parts;
  for (const property of node.properties) {
    if (t.isSpreadAssignment(property)) {
      for (const [name, given] of partsOf(property.expression, seen)) parts.set(name, given);
    } else if (t.isPropertyAssignment(property)) {
      parts.set(property.name.getText(), classify(property.initializer));
    } else if (t.isShorthandPropertyAssignment(property)) {
      parts.set(property.name.text, classify(property.name));
    }
  }
  return parts;
}

/** Every part that any call of the builder in the running source gives. */
function givenParts(running: readonly Scan[]): Map<string, Given> {
  const t = getTs();
  const found = new Map<string, Given>();
  for (const { source, imports } of running) {
    const locals = new Set(imports
      .filter((item) => item.module.startsWith(CORE) && (item.name === BUILDER || item.name === '*'))
      .map((item) => item.name));
    if (locals.size === 0) continue;
    // Renamed imports and `ui.standardSettingsSections` are both calls of the builder.
    const aliases = new Set([BUILDER]);
    walkNodes(source.ast, (node) => {
      if (t.isImportSpecifier(node) && node.propertyName?.getText() === BUILDER) aliases.add(node.name.text);
    });
    walkNodes(source.ast, (node) => {
      if (!t.isCallExpression(node) || !node.arguments[0]) return;
      const callee = node.expression;
      const name = t.isPropertyAccessExpression(callee) ? callee.name.text : t.isIdentifier(callee) ? callee.text : '';
      if (!aliases.has(name)) return;
      for (const [part, given] of partsOf(node.arguments[0]!)) {
        const before = found.get(part);
        // A call that gives the section is enough, whatever another call passes.
        found.set(part, before === 'section' || given === 'section' ? 'section' : either(before ?? 'nothing', given));
      }
    });
  }
  return found;
}

/** The routes no Next route file and no start program answers. */
function missingRoutes(dir: string, scans: readonly Scan[], running: readonly Scan[], files: readonly string[], errors: string[]): Route[] {
  const known = new Set(files);
  const start = startProgram(dir, scans, errors);
  const program = start ? reached(start, scans) : [];
  const paths = programPaths(program);
  return ROUTES.filter(({ id, address, makes }) => {
    const made = (item: Imported): boolean => makes.includes(item.name ?? '') && item.module.startsWith('@agent-fabric/');
    return !running.some((scan) => routeFileAnswers(scan, address, scans, known, made)) &&
      !program.some((scan) => scan.imports.some(made)) &&
      !paths.some((path) => path.replace(/\/?(?:\?.*)?$/, '') === address || (id === 'signOn' && BELOW_SIGN_ON_RE.test(path)));
  });
}

/** The approved exceptions of `<key>.exceptions` in af-verify.json, by id. */
export function loadExceptions(dir: string, key: string, ids: ReadonlySet<string>, errors: string[]): Set<string> {
  const approved = new Set<string>();
  const fail = (message: string): void => {
    errors.push(`af-verify.json: ${message}`);
  };
  const path = join(dir, 'af-verify.json');
  if (!existsSync(path)) return approved;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    errors.push(`invalid af-verify.json: ${error instanceof Error ? error.message : String(error)}`);
    return approved;
  }
  const section = isObject(parsed) ? parsed[key] : undefined;
  if (section === undefined) return approved;
  if (!isObject(section) || !Array.isArray(section.exceptions ?? []) || Object.keys(section).some((name) => name !== 'exceptions')) {
    fail(`${key} must be an object with a list "exceptions"`);
    return approved;
  }
  const seen = new Set<string>();
  for (const entry of (section.exceptions ?? []) as unknown[]) {
    const id = isObject(entry) && typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!isObject(entry) || !id) {
      fail(`every ${key}.exceptions entry needs an id`);
      continue;
    }
    if (!ids.has(id)) fail(`unknown id "${id}" in ${key}.exceptions (${[...ids].join(', ')})`);
    if (seen.has(id)) fail(`exception "${id}" is listed twice`);
    seen.add(id);
    const missing = ['reason', 'approvedBy'].filter((field) => typeof entry[field] !== 'string' || !(entry[field] as string).trim());
    if (missing.length > 0) fail(`exception "${id}" requires ${missing.join(', ')}`);
    else if (ids.has(id)) approved.add(id);
  }
  return approved;
}

const WHY: Record<Exclude<Given, 'section'>, string> = {
  nothing: `not passed to ${BUILDER}`,
  unavailable: 'only a locked "unavailable" placeholder',
  exception: 'left out by an exception in the source only',
};

/** What is wrong; empty for a service that has everything, or has no web interface on core. */
export function checkSettingsSections(dir: string): string[] {
  const files = collectFiles(dir);
  const scans = parseSources(dir, files).map((source) => ({ source, imports: importsOf(source) }));
  const running = scans.filter(({ source }) => !TEST_PATH_RE.test(source.file) && !SCRIPT_PATH_RE.test(source.file));
  if (!applies(dir, files, running)) return [];

  const errors: string[] = [];
  const approved = loadExceptions(dir, 'settingsSections', IDS, errors);
  const parts = givenParts(running);
  const lacking = SECTIONS.filter((name) => parts.get(name) !== 'section');
  const unserved = missingRoutes(dir, scans, running, files, errors);
  const how = (id: string): string => `or add an approved exception "${id}" to settingsSections.exceptions in af-verify.json (reason, approvedBy)`;

  for (const name of lacking) {
    if (approved.has(name)) continue;
    const why = WHY[(parts.get(name) ?? 'nothing') as Exclude<Given, 'section'>];
    errors.push(`no settings section "${name}": ${why}. Pass it to ${BUILDER}, ${how(name)}`);
  }
  for (const { id, address } of unserved) {
    if (!approved.has(id)) errors.push(`no route ${address} (${id}). Serve it with core, ${how(id)}`);
  }
  for (const id of approved) {
    if (!lacking.some((name) => name === id) && !unserved.some((item) => item.id === id)) {
      errors.push(`exception "${id}" is not needed: nothing is missing; remove it`);
    }
  }
  return errors;
}

export function settingsSectionsCheck(dir: string): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'settings-sections', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const errors = checkSettingsSections(dir);
      const output = errors.map((error) => `FAIL ${error}`).join('\n');
      return result(errors.length === 0, errors.length ? `${errors.length} error(s)` : undefined, output);
    } catch (error) {
      return result(false, 'could not run', error instanceof Error ? error.message : String(error));
    }
  };
}
