/**
 * `--alignment`: every entry of core's catalogue is answered for this service.
 *
 * Each entry gets one state: used (imported), own version (something of its
 * `replaces` is in the service; needs an exception the operator approved), no
 * place (a reason in `af-verify.json`, only for an id on core's reviewed
 * allow-list and only under that id's condition) or, for Go and Python code, same rules.
 * Anything else is an error, so an entry a newer core adds has to be answered.
 *
 * The catalogue is taken from the `@agent-fabric/core` the service has
 * installed, else from the one installed next to af-verify.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as ts from 'typescript';
import { signsOwnSessionCookies } from './adapters.js';
import { isSystemEnvName, loadProcesses } from './contract.js';
import type { CheckFn, CheckResult } from './exec.js';
import { NO_PLACE_ALLOW, NO_PLACE_CONDITIONS, type NoPlaceFacts } from './noPlaceAllow.js';
import { startArgs } from './walkStart.js';

/** One entry of `catalogue` in `@agent-fabric/core/contract`. */
export interface CatalogueEntry {
  id: string;
  area: string;
  title: string;
  exports: Readonly<Record<string, readonly string[]>>;
  appliesWhen: string;
  replaces: readonly string[];
  required: boolean;
  everyService?: boolean;
  /** Exports of other entries that bring this one along. */
  includedIn?: readonly string[];
}

export type AlignmentState = 'used' | 'own' | 'excepted' | 'no-place' | 'same-rules' | 'not-applicable' | 'unanswered';

export interface AlignmentFinding {
  replaces: string;
  file: string;
  line: number;
  hint?: string;
}

export interface AlignmentItem {
  id: string;
  area: string;
  required: boolean;
  state: AlignmentState;
  /** Where the entry is imported, or configured. */
  used: string[];
  /** Where an own version was found. */
  own: AlignmentFinding[];
  /** Parts of `replaces` the source cannot show. */
  notSearched: string[];
  reason?: string;
  coreLacks?: string;
  approvedBy?: string;
  /** The files an exception was approved for. */
  files?: string[];
  sameRules?: string;
}

export interface AlignmentReport {
  kind: 'af-alignment-report';
  service: string;
  coreVersion?: string;
  entries: AlignmentItem[];
  errors: string[];
}

export interface AlignmentCheckOptions {
  /** Write the report as JSON to this file. */
  reportFile?: string;
  /** Ids that may be answered with `alignment.noPlace`. Defaults to core's reviewed list. */
  noPlaceAllow?: readonly string[];
}

const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'out', 'coverage', '.venv', 'venv', '__pycache__']);
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
/** Code that is not the running service. It counts as use only for `TEST_AREA` and `SCRIPT_AREAS`. */
export const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|__mocks__|e2e|[^/]+-tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:vitest|jest|playwright)\.config\./i;
export const SCRIPT_PATH_RE = /(?:^|\/)scripts\//;
const MIGRATION_PATH_RE = /(?:^|\/)(?:migrations\/|migrate\.ts$)/;
const TEST_AREA = 'testing';
/** Non-testing-area entries whose use in test files still counts (e.g. validating against core's catalogue). */
const TEST_ALLOWED_IDS = new Set(['capability-catalogue']);
/** Areas whose parts are meant for build scripts too. */
const SCRIPT_AREAS = new Set(['ui', TEST_AREA]);
const SAME_RULES_EXTENSIONS = new Set(['.go', '.py']);

const require = createRequire(import.meta.url);
let typescript: typeof ts | undefined;
const getTs = (): typeof ts => (typescript ??= require('typescript') as typeof ts);

export interface Source {
  file: string;
  text: string;
  ast: ts.SourceFile;
}

export function collectFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path);
      } else if (entry.isFile()) {
        found.push(relative(root, path).replace(/\\/g, '/'));
      }
    }
  };
  walk(root);
  return found.sort();
}

export function parseSources(dir: string, files: readonly string[]): Source[] {
  const t = getTs();
  return files
    .filter((file) => SOURCE_EXTENSIONS.has(extname(file)) && !/\.d\.[cm]?ts$/.test(file))
    .map((file) => {
      const kind = /\.[jt]sx$/.test(file) ? t.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? t.ScriptKind.JS : t.ScriptKind.TS;
      const text = readFileSync(join(dir, file), 'utf8');
      return { file, text, ast: t.createSourceFile(file, text, t.ScriptTarget.Latest, true, kind) };
    });
}

export function walkNodes(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walkNodes(child, visit));
}

const lineOf = (node: ts.Node): number => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

function literalText(node: ts.Node | undefined): string | undefined {
  const t = getTs();
  return node && (t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

// ── imports ────────────────────────────────────────────────────────────────

export interface Imported {
  module: string;
  /** `undefined` when only the module is known to be loaded. */
  name?: string;
  line: number;
}

/** The module of `import('x')` or `require('x')`. */
function loadedModule(node: ts.Node): string | undefined {
  const t = getTs();
  if (!t.isCallExpression(node)) return undefined;
  const loads = node.expression.kind === t.SyntaxKind.ImportKeyword ||
    (t.isIdentifier(node.expression) && node.expression.text === 'require');
  return loads ? literalText(node.arguments[0]) : undefined;
}

/** Names taken from a binding that holds a whole module. */
function membersOf(binding: ts.BindingName, scope: ts.Node): Array<{ name: string; node: ts.Node }> {
  const t = getTs();
  const found: Array<{ name: string; node: ts.Node }> = [];
  if (t.isObjectBindingPattern(binding)) {
    for (const element of binding.elements) {
      const name = element.propertyName ?? element.name;
      if (t.isIdentifier(name) || t.isStringLiteral(name)) found.push({ name: name.text, node: element });
    }
  } else if (t.isIdentifier(binding)) {
    const alias = binding.text;
    walkNodes(scope, (node) => {
      if (t.isPropertyAccessExpression(node) && t.isIdentifier(node.expression) && node.expression.text === alias) {
        found.push({ name: node.name.text, node });
      } else if (t.isQualifiedName(node) && t.isIdentifier(node.left) && node.left.text === alias &&
        t.isTypeQueryNode(node.parent)) {
        found.push({ name: node.right.text, node });
      } else if (t.isVariableDeclaration(node) && t.isObjectBindingPattern(node.name) && node.initializer &&
        t.isIdentifier(node.initializer) && node.initializer.text === alias) {
        found.push(...membersOf(node.name, scope));
      }
    });
  }
  return found;
}

/** True when an identifier only names a declaration, a property or a label, so it reads nothing. */
function onlyNames(node: ts.Identifier): boolean {
  const t = getTs();
  const parent = node.parent;
  if (t.isImportSpecifier(parent) || t.isImportClause(parent) || t.isNamespaceImport(parent) ||
    t.isImportEqualsDeclaration(parent) || t.isBindingElement(parent)) return true;
  if (t.isExportSpecifier(parent)) return (parent.propertyName ?? parent.name) !== node;
  if (t.isQualifiedName(parent)) return parent.right === node;
  if (t.isBreakStatement(parent) || t.isContinueStatement(parent) || t.isLabeledStatement(parent)) return true;
  if ('name' in parent && (parent as ts.NamedDeclaration).name === node) {
    return !t.isShorthandPropertyAssignment(parent);
  }
  return false;
}

/** The local names a file reads; an import of a name it never reads is dead code. */
function readNames(ast: ts.SourceFile): Set<string> {
  const t = getTs();
  const found = new Set<string>();
  walkNodes(ast, (node) => {
    if (t.isIdentifier(node) && !onlyNames(node)) found.add(node.text);
  });
  return found;
}

/** Runtime imports of one file; type-only imports load nothing, and neither do imports nothing reads. */
export function importsOf({ ast }: Source): Imported[] {
  const t = getTs();
  const found: Imported[] = [];
  const read = readNames(ast);
  walkNodes(ast, (node) => {
    const add = (module: string, name: string | undefined, at: ts.Node = node): void => {
      found.push({ module, ...(name === undefined ? {} : { name }), line: lineOf(at) });
    };
    if (t.isImportDeclaration(node)) {
      const module = literalText(node.moduleSpecifier);
      const clause = node.importClause;
      if (!module || clause?.isTypeOnly) return;
      const bindings = clause?.namedBindings;
      if (bindings && t.isNamedImports(bindings)) {
        const values = bindings.elements.filter((element) => !element.isTypeOnly);
        if (values.length === 0 && bindings.elements.length > 0 && !clause.name) return;
        add(module, undefined);
        for (const element of values) {
          if (read.has(element.name.text)) add(module, (element.propertyName ?? element.name).text);
        }
      } else {
        add(module, undefined);
        if (bindings) for (const member of membersOf(bindings.name, ast)) add(module, member.name, member.node);
      }
    } else if (t.isExportDeclaration(node)) {
      const module = literalText(node.moduleSpecifier);
      if (!module || node.isTypeOnly || !node.exportClause || !t.isNamedExports(node.exportClause)) return;
      for (const element of node.exportClause.elements) {
        if (!element.isTypeOnly) add(module, (element.propertyName ?? element.name).text);
      }
    } else {
      const module = loadedModule(node);
      if (!module) return;
      add(module, undefined);
      let current: ts.Node = node;
      while (t.isAwaitExpression(current.parent) || t.isParenthesizedExpression(current.parent)) current = current.parent;
      const parent = current.parent;
      if (t.isVariableDeclaration(parent)) {
        for (const member of membersOf(parent.name, ast)) add(module, member.name, member.node);
      } else if (t.isPropertyAccessExpression(parent)) {
        if (parent.name.text !== 'then') add(module, parent.name.text);
        else if (t.isCallExpression(parent.parent)) {
          const callback = parent.parent.arguments[0];
          if (callback && (t.isArrowFunction(callback) || t.isFunctionExpression(callback)) && callback.parameters[0]) {
            for (const member of membersOf(callback.parameters[0].name, callback)) add(module, member.name, member.node);
          }
        }
      }
    }
  });
  return found;
}

// ── own versions ───────────────────────────────────────────────────────────

export interface Scan {
  source: Source;
  imports: Imported[];
}

/** Lines of one file where an own version shows. */
type Detector = (scan: Scan) => number[];
/** What the service as a whole holds; `ownRoute` needs the entry. */
interface Context {
  dir: string;
  scans: readonly Scan[];
  files: readonly string[];
  entry: CatalogueEntry;
  /** Env readers of package-free processes. */
  readers: ReadonlySet<string>;
}

function nodes(match: (node: ts.Node) => boolean): Detector {
  return ({ source }) => {
    const lines: number[] = [];
    walkNodes(source.ast, (node) => {
      if (match(node)) lines.push(lineOf(node));
    });
    return lines;
  };
}

/** Packages of which any runtime import counts; `name` narrows to one export. */
function packages(names: readonly string[], name?: string): Detector {
  return ({ imports }) =>
    imports
      .filter((item) => names.some((pkg) => item.module === pkg || item.module.startsWith(`${pkg}/`)))
      .filter((item) => name === undefined || item.name === name)
      .map((item) => item.line);
}

/** Text of a string or template, without the holes. */
function stringText(node: ts.Node, hole = '?'): string | undefined {
  const t = getTs();
  if (t.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(hole);
  return literalText(node);
}

const strings = (pattern: RegExp): Detector => nodes((node) => pattern.test(stringText(node) ?? ''));

/** Prose that is the value of a `summary`, `description` or `returns` property. */
function isDocProse(node: ts.Node): boolean {
  const t = getTs();
  const property = node.parent;
  if (!t.isPropertyAssignment(property) || property.initializer !== node) return false;
  const { name } = property;
  if (!t.isIdentifier(name) && !t.isStringLiteral(name)) return false;
  return /^(?:summary|description|returns)$/.test(name.text) && /\s/.test(stringText(node) ?? '');
}

function callee(node: ts.Node): string | undefined {
  const t = getTs();
  if (!t.isCallExpression(node) && !t.isNewExpression(node)) return undefined;
  const target = node.expression;
  if (t.isIdentifier(target)) return target.text;
  if (t.isPropertyAccessExpression(target)) return `${t.isIdentifier(target.expression) ? target.expression.text : ''}.${target.name.text}`;
  return undefined;
}

const calls = (pattern: RegExp): Detector => nodes((node) => pattern.test(callee(node) ?? ''));

const envName = (node: ts.Node): string | undefined => {
  const t = getTs();
  const isEnv = (value: ts.Node): boolean => t.isPropertyAccessExpression(value) && value.getText() === 'process.env';
  if (t.isPropertyAccessExpression(node) && isEnv(node.expression)) return node.name.text;
  return t.isElementAccessExpression(node) && isEnv(node.expression) ? literalText(node.argumentExpression) ?? '?' : undefined;
};

function mentionsEnv(node: ts.Node): boolean {
  let found = false;
  walkNodes(node, (child) => {
    found ||= envName(child) !== undefined;
  });
  return found;
}

/** Status of `Response.json(…, init)`, `NextResponse.json(…, init)` or `new Response(…, init)`. */
function answeredStatus(node: ts.Node): number | undefined {
  const t = getTs();
  if (!/^(?:new )?(?:Next)?Response(?:\.json)?$/.test(`${t.isNewExpression(node) ? 'new ' : ''}${callee(node) ?? ''}`)) return undefined;
  const init = (node as ts.CallExpression).arguments?.[1];
  if (!init || !t.isObjectLiteralExpression(init)) return undefined;
  for (const property of init.properties) {
    if (t.isPropertyAssignment(property) && property.name.getText() === 'status' && t.isNumericLiteral(property.initializer)) {
      return Number(property.initializer.text);
    }
  }
  return undefined;
}

const jsx = (tag: RegExp, attribute?: { name: string; value: string }): Detector =>
  nodes((node) => {
    const t = getTs();
    if (!t.isJsxOpeningElement(node) && !t.isJsxSelfClosingElement(node)) return false;
    if (!tag.test(node.tagName.getText())) return false;
    return !attribute || node.attributes.properties.some((property) =>
      t.isJsxAttribute(property) && property.name.getText() === attribute.name &&
      literalText(property.initializer) === attribute.value);
  });

/** Name of the variable or property that a value is stored in. */
function holderName(node: ts.Node): string {
  const t = getTs();
  for (let current = node.parent; current; current = current.parent) {
    if (t.isVariableDeclaration(current) || t.isPropertyDeclaration(current) || t.isPropertyAssignment(current) || t.isParameter(current)) {
      return current.name.getText();
    }
    if (t.isBinaryExpression(current)) {
      const operator = current.operatorToken.kind;
      if (operator >= t.SyntaxKind.FirstAssignment && operator <= t.SyntaxKind.LastAssignment) return current.left.getText().split('.').pop()!;
    } else if (!t.isParenthesizedExpression(current) && !t.isConditionalExpression(current) && !t.isCallExpression(current) &&
      !t.isAsExpression(current) && !t.isSatisfiesExpression(current) && !t.isNonNullExpression(current)) {
      break;
    }
  }
  return '';
}

function functionLikeName(node: ts.Node): string {
  const t = getTs();
  if (!t.isFunctionLike(node)) return '';
  return node.name?.getText() ?? (t.isArrowFunction(node) || t.isFunctionExpression(node) ? holderName(node) : '');
}

/**
 * Name and text of the named function around a node, so that a callback such as
 * in `useEffect` belongs to it; without a named one, of the outermost function.
 */
function surroundingFunction(node: ts.Node): string {
  const found = surroundingFunctionNode(node);
  return found ? `${functionName(found)} ${found.getText()}` : '';
}

function functionName(node: ts.SignatureDeclaration): string {
  const t = getTs();
  return node.name?.getText() ?? (t.isArrowFunction(node) || t.isFunctionExpression(node) ? holderName(node) : '');
}

/** The nearest named function around the node, else the outermost one. */
function surroundingFunctionNode(node: ts.Node): ts.SignatureDeclaration | undefined {
  const t = getTs();
  let found: ts.SignatureDeclaration | undefined;
  for (let current = node.parent; current; current = current.parent) {
    if (!t.isFunctionLike(current)) continue;
    found = current;
    if (functionName(current)) break;
  }
  return found;
}

/**
 * A function around the node, the nearest or an outer one, runs git: it calls
 * `git` or `runGit`, or `exec`, `execFile` or `spawn` with the command `'git'`.
 * A file written there is for git. Names and comments do not make a function run
 * git. A git-running function, or one around it, named for an upload or a blob
 * ends the exemption; a helper inside it, such as a nested `writeBlob`, does not.
 */
function inFunctionThatRunsGit(node: ts.Node): boolean {
  const t = getTs();
  let runsGit = false;
  for (let current = node.parent; current; current = current.parent) {
    if (!t.isFunctionLike(current)) continue;
    let runs = false;
    walkNodes(current, (child) => {
      if (!t.isCallExpression(child)) return;
      const name = callee(child) ?? '';
      runs ||= /(?:^|\.)(?:git|runGit)$/.test(name) ||
        (/(?:^|\.)(?:exec|execFile|spawn)$/.test(name) && literalText(child.arguments[0]) === 'git');
    });
    if (!runs) continue;
    if (/upload|blob/i.test(functionName(current))) return false;
    runsGit = true;
  }
  return runsGit;
}

const jsxAttr = (attributes: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined => {
  const t = getTs();
  return attributes.properties.find(
    (property): property is ts.JsxAttribute => t.isJsxAttribute(property) && property.name.getText() === name,
  );
};

const jsxLiteralString = (attr: ts.JsxAttribute | undefined): string | undefined => {
  if (!attr?.initializer) return undefined;
  const t = getTs();
  return t.isJsxExpression(attr.initializer)
    ? literalText(attr.initializer.expression)
    : literalText(attr.initializer);
};

const jsxLiteralNumber = (attr: ts.JsxAttribute | undefined): number | undefined => {
  if (!attr?.initializer) return undefined;
  const t = getTs();
  if (t.isJsxExpression(attr.initializer) && attr.initializer.expression && t.isNumericLiteral(attr.initializer.expression)) {
    return Number(attr.initializer.expression.text);
  }
  const text = jsxLiteralString(attr)?.trim();
  return text !== undefined && /^\d+(?:\.\d+)?(?:px)?$/.test(text) ? parseFloat(text) : undefined;
};

const MAX_ICON_SVG_SIZE = 128;
const isIconSize = (value: number | undefined): boolean =>
  value !== undefined && value > 0 && value <= MAX_ICON_SVG_SIZE;

/** True for hand-drawn icon `<svg>` elements (icon-sized literal `viewBox` or `width`/`height` with literal `<path d="...">`), ignoring dynamic/chart SVGs. */
function isHandDrawnIconSvg(node: ts.Node): boolean {
  const t = getTs();
  if (!t.isJsxOpeningElement(node) || node.tagName.getText() !== 'svg' || !t.isJsxElement(node.parent)) return false;
  const widthAttr = jsxAttr(node.attributes, 'width');
  const heightAttr = jsxAttr(node.attributes, 'height');
  const viewBoxAttr = jsxAttr(node.attributes, 'viewBox');
  if (widthAttr && !isIconSize(jsxLiteralNumber(widthAttr))) return false;
  if (heightAttr && !isIconSize(jsxLiteralNumber(heightAttr))) return false;
  if (viewBoxAttr) {
    const vb = jsxLiteralString(viewBoxAttr)?.trim().split(/[\s,]+/).map(Number);
    if (!vb || vb.length !== 4 || vb.some(Number.isNaN) || !isIconSize(vb[2]) || !isIconSize(vb[3])) return false;
  } else if (!widthAttr || !heightAttr) {
    return false;
  }
  let hasLiteralPath = false;
  walkNodes(node.parent, (child) => {
    if (hasLiteralPath) return;
    if ((t.isJsxOpeningElement(child) || t.isJsxSelfClosingElement(child)) && child.tagName.getText() === 'path') {
      if (jsxLiteralString(jsxAttr(child.attributes, 'd'))) hasLiteralPath = true;
    }
  });
  return hasLiteralPath;
}

const callsFetch = calls(/^(?:(?:globalThis|window|self)\.)?fetch$/);
const jsonRpcMessages = nodes((node) =>
  getTs().isPropertyAssignment(node) && (node as ts.PropertyAssignment).name.getText().replace(/["']/g, '') === 'jsonrpc');
const registersResources = nodes((node) =>
  getTs().isCallExpression(node) && /^(?:registerResource|resource|setRequestHandler)$/.test(callee(node)?.split('.').pop() ?? ''));
const skillUris = strings(/^skill:\/\//);
const passwordInputs = jsx(/^input$/, { name: 'type', value: 'password' });
const loginSigns: readonly Detector[] = [
  strings(/\/login/),
  ...['name', 'autoComplete'].map((name) => jsx(/^input$/, { name, value: 'username' })),
];

// ── hand-written MCP calls ─────────────────────────────────────────────────

/** An MCP tool method by itself, or inside the text of a JSON-RPC message. */
const MCP_METHOD_RE = /^tools\/(?:list|call)$|"method"\s*:\s*"tools\/(?:list|call)"/;
/** Names of functions that send; those that register, test or log a method do not. */
const SENDER_RE = /^(?!(?:is|has|on|handle|set|register|assert|check|should|match|log)(?![a-z]))(?!.*Handler$).*(?:rpc|send|request|call|invoke|post|fetch|write)/i;

/** True when the expression can be an MCP tool method, also through a `const` or a choice. */
function isMcpMethod(value: ts.Expression): boolean {
  const t = getTs();
  if (t.isParenthesizedExpression(value) || t.isAsExpression(value) || t.isSatisfiesExpression(value) ||
    t.isNonNullExpression(value)) return isMcpMethod(value.expression);
  if (t.isConditionalExpression(value)) return isMcpMethod(value.whenTrue) || isMcpMethod(value.whenFalse);
  if (t.isBinaryExpression(value)) return isMcpMethod(value.left) || isMcpMethod(value.right);
  if (t.isIdentifier(value)) {
    const initializer = constValue(value);
    return initializer !== undefined && isMcpMethod(initializer);
  }
  return MCP_METHOD_RE.test(stringText(value) ?? '');
}

/** The function, class or variable that `name` means at this place, when this file declares it. */
function sameFileDeclaration(name: ts.Identifier): ts.Node | undefined {
  const t = getTs();
  for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
    if (t.isFunctionLike(scope) && scope.parameters.some((parameter) => parameter.name.getText() === name.text)) return undefined;
    if (!t.isBlock(scope) && !t.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (t.isVariableStatement(statement)) {
        const found = statement.declarationList.declarations.find((item) => item.name.getText() === name.text);
        if (found) return found;
      } else if ((t.isFunctionDeclaration(statement) || t.isClassDeclaration(statement)) && statement.name?.text === name.text) {
        return statement;
      }
    }
  }
  return undefined;
}

/** The body of the function that this file declares under the called name. */
function sameFileFunction(name: ts.Identifier): ts.Node | undefined {
  const t = getTs();
  const found = sameFileDeclaration(name);
  if (!found) return undefined;
  if (t.isFunctionDeclaration(found)) return found;
  if (!t.isVariableDeclaration(found) || !found.initializer) return undefined;
  return t.isArrowFunction(found.initializer) || t.isFunctionExpression(found.initializer) ? found.initializer : undefined;
}

/**
 * The code sends by itself: it reads `fetch`, calls an HTTP client, or builds a JSON-RPC
 * message. A `method` that is not a fixed other string, and any `body`, may carry the MCP method.
 */
function sendsByItself(node: ts.Node): boolean {
  const t = getTs();
  if (t.isTypeNode(node)) return false;
  if (t.isIdentifier(node)) return node.text === 'fetch' && !onlyNames(node);
  if (t.isPropertyAccessExpression(node) && /^(?:globalThis|window|self)\.fetch$/.test(node.getText())) return true;
  if (t.isCallExpression(node)) {
    const target = callee(node) ?? '';
    if (KNOWN_HTTP_CALL.some((pattern) => pattern.test(target)) || /\.(?:post|put|patch|request|fetch)$/i.test(target)) return true;
  }
  const fills = (name: string, value: ts.Expression): boolean => {
    const field = name.replace(/["']/g, '');
    if (field === 'jsonrpc' || field === 'body') return true;
    return field === 'method' && (isMcpMethod(value) || literalText(value) === undefined);
  };
  if (t.isPropertyAssignment(node) && fills(node.name.getText(), node.initializer)) return true;
  if (t.isShorthandPropertyAssignment(node) && fills(node.name.text, node.name)) return true;
  if (t.isBinaryExpression(node) && node.operatorToken.kind === t.SyntaxKind.EqualsToken &&
    t.isPropertyAccessExpression(node.left) && fills(node.left.name.text, node.right)) return true;
  return /"jsonrpc"|"method"\s*:\s*"tools\//.test(stringText(node) ?? '') || (node.forEachChild((child) => sendsByItself(child) || undefined) ?? false);
}

/**
 * A call of a function of this file that makes core's MCP client, where neither it nor
 * what it uses from this file sends by itself. The method name then goes to core's client.
 */
function callsCoreClientWrapper(call: ts.CallExpression): boolean {
  const t = getTs();
  if (!t.isIdentifier(call.expression)) return false;
  const wrapper = sameFileFunction(call.expression);
  if (!wrapper) return false;
  const factories = coreImportNames(call.getSourceFile(), ['createMcpClient']);
  let makesClient = false;
  walkNodes(wrapper, (node) => {
    if (!t.isCallExpression(node)) return;
    const name = callee(node) ?? '';
    makesClient ||= factories.has(name) && !hidesImport(name.split('.')[0]!, node);
  });
  if (!makesClient) return false;
  const used = new Set<ts.Node>([wrapper]);
  // A Set also visits what is added while it is walked.
  for (const part of used) {
    if (sendsByItself(part)) return false;
    walkNodes(part, (node) => {
      if (!t.isIdentifier(node) || onlyNames(node)) return;
      const declaration = sameFileDeclaration(node);
      if (declaration) used.add(declaration);
    });
  }
  return true;
}

/**
 * A request that the code builds (a `method` or `body` that it fills) or sends (an
 * argument of a sending function). Reading an incoming method is neither.
 */
const sendsMcpRequest = nodes((node) => {
  const t = getTs();
  const filled = (name: string): boolean => /^["']?(?:method|body)["']?$/.test(name);
  if (t.isPropertyAssignment(node)) return filled(node.name.getText()) && isMcpMethod(node.initializer);
  if (t.isShorthandPropertyAssignment(node)) return filled(node.name.text) && isMcpMethod(node.name);
  if (t.isBinaryExpression(node)) {
    return node.operatorToken.kind === t.SyntaxKind.EqualsToken && t.isPropertyAccessExpression(node.left) &&
      filled(node.left.name.text) && isMcpMethod(node.right);
  }
  return t.isCallExpression(node) && SENDER_RE.test(callee(node)?.split('.').pop() ?? '') &&
    node.arguments.some(isMcpMethod) && !callsCoreClientWrapper(node);
});

// ── activity feeds ─────────────────────────────────────────────────────────

/** True when a parameter or a declaration inside a function or block hides the file's import of `name`. */
function hidesImport(name: string, at: ts.Node): boolean {
  const t = getTs();
  const binds = (binding: ts.BindingName): boolean => t.isIdentifier(binding)
    ? binding.text === name
    : binding.elements.some((element) => t.isBindingElement(element) && binds(element.name));
  for (let scope: ts.Node = at.parent; !t.isSourceFile(scope); scope = scope.parent) {
    if (t.isFunctionLike(scope) && scope.parameters.some((parameter) => binds(parameter.name))) return true;
    if (t.isBlock(scope) && scope.statements.some((statement) => t.isVariableStatement(statement)
      ? statement.declarationList.declarations.some((item) => binds(item.name))
      : t.isFunctionDeclaration(statement) && statement.name?.text === name)) return true;
  }
  return false;
}

/**
 * The component's own JSX renders `ActivityList` imported from `@agent-fabric/core/ui`
 * and no list or table element of its own (`ul`, `ol`, `li`, `table`). JSX of another component declared inside it does not count.
 */
function rendersCoreActivityList(component: ts.Node): boolean {
  const t = getTs();
  // JSX tag names that mean core's ActivityList in this file.
  const tags = new Set<string>();
  for (const statement of component.getSourceFile().statements) {
    if (!t.isImportDeclaration(statement) || literalText(statement.moduleSpecifier) !== '@agent-fabric/core/ui') continue;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    if (!bindings || clause.isTypeOnly) continue;
    if (t.isNamespaceImport(bindings)) tags.add(`${bindings.name.text}.ActivityList`);
    else for (const item of bindings.elements) {
      if (!item.isTypeOnly && (item.propertyName ?? item.name).text === 'ActivityList') tags.add(item.name.text);
    }
  }
  const isOtherComponent = (node: ts.Node): boolean =>
    (t.isFunctionDeclaration(node) ||
      (t.isVariableDeclaration(node) && node.initializer !== undefined && t.isFunctionLike(node.initializer))) &&
    /^[A-Z]/.test(node.name?.getText() ?? '');
  let rendersCore = false;
  let rendersOwn = false;
  const visit = (node: ts.Node): void => {
    if (node !== component && isOtherComponent(node)) return;
    if (t.isJsxOpeningElement(node) || t.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText();
      rendersOwn ||= /^(?:ul|ol|li|table)$/.test(tag);
      rendersCore ||= tags.has(tag) && !hidesImport(tag.split('.')[0]!, node);
    }
    node.forEachChild(visit);
  };
  visit(component);
  return rendersCore && !rendersOwn;
}

// ── WWW-Authenticate ───────────────────────────────────────────────────────

const CHALLENGE_HEADER_RE = /^www-authenticate$/i;
const CHALLENGE_FORMATTER = 'formatBearerWwwAuthenticate';

/** The expression that is sent under the header name `name`, where the source shows it. */
function headerValue(name: ts.Node): ts.Expression | undefined {
  const t = getTs();
  const parent = name.parent;
  if (t.isPropertyAssignment(parent) && parent.name === name) return parent.initializer;
  if (t.isArrayLiteralExpression(parent) && parent.elements.length === 2 && parent.elements[0] === name) return parent.elements[1];
  if (t.isCallExpression(parent) && parent.arguments[0] === name && /\.(?:set|append|setHeader)$/.test(callee(parent) ?? '')) {
    return parent.arguments[1];
  }
  if (t.isElementAccessExpression(parent) && parent.argumentExpression === name && t.isBinaryExpression(parent.parent) &&
    parent.parent.left === parent && parent.parent.operatorToken.kind === t.SyntaxKind.EqualsToken) {
    return parent.parent.right;
  }
  return undefined;
}

/** The initializer of the `const` that `name` means at this place; a parameter of the same name hides it. */
function constValue(name: ts.Identifier): ts.Expression | undefined {
  const t = getTs();
  for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
    if (t.isFunctionLike(scope) && scope.parameters.some((parameter) => parameter.name.getText() === name.text)) return undefined;
    if (!t.isBlock(scope) && !t.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!t.isVariableStatement(statement)) continue;
      const found = statement.declarationList.declarations.find((item) => item.name.getText() === name.text);
      if (found) return statement.declarationList.flags & t.NodeFlags.Const ? found.initializer : undefined;
    }
  }
  return undefined;
}

/** Header names whose value does not come from core's formatter. */
function ownChallengeHeaders({ source }: Scan): number[] {
  const t = getTs();
  // Local names of core's formatter, and of core's modules taken as a whole.
  const formatters = new Set<string>();
  const modules = new Set<string>();
  for (const statement of source.ast.statements) {
    if (!t.isImportDeclaration(statement) || !literalText(statement.moduleSpecifier)?.startsWith('@agent-fabric/core')) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && t.isNamespaceImport(bindings)) modules.add(bindings.name.text);
    else if (bindings) {
      for (const element of bindings.elements) {
        if ((element.propertyName ?? element.name).text === CHALLENGE_FORMATTER) formatters.add(element.name.text);
      }
    }
  }
  const fromCore = (value: ts.Expression): boolean => {
    if (t.isParenthesizedExpression(value) || t.isAsExpression(value) || t.isSatisfiesExpression(value) ||
      t.isNonNullExpression(value)) return fromCore(value.expression);
    if (t.isConditionalExpression(value)) return fromCore(value.whenTrue) && fromCore(value.whenFalse);
    if (t.isIdentifier(value)) {
      const initializer = constValue(value);
      return initializer !== undefined && fromCore(initializer);
    }
    if (!t.isCallExpression(value)) return false;
    const target = value.expression;
    if (t.isIdentifier(target)) return formatters.has(target.text);
    return t.isPropertyAccessExpression(target) && target.name.text === CHALLENGE_FORMATTER &&
      t.isIdentifier(target.expression) && modules.has(target.expression.text);
  };
  return nodes((node) => {
    if (!CHALLENGE_HEADER_RE.test(stringText(node) ?? '')) return false;
    const value = headerValue(node);
    return value === undefined || !fromCore(value);
  })({ source, imports: [] });
}

// ── OpenAI-compatible APIs ─────────────────────────────────────────────────

const MODELS_PATH_RE = /\/v1\/models\b/;
const DONE_RE = /^(?:data: )?\[DONE\]$/;

/** The file reads the `const` that holds `map`, as `x.y` or `x[k]`, in an argument of `fetch`, `new URL` or `new Request`. */
function requestsFrom(map: ts.ObjectLiteralExpression): boolean {
  const t = getTs();
  let value: ts.Expression = map;
  while ((t.isParenthesizedExpression(value.parent) || t.isAsExpression(value.parent) ||
    t.isSatisfiesExpression(value.parent)) && value.parent.expression === value) value = value.parent;
  const declaration = value.parent;
  if (!t.isVariableDeclaration(declaration) || !t.isIdentifier(declaration.name)) return false;
  const name = declaration.name.text;
  let requests = false;
  walkNodes(map.getSourceFile(), (node) => {
    if (!t.isCallExpression(node) && !t.isNewExpression(node)) return;
    const target = callee(node) ?? '';
    if (!(t.isNewExpression(node) ? /^(?:URL|Request)$/ : /^(?:(?:window|globalThis|self)\.)?fetch$/).test(target)) return;
    for (const argument of node.arguments ?? []) {
      walkNodes(argument, (child) => {
        requests ||= (t.isPropertyAccessExpression(child) || t.isElementAccessExpression(child)) &&
          t.isIdentifier(child.expression) && child.expression.text === name && constValue(child.expression) === value;
      });
    }
  });
  return requests;
}

/** A value in a map of route paths: three or more properties, all literal paths, that the file does not request from. A request names its URL `url`, `path` and so on. */
function inRouteMap(node: ts.Node): boolean {
  const t = getTs();
  const parent = node.parent;
  if (!t.isPropertyAssignment(parent) || parent.initializer !== node || !literalText(node)?.startsWith('/api/')) return false;
  const name = t.isIdentifier(parent.name) || t.isStringLiteral(parent.name) ? parent.name.text : undefined;
  if (name === undefined || /^(?:url|path|endpoint|uri|baseURL)$/i.test(name)) return false;
  const { properties } = parent.parent;
  return properties.length >= 3 &&
    properties.every((item) => t.isPropertyAssignment(item) && (literalText(item.initializer)?.startsWith('/') ?? false)) &&
    !requestsFrom(parent.parent);
}

/** The path names a route that the service serves itself: an OpenAPI declaration or a handler registration. */
function declaresRoute(node: ts.Node): boolean {
  const t = getTs();
  const parent = node.parent;
  if (t.isPropertyAssignment(parent)) {
    // A key of OpenAPI `paths`.
    if (parent.name === node) return true;
    // A route list entry. Only the documentation tells it from the options of a request.
    const keys = parent.parent.properties.map((property) => property.name?.getText() ?? '');
    return parent.name.getText() === 'path' && keys.includes('method') &&
      keys.some((key) => /^(?:summary|description|operationId|tags|responses)$/.test(key));
  }
  if (t.isArrayLiteralExpression(parent) && parent.elements.length === 2 && parent.elements[1] === node &&
    /^(?:get|post|put|patch|delete|head|options)$/i.test(literalText(parent.elements[0]) ?? '') &&
    (literalText(node)?.startsWith('/') ?? false)) {
    const list = parent.parent;
    if (t.isArrayLiteralExpression(list)) {
      let receiver: ts.Node = list;
      while ((t.isParenthesizedExpression(receiver.parent) || t.isAsExpression(receiver.parent)) &&
        receiver.parent.expression === receiver) receiver = receiver.parent;
      const target = receiver.parent;
      const call = target.parent;
      if (t.isPropertyAccessExpression(target) && target.expression === receiver && target.name.text === 'map' &&
        t.isCallExpression(call) && call.expression === target && call.arguments.length === 1 &&
        t.isVariableDeclaration(call.parent) && call.parent.initializer === call) {
        const mapper = call.arguments[0]!;
        if (t.isArrowFunction(mapper) && !mapper.modifiers?.length && mapper.parameters.length === 1) {
          const parameter = mapper.parameters[0]!;
          const binding = parameter.name;
          let body = mapper.body;
          while (t.isParenthesizedExpression(body)) body = body.expression;
          if (t.isArrayBindingPattern(binding) && binding.elements.length === 2 &&
            !parameter.initializer && !parameter.dotDotDotToken && t.isObjectLiteralExpression(body) &&
            body.properties.length === 2) {
            return ['method', 'path'].every((key, index) => {
              const element = binding.elements[index]!;
              const property = body.properties.find((item) => item.name?.getText() === key);
              return t.isBindingElement(element) && !element.dotDotDotToken && !element.initializer &&
                t.isIdentifier(element.name) && property !== undefined &&
                ((t.isShorthandPropertyAssignment(property) && !property.objectAssignmentInitializer &&
                  property.name.text === element.name.text) ||
                  (t.isPropertyAssignment(property) && t.isIdentifier(property.initializer) &&
                    property.initializer.text === element.name.text));
            });
          }
        }
      }
    }
  }
  if (!t.isCallExpression(parent) || !(literalText(node)?.startsWith('/') ?? false)) return false;
  // OpenAPI helper: `route('get', '/api/v1/models', ...)`.
  if (callee(parent) === 'route' && parent.arguments[1] === node &&
    /^(?:get|post|put|patch|delete|head|options)$/i.test(literalText(parent.arguments[0]) ?? '')) {
    return true;
  }
  // `app.get('/v1/models', (req, res) => …)`. `http.get` with a callback takes a whole URL, not a path.
  const target = callee(parent) ?? '';
  const receiver = target.split('.')[0] ?? '';
  return parent.arguments[0] === node && !CLIENT_HTTP_CALLEE.test(receiver) &&
    /\.(?:get|post|put|patch|delete|head|options|all|use)$/.test(target) &&
    parent.arguments.slice(1).some((argument) => t.isArrowFunction(argument) || t.isFunctionExpression(argument));
}

/** The values that `node` reads a text against. */
function comparedWith(node: ts.Node): readonly ts.Expression[] {
  const t = getTs();
  if (t.isCaseClause(node)) return [node.expression];
  if (t.isBinaryExpression(node)) {
    const { kind } = node.operatorToken;
    const equality = kind >= t.SyntaxKind.EqualsEqualsToken && kind <= t.SyntaxKind.ExclamationEqualsEqualsToken;
    return equality ? [node.left, node.right] : [];
  }
  return t.isCallExpression(node) && /\.(?:includes|startsWith|endsWith|indexOf|split)$/.test(callee(node) ?? '')
    ? node.arguments.slice(0, 1)
    : [];
}

/** Resolve constant string expressions, including `+` concatenation and `const` identifiers. */
function evalString(node: ts.Node | undefined, seen = new Set<ts.Identifier>()): string | undefined {
  if (!node) return undefined;
  const direct = literalText(node);
  if (direct !== undefined) return direct;
  const t = getTs();
  if (t.isParenthesizedExpression(node) || t.isAsExpression(node) || t.isSatisfiesExpression(node) ||
    t.isNonNullExpression(node)) {
    return evalString(node.expression, seen);
  }
  if (t.isIdentifier(node)) {
    if (seen.has(node)) return undefined;
    seen.add(node);
    return evalString(constValue(node), seen);
  }
  if (t.isBinaryExpression(node) && node.operatorToken.kind === t.SyntaxKind.PlusToken) {
    const left = evalString(node.left, seen);
    const right = evalString(node.right, seen);
    return left !== undefined && right !== undefined ? `${left}${right}` : undefined;
  }
  if (t.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const part = evalString(span.expression, seen);
      if (part === undefined) return undefined;
      text += `${part}${span.literal.text}`;
    }
    return text;
  }
  return undefined;
}

/** Manual SSE client stream parser: `getReader()` + `TextDecoder` + `data:` line/prefix check. */
function sseStreamParser(scan: Scan): number[] {
  const t = getTs();
  const readerLines: number[] = [];
  let hasDecoder = false;
  let hasDataCheck = false;
  walkNodes(scan.source.ast, (node) => {
    const name = callee(node);
    if (name && /(?:^|\.)getReader$/.test(name)) readerLines.push(lineOf(node));
    if (name === 'TextDecoder' || name === 'TextDecoderStream') hasDecoder = true;
    const text = evalString(node) ?? stringText(node);
    if (text !== undefined && /^data:\s*$/i.test(text)) hasDataCheck = true;
    if (t.isRegularExpressionLiteral(node) && /\^data:/i.test(node.text)) hasDataCheck = true;
  });
  return readerLines.length > 0 && hasDecoder && hasDataCheck ? readerLines : [];
}

/** Reading `[DONE]` from a stream (or manually parsing SSE with `getReader` + `TextDecoder` + `data:`). */
const readsDone: Detector = (scan) => {
  const literalMatches = nodes((node) => comparedWith(node).some((value) =>
    DONE_RE.test(evalString(value) ?? '')))(scan);
  return literalMatches.length > 0 ? literalMatches : sseStreamParser(scan);
};

/** Resolve constant string expressions, or fall back to template/concatenation text with `?` for unknown holes. */
function resolveExprText(node: ts.Node | undefined, seen = new Set<ts.Identifier>()): string | undefined {
  if (!node) return undefined;
  const resolved = evalString(node, seen);
  if (resolved !== undefined) return resolved;
  const t = getTs();
  if (t.isParenthesizedExpression(node) || t.isAsExpression(node) || t.isSatisfiesExpression(node) ||
    t.isNonNullExpression(node)) {
    return resolveExprText(node.expression, seen);
  }
  if (t.isIdentifier(node)) {
    if (seen.has(node)) return undefined;
    seen.add(node);
    const init = constValue(node);
    return init ? resolveExprText(init, seen) : undefined;
  }
  if (t.isBinaryExpression(node) && node.operatorToken.kind === t.SyntaxKind.PlusToken) {
    const left = resolveExprText(node.left, seen);
    const right = resolveExprText(node.right, seen);
    return left !== undefined || right !== undefined ? `${left ?? '?'}${right ?? '?'}` : undefined;
  }
  if (t.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) =>
      `${resolveExprText(span.expression, seen) ?? '?'}${span.literal.text}`)].join('');
  }
  return stringText(node);
}

/** SQL text passed to a database query/execute/exec/prepare call or `sql` tagged template. */
function sqlCallText(node: ts.Node): string | undefined {
  const t = getTs();
  if (t.isTaggedTemplateExpression(node)) {
    const tag = t.isIdentifier(node.tag) ? node.tag.text : t.isPropertyAccessExpression(node.tag) ? node.tag.name.text : '';
    if (/^(?:sql|tx|db|raw)$/i.test(tag)) return resolveExprText(node.template);
    return undefined;
  }
  if (!t.isCallExpression(node)) return undefined;
  const target = callee(node) ?? '';
  if (!/(?:^|\.)(?:query|execute|exec|prepare|run|raw)$/.test(target)) return undefined;
  return resolveExprText(node.arguments[0]);
}

const sqlCalls = (pattern: RegExp): Detector => nodes((node) => pattern.test(sqlCallText(node) ?? ''));

/** Command text from shell/spawn/exec calls, including split argument arrays. */
function execCommandText(node: ts.Node): string | undefined {
  const t = getTs();
  if (t.isTaggedTemplateExpression(node)) {
    const tag = t.isIdentifier(node.tag) ? node.tag.text : '';
    return /^(?:\$|execa|zx)$/.test(tag) ? resolveExprText(node.template) : undefined;
  }
  if (!t.isCallExpression(node)) return undefined;
  const target = callee(node) ?? '';
  if (!/(?:^|\.)(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|execa|execaSync|\$)$/.test(target)) return undefined;
  const parts: string[] = [];
  for (const arg of node.arguments) {
    if (t.isArrayLiteralExpression(arg)) {
      for (const el of arg.elements) {
        const text = resolveExprText(el);
        if (text !== undefined) parts.push(text);
      }
    } else {
      const text = resolveExprText(arg);
      if (text !== undefined) parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/** Header name read or written in `headers.get`/`req.headers`/header-setter/header-map AST context. */
function headerContextName(node: ts.Node): string | undefined {
  const t = getTs();
  if (t.isCallExpression(node)) {
    const target = callee(node) ?? '';
    const isHeaderMethod = t.isPropertyAccessExpression(node.expression) &&
      /^(?:get|has|set|append)$/i.test(node.expression.name.text) &&
      /(?:^|\.)(?:headers?|h)$/i.test(node.expression.expression.getText());
    if (isHeaderMethod ||
      /\.(?:setHeader|getHeader|hasHeader|header)$/i.test(target) ||
      /(?:^|\.)(?:get|read|has)Header$/i.test(target)) {
      return resolveExprText(node.arguments[0]);
    }
    return undefined;
  }
  if (t.isElementAccessExpression(node) && /(?:^|\.)headers?$/i.test(node.expression.getText())) {
    return resolveExprText(node.argumentExpression);
  }
  if (t.isPropertyAssignment(node) && t.isObjectLiteralExpression(node.parent)) {
    const obj = node.parent;
    const isHeaderMap = (t.isPropertyAssignment(obj.parent) && /^headers$/i.test(obj.parent.name.getText())) ||
      (t.isNewExpression(obj.parent) && callee(obj.parent) === 'Headers') ||
      /headers?/i.test(holderName(obj));
    if (isHeaderMap) {
      if (t.isComputedPropertyName(node.name)) return resolveExprText(node.name.expression);
      return literalText(node.name) ?? (t.isIdentifier(node.name) ? node.name.text : undefined);
    }
    // Next.js `headers: [{ key: 'Content-Security-Policy', value: '...' }]`.
    if (node.name.getText() === 'key' && t.isArrayLiteralExpression(obj.parent)) {
      const outer = obj.parent;
      const isHeaderList = (t.isPropertyAssignment(outer.parent) && /^headers$/i.test(outer.parent.name.getText())) ||
        /headers?/i.test(holderName(outer));
      if (isHeaderList && obj.properties.some((prop) => t.isPropertyAssignment(prop) && prop.name.getText() === 'value')) {
        return resolveExprText(node.initializer);
      }
    }
    return undefined;
  }
  if (t.isArrayLiteralExpression(node) && node.elements.length === 2 && t.isArrayLiteralExpression(node.parent)) {
    const outer = node.parent;
    const isHeaderEntries = (t.isPropertyAssignment(outer.parent) && /^headers$/i.test(outer.parent.name.getText())) ||
      (t.isNewExpression(outer.parent) && callee(outer.parent) === 'Headers');
    return isHeaderEntries ? resolveExprText(node.elements[0]) : undefined;
  }
  return undefined;
}

const headerContext = (pattern: RegExp): Detector => nodes((node) => pattern.test(headerContextName(node) ?? ''));

const placeholderChecks = (pattern: RegExp): Detector =>
  nodes((node) => {
    const t = getTs();
    if (comparedWith(node).some((value) => pattern.test(resolveExprText(value) ?? ''))) return true;
    if (t.isCallExpression(node) && /\.(?:includes|has)$/.test(callee(node) ?? '') &&
      t.isPropertyAccessExpression(node.expression) && t.isArrayLiteralExpression(node.expression.expression)) {
      return node.expression.expression.elements.some((el) => pattern.test(resolveExprText(el) ?? ''));
    }
    return false;
  });

/** `fetch` and the calls of known HTTP clients, as `callee` writes them. */
const KNOWN_HTTP_CALL: readonly RegExp[] = [
  /^(?:(?:globalThis|window|self)\.)?fetch$/,
  /^(?:axios|got|ky|superagent|undici|request)(?:\.(?:get|post|put|patch|delete|head|options|request))?$/i,
  /^https?\.(?:get|request)$/i,
];

/** URL or endpoint text at a `fetch`/HTTP-client call site (excluding `declaresRoute` and route registrations). */
function httpCallUrlText(node: ts.Node): string | undefined {
  const t = getTs();
  if (t.isNewExpression(node)) {
    const target = callee(node) ?? '';
    return target === 'URL' || target === 'Request' ? resolveExprText(node.arguments?.[0]) : undefined;
  }
  if (!t.isCallExpression(node)) return undefined;
  const target = callee(node) ?? '';
  const receiver = target.split('.')[0] ?? '';
  const isFetchOrKnownClient = KNOWN_HTTP_CALL.some((pattern) => pattern.test(target));
  const isMethodHttpCall = !isFetchOrKnownClient && !CLIENT_HTTP_CALLEE.test(receiver) &&
    /\.(?:get|post|put|patch|delete|request|fetch)$/i.test(target) &&
    !node.arguments.slice(1).some((arg) => t.isArrowFunction(arg) || t.isFunctionExpression(arg));
  if (!isFetchOrKnownClient && !isMethodHttpCall) return undefined;
  const first = node.arguments[0];
  if (!first || declaresRoute(first)) return undefined;
  if (t.isObjectLiteralExpression(first)) {
    for (const prop of first.properties) {
      if (t.isPropertyAssignment(prop) && /^(?:url|path|endpoint|baseURL)$/i.test(prop.name.getText())) {
        const text = resolveExprText(prop.initializer);
        if (text !== undefined) return text;
      }
    }
    return undefined;
  }
  return resolveExprText(first);
}

const httpCalls = (pattern: RegExp): Detector => nodes((node) => pattern.test(httpCallUrlText(node) ?? ''));

// ── sessions ───────────────────────────────────────────────────────────────

const SESSION_STORE = 'createSqlSessionStore';
/** Core exports that sign, read or hand out sessions; all of them need the session store. */
const SESSION_MAKERS = new Set([
  'createSessionManager', 'createSessionCookie', 'signSessionToken', 'verifySessionToken', 'createOidcHandlers',
  'createLocalAuthHelpers', 'createLocalUserSession', 'createLocalSessionAuthenticator',
]);

const takesCore = (item: Imported, names: ReadonlySet<string>): boolean =>
  item.module.startsWith('@agent-fabric/core') && item.name !== undefined && names.has(item.name);

/** `createSessionManager({ … })` whose options visibly hold no store. */
const managersWithoutStore = nodes((node) => {
  const t = getTs();
  if (!t.isCallExpression(node) || callee(node)?.split('.').pop() !== 'createSessionManager') return false;
  const options = node.arguments[0];
  return options !== undefined && t.isObjectLiteralExpression(options) &&
    !options.properties.some((property) => t.isSpreadAssignment(property) || property.name?.getText() === 'store');
});

/** Sessions that do not live in core's SQL store: stateless ones, or a service that never takes the store. */
function sessionsWithoutStore(scan: Scan, hasStore: boolean): number[] {
  const stateless = managersWithoutStore(scan);
  if (stateless.length > 0 || hasStore) return stateless;
  return scan.imports.filter((item) => takesCore(item, SESSION_MAKERS)).map((item) => item.line);
}

const REVOKE_WORD = '(?:revo[kc]|deny_?list|black_?list|block_?list)';
const SESSION_REVOCATION_RE = new RegExp(`${REVOKE_WORD}\\w*session|session\\w*${REVOKE_WORD}`, 'i');
const REVOKED_LIST_RE = new RegExp(`(?=.*${REVOKE_WORD})(?=.*(?:session|token|jti))`, 'i');
/** A call that hands the revocation on, to core or to a store (own stores are found separately). */
const HANDS_ON_RE = /(?:^|\.)(?:revoke|revokeSubject|revokeLocalUserSession|destroy)$/;

function handsOn(body: ts.Node): boolean {
  let found = false;
  walkNodes(body, (node) => {
    found ||= HANDS_ON_RE.test(callee(node) ?? '');
  });
  return found;
}

/** Functions and classes that revoke sessions themselves, and own lists of revoked sessions or tokens. */
const ownRevocation = nodes((node) => {
  const t = getTs();
  if (!t.isClassDeclaration(node) && !t.isFunctionDeclaration(node) && !t.isMethodDeclaration(node) &&
    !t.isVariableDeclaration(node) && !t.isPropertyAssignment(node)) return false;
  const name = node.name?.getText() ?? '';
  // `onSessionRevoked` and the like only hear of a revocation.
  if (/^on[A-Z]/.test(name)) return false;
  if (t.isClassDeclaration(node)) return SESSION_REVOCATION_RE.test(name);
  if (t.isFunctionDeclaration(node) || t.isMethodDeclaration(node)) {
    return SESSION_REVOCATION_RE.test(name) && node.body !== undefined && !handsOn(node.body);
  }
  const value = node.initializer;
  if (value === undefined) return false;
  if (t.isArrowFunction(value) || t.isFunctionExpression(value)) return SESSION_REVOCATION_RE.test(name) && !handsOn(value.body);
  return t.isNewExpression(value) && /^(?:Map|Set)$/.test(callee(value) ?? '') && REVOKED_LIST_RE.test(name);
});

const STORE_NAME_RE = /session_?store\b/i;

/** Whether a node sits in something that says it is a session store, by name or type. */
function inSessionStore(node: ts.Node): boolean {
  const t = getTs();
  for (let current = node.parent; current; current = current.parent) {
    if (t.isClassLike(current) && current.heritageClauses?.some((clause) => STORE_NAME_RE.test(clause.getText()))) return true;
    if (t.isSatisfiesExpression(current) && STORE_NAME_RE.test(current.type.getText())) return true;
    if (t.isClassLike(current) || t.isFunctionLike(current) || t.isVariableDeclaration(current) || t.isPropertyAssignment(current)) {
      const typed = t.isFunctionLike(current) || t.isVariableDeclaration(current) ? current.type?.getText() ?? '' : '';
      if (STORE_NAME_RE.test(current.name?.getText() ?? '') || STORE_NAME_RE.test(typed)) return true;
    }
  }
  return false;
}

/** `revoke` or `destroy` of a session store that does the work itself instead of handing it to another store. */
const ownStoreMembers = nodes((node) => {
  const t = getTs();
  if (!t.isMethodDeclaration(node) && !t.isPropertyAssignment(node) && !t.isPropertyDeclaration(node)) return false;
  if (!/^(?:revoke|destroy)/.test(node.name.getText())) return false;
  const value = t.isMethodDeclaration(node) ? node : node.initializer;
  if (!value || !(t.isMethodDeclaration(value) || t.isArrowFunction(value) || t.isFunctionExpression(value))) return false;
  return value.body !== undefined && !handsOn(value.body) && inSessionStore(node);
});

/** True when a regex only blanks text: its matches are replaced by, or answered with, a redaction marker. */
function redactsText(regex: ts.Node): boolean {
  const t = getTs();
  const marker = (node?: ts.Node) => /redact|\*{3}|\[(?:hidden|masked|filtered)\]/i.test(node?.getText() ?? '');
  const redacts = (use: ts.Node): boolean => {
    let parent = use.parent;
    if (t.isCallExpression(parent) && parent.arguments[0] === use) {
      return /\.replace(?:All)?$/.test(callee(parent) ?? '') && marker(parent.arguments[1]);
    }
    if (!t.isPropertyAccessExpression(parent) || parent.name.text !== 'test') return false;
    // The call, then the `&&` / `||` chain it belongs to; a negated test does not count.
    let condition: ts.Node = parent.parent;
    for (parent = condition.parent; t.isBinaryExpression(parent) || t.isParenthesizedExpression(parent); parent = parent.parent) condition = parent;
    if (t.isIfStatement(parent)) return marker(parent.thenStatement);
    return t.isConditionalExpression(parent) && parent.condition === condition && marker(parent.whenTrue);
  };
  const declaration = regex.parent;
  if (!t.isVariableDeclaration(declaration)) return redacts(regex);
  const uses: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (t.isIdentifier(node) && node !== declaration.name && node.text === declaration.name.getText()) uses.push(node);
    t.forEachChild(node, visit);
  };
  visit(regex.getSourceFile());
  return uses.length > 0 && uses.every(redacts);
}

// ── evidence of own work ───────────────────────────────────────────────────

const SEARCH_KEY = String.raw`['"]?(?:q|query|search|filters?|term|keyword|sort)['"]?`;
const SEARCH_KEY_RE = new RegExp(String.raw`\.(?:set|append|delete|get)\(\s*(?=['"])${SEARCH_KEY}\s*[,)]|URLSearchParams\(\s*\{[^}]*?(?<=[{,]\s*)${SEARCH_KEY}\s*[:,}]`);
const SEARCH_KEY_NAME_RE = new RegExp(`^${SEARCH_KEY}$`);
const CURRENT_PARAMS_RE = /URLSearchParams\([^)]*(?:searchParams|location\.search)/i;
const WRITES_URL_RE = /\b(?:router|history)\??\.(?:push|replace|pushState|replaceState)\s*\(|\b(?:setSearchParams|navigate)\s*\(|location\.search\s*=(?!=)/;

/**
 * The function changes URL parameters, and each changed key is a string literal
 * that is not a search key: `delete('page')`, not `set(k, v)`.
 */
function changesOnlyFixedParams(scope: ts.Node): boolean {
  const t = getTs();
  const isParams = (node: ts.Node): boolean => t.isNewExpression(node) && callee(node) === 'URLSearchParams';
  const names = new Set<string>();
  walkNodes(scope, (node) => {
    if (t.isVariableDeclaration(node) && node.initializer && isParams(node.initializer)) names.add(node.name.getText());
    if (t.isBinaryExpression(node) && node.operatorToken.kind === t.SyntaxKind.EqualsToken && isParams(node.right)) names.add(node.left.getText());
  });
  const keys: (ts.Expression | undefined)[] = [];
  walkNodes(scope, (node) => {
    if (!t.isCallExpression(node) || !t.isPropertyAccessExpression(node.expression)) return;
    const { expression: target, name } = node.expression;
    if (!/^(?:set|append|delete)$/.test(name.text)) return;
    if (names.has(target.getText()) || isParams(target) || /(?:^|\.)searchParams$/.test(target.getText())) keys.push(node.arguments[0]);
  });
  return keys.length > 0 && keys.every((key) => key !== undefined && t.isStringLiteralLike(key) && !SEARCH_KEY_NAME_RE.test(key.text));
}

/** Code that claims or runs stored tasks, as opposed to a timer or a poll. */
const TASK_WORK_RES: readonly RegExp[] = [
  /\b(?:run|process|execute|claim|dequeue|lease|work|drain)(?:Next|Pending|Due|Queued|Scheduled|Stored)*(?:Jobs?|Tasks?)(?:Queue|Batch)?\s*\(/i,
  /(?:job|task|queue)s?\??\.(?:claim|dequeue|lease|process|run|work|drain)(?:Next|Pending|Due)?\s*\(/i,
  /\bclaim(?:Next)?\s*\(/,
  /\bSKIP\s+LOCKED\b/i,
  /\bUPDATE\s+\w*(?:jobs|tasks|job_queue|task_queue)\s+SET\b/i,
  /\bFROM\s+\w*(?:jobs|tasks|job_queue|task_queue)\s+WHERE\b[\s\S]*\b(?:status|state|run_at|scheduled|due|locked)/i,
  /\bfor\s*(?:await\s*)?\(\s*(?:const|let)\s+(?:job|task)\s+of\b/,
];

/** `setInterval` whose callback, with the functions of the file that it calls, works on stored tasks. */
const taskLoops: Detector = (scan) => {
  const t = getTs();
  const functions = new Map<string, ts.Node>();
  walkNodes(scan.source.ast, (node) => {
    if ((t.isFunctionDeclaration(node) || t.isMethodDeclaration(node)) && node.name) functions.set(node.name.getText(), node);
    if ((t.isVariableDeclaration(node) || t.isPropertyDeclaration(node)) && node.initializer &&
      (t.isArrowFunction(node.initializer) || t.isFunctionExpression(node.initializer))) {
      functions.set(node.name.getText(), node.initializer);
    }
  });
  return nodes((node) => {
    if (!t.isCallExpression(node) || !/^(?:(?:globalThis|window|self)\.)?setInterval$/.test(callee(node) ?? '')) return false;
    const pending: ts.Node[] = node.arguments.slice(0, 1);
    const seen = new Set<ts.Node>(pending);
    for (const body of pending) {
      if (TASK_WORK_RES.some((pattern) => pattern.test(body.getText()))) return true;
      walkNodes(body, (child) => {
        // A function of this file, called or passed on by name or through `this`.
        const name = t.isIdentifier(child) ? child.text
          : t.isPropertyAccessExpression(child) && child.expression.kind === t.SyntaxKind.ThisKeyword ? child.name.text : '';
        const next = functions.get(name);
        if (next && !seen.has(next)) {
          seen.add(next);
          pending.push(next);
        }
      });
    }
    return false;
  })(scan);
};

const AUDIT_TARGET_RE = /audit[_-]?(?:logs?|events?|trail|entry|entries|records?|table)\b|^(?:\w+\.)?['"]?audit['"]?$/i;

/** `.insert()` of audit rows: into an audit table, or of rows that name an actor and an action. */
function insertsAuditRows(node: ts.Node): boolean {
  const t = getTs();
  if (!t.isCallExpression(node) || !t.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'insert') return false;
  const target = node.arguments[0];
  if (AUDIT_TARGET_RE.test(node.expression.expression.getText()) || (target && AUDIT_TARGET_RE.test(target.getText()))) return true;
  const values = t.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'values' &&
    t.isCallExpression(node.parent.parent) ? node.parent.parent.arguments[0] : undefined;
  const isAuditRow = (row: ts.Node | undefined): boolean => {
    if (!row || !t.isObjectLiteralExpression(row)) return false;
    const keys = row.properties.map((property) => property.name?.getText() ?? '');
    return keys.includes('action') && keys.some((key) => /^(?:actor\w*|userId|user_id|subject)$/.test(key));
  };
  return [target, values].some((value) => {
    if (!value) return false;
    return t.isArrayLiteralExpression(value) ? value.elements.some(isAuditRow) : isAuditRow(value);
  });
}

/**
 * A table definition, an SQL statement or a query builder call on the table `name`.
 * With `migrationSql: false`, SQL strings in a migration file are not reported.
 */
function usesTable(name: string, { migrationSql = true } = {}): Detector {
  const table = String.raw`(?:["\x60]?\w+["\x60]?\.)?["\x60]?${name}\b`;
  const statement = new RegExp(
    String.raw`\b(?:(?:CREATE(?:\s+TEMP(?:ORARY)?)?\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|INSERT\s+INTO|DELETE\s+FROM)\s+${table}|UPDATE\s+${table}["\x60]?\s+SET\b|SELECT\b[\s\S]*?\b(?:FROM|JOIN)\s+${table})`, 'i');
  // A fragment that a query is put together from.
  const clause = new RegExp(String.raw`^\s*(?:FROM|JOIN|INTO)\s+${table}`);
  const builderCall = (node: ts.Node): boolean =>
    getTs().isCallExpression(node) && /(?:^|\.)(?:pgTable|sqliteTable|mysqlTable|createTable|table|from|into|knex)$/.test(callee(node) ?? '') &&
    resolveExprText(node.arguments[0]) === name;
  const sqlString = (node: ts.Node): boolean => {
    const text = getTs().isTemplateExpression(node) ? resolveExprText(node) : stringText(node);
    return text !== undefined && (statement.test(text) || clause.test(text));
  };
  const builderCalls = nodes(builderCall);
  const all = nodes((node) => builderCall(node) || sqlString(node));
  return (scan) => (!migrationSql && MIGRATION_PATH_RE.test(scan.source.file) ? builderCalls : all)(scan);
}

const ID_COLUMN_RE = /(?:^|\.)(?:id|[a-z0-9_]+_id|[a-z][a-zA-Z0-9]*Id)$/;

function isSqlTaggedTemplate(node: ts.Node): node is ts.TemplateExpression {
  const t = getTs();
  if (!t.isTemplateExpression(node) || !t.isTaggedTemplateExpression(node.parent)) return false;
  const tag = node.parent.tag;
  const name = t.isIdentifier(tag) ? tag.text : t.isPropertyAccessExpression(tag) ? tag.name.text : '';
  return name === 'sql';
}

function trailingSqlOperand(before: string): string {
  const s = before.trimEnd();
  if (!s) return '';
  if (s.endsWith(')')) {
    let depth = 0;
    let inQuote = false;
    let i = s.length - 1;
    for (; i >= 0; i--) {
      const ch = s[i]!;
      if (ch === '\'' && s[i - 1] !== '\\') inQuote = !inQuote;
      else if (inQuote) continue;
      else if (ch === ')') depth++;
      else if (ch === '(' && --depth === 0) break;
    }
    if (depth !== 0) return '';
    let start = i;
    while (start > 0 && /\s/.test(s[start - 1]!)) start--;
    while (start > 0 && /[a-zA-Z0-9_.]/.test(s[start - 1]!)) start--;
    return s.slice(start);
  }
  const match = /([a-zA-Z0-9_.:]+)$/.exec(s);
  return match ? match[1]! : '';
}

function unwrapFirstArg(callBody: string): string {
  let depth = 0;
  for (let i = 0; i < callBody.length; i++) {
    const ch = callBody[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) return callBody.slice(0, i).trim();
  }
  return callBody.trim();
}

function isIdCastToText(operand: string, holes: readonly string[]): boolean {
  let expr = operand.trim();
  while (expr) {
    const fn = /^(?:lower|replace|b?trim)\s*\(([\s\S]*)\)$/i.exec(expr);
    if (!fn) break;
    expr = unwrapFirstArg(fn[1]!);
  }
  const castMatch =
    /^cast\s*\(\s*([\s\S]+?)\s+as\s+text\s*\)$/i.exec(expr) ??
    /^([\s\S]+?)\s*::\s*text$/i.exec(expr);
  if (!castMatch) return false;
  const target = castMatch[1]!.trim();
  const holeMatch = /^__HOLE_(\d+)__$/.exec(target);
  const col = holeMatch ? (holes[Number(holeMatch[1])] ?? '') : target;
  return ID_COLUMN_RE.test(col.trim());
}

function isPlusConcat(node: ts.Node | undefined): node is ts.BinaryExpression {
  if (!node) return false;
  const t = getTs();
  return t.isBinaryExpression(node) && node.operatorToken.kind === t.SyntaxKind.PlusToken;
}

/** Stands for a value that the code puts into SQL text, so that it differs from a `?` written there. */
const HOLE = '\0';
const SQL_LITERAL = String.raw`'(?:[^'${HOLE}]|'')*'`;
const CONSTANT_LIKE_RE = new RegExp(
  String.raw`\b(?:I?LIKE)\s+(?:(?:lower|upper)\s*\(\s*${SQL_LITERAL}\s*\)|${SQL_LITERAL}(?!'|\s*\|\|))`, 'gi');

/** A LIKE whose pattern is a constant written in the SQL filters no text that a user gives. */
const dropConstantLikes = (sql: string): string => sql.replace(CONSTANT_LIKE_RE, "= ''").replaceAll(HOLE, '?');

const holedText = (node: ts.Node): string | undefined => stringText(node, HOLE);

function concatStringText(node: ts.Node): string | undefined {
  if (!isPlusConcat(node) || isPlusConcat(node.parent)) return undefined;
  let hasLiteral = false;
  const parts: string[] = [];
  const collect = (expr: ts.Node): void => {
    if (isPlusConcat(expr)) {
      collect(expr.left);
      collect(expr.right);
      return;
    }
    const text = holedText(expr);
    if (text !== undefined) {
      hasLiteral = true;
      parts.push(text);
    } else {
      parts.push(HOLE);
    }
  };
  collect(node);
  return hasLiteral ? parts.join('') : undefined;
}

function hasSqlLikeContext(text: string, pattern: RegExp): boolean {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  for (const match of text.matchAll(re)) {
    const offset = match.index ?? 0;
    const likeRel = match[0].search(/\b(?:I?LIKE)\b/i);
    if (likeRel < 0) continue;
    const before = text.slice(0, offset + likeRel);
    const operand = trailingSqlOperand(before);
    if (!operand) continue;
    const prefix = before.trimEnd().slice(0, -operand.length).trimEnd();
    if (/\b(?:WHERE|AND|OR)(?:\s*\(\s*)*$/i.test(prefix)) return true;
  }
  return false;
}

/** Match LIKE/ILIKE text filters inside SQL (`sql` tags or WHERE/AND/OR clauses), ignoring bound id-prefix lookups. */
function likeTextFilters(pattern: RegExp): Detector {
  return nodes((node) => {
    if (isSqlTaggedTemplate(node)) {
      const holes = node.templateSpans.map((span) => span.expression.getText());
      const marked = [node.head.text, ...node.templateSpans.map((span, i) => `__HOLE_${i}__${span.literal.text}`)].join('');
      const sanitized = marked.replace(/\b(?:I?LIKE)(\s+__HOLE_\d+__)(?=\s|$|[);,])/gi, (full, rhs, offset: number) => {
        const operand = trailingSqlOperand(marked.slice(0, offset));
        return isIdCastToText(operand, holes) ? '=' : full;
      }).replace(/__HOLE_\d+__/g, HOLE);
      return pattern.test(dropConstantLikes(sanitized));
    }
    const concat = concatStringText(node);
    if (concat !== undefined) return hasSqlLikeContext(dropConstantLikes(concat), pattern);
    if (isPlusConcat(node.parent)) return false;
    const text = holedText(node);
    return text !== undefined && hasSqlLikeContext(dropConstantLikes(text), pattern);
  });
}

const READS_AUTH_HEADER_RE =
  /(?:^|[^\w])(?:headers?\s*(?:\?\.)?\s*\.\s*authorization\b|headers?\s*(?:\?\.)?\s*\[\s*['"]authorization['"]\s*\]|(?:headers?|req|request|h)\s*(?:\?\.)?\s*\.(?:get|has|header|getHeader|hasHeader)\s*\(\s*['"]authorization['"]\s*\)|(?:\(\s*(?:await\s+)?headers?\s*\(\s*\)\s*\)|(?:await\s+)?headers?\s*\(\s*\))\s*(?:\?\.)?\s*\.(?:get|has|header|getHeader|hasHeader)\s*\(\s*['"]authorization['"]\s*\)|(?:get|read|has)Header\s*\([^)]*['"]authorization['"]\s*\))/i;

function isBearerCheckNode(node: ts.Node): boolean {
  if (!/^Bearer\s*$/.test(stringText(node) ?? '')) return false;
  const t = getTs();
  const parent = node.parent;
  if (!parent) return false;
  if (t.isCallExpression(parent) && parent.arguments[0] === node) {
    return /\.(?:startsWith|split|replace|includes|indexOf|match)$/.test(callee(parent) ?? '');
  }
  if (t.isBinaryExpression(parent)) {
    const op = parent.operatorToken.kind;
    return op === t.SyntaxKind.EqualsEqualsToken ||
      op === t.SyntaxKind.EqualsEqualsEqualsToken ||
      op === t.SyntaxKind.ExclamationEqualsToken ||
      op === t.SyntaxKind.ExclamationEqualsEqualsToken;
  }
  return false;
}

const DB_ERROR_CONTEXT_RE =
  /\b(?:SQLITE_(?:CONSTRAINT|BUSY|ERROR)|23505|23503|23502|22P02|duplicate key value violates unique constraint|DatabaseError|SqliteError|PostgresError|databaseErrorCode)\b|(?:^|\.)(?:db|pool|client|stmt|sqlite)\s*\.\s*(?:query|execute|run|get|all|insert|update|delete|prepare)\b|\bsql\s*`/i;

function isResponseCall(node: ts.Node): node is ts.CallExpression | ts.NewExpression {
  const target = callee(node) ?? '';
  return /^(?:Next)?Response\.json$/.test(target) ||
    (getTs().isNewExpression(node) && target === 'Response') ||
    /\.(?:json|send|end)$/.test(target);
}

function exposesDbErrorDetail(node: ts.Node): boolean {
  if (!isResponseCall(node)) return false;
  const t = getTs();
  let leaks = false;
  for (const arg of node.arguments ?? []) {
    walkNodes(arg, (child) => {
      if (t.isPropertyAccessExpression(child) &&
        /^(?:message|detail)$/.test(child.name.text) &&
        /(?:err|error|cause|dbErr|pgErr)|^e$/i.test(child.expression.getText())) {
        leaks = true;
      }
    });
  }
  return leaks && DB_ERROR_CONTEXT_RE.test(surroundingFunction(node) || node.getSourceFile().text);
}

const SEARCH_VALUE_RE =
  /\b(?:search\w*|query\w*|searchTerm|searchQuery|filter\w*|keyword\w*|inputValue|debounced\w*|onSearch|runSearch|fetchSearch|doSearch)\b|(?:\.|target\.)value\b/i;
const SEARCH_EFFECT_DEP_RE = /\b(?:search\w*|query\w*|q|term|keyword\w*|filter\w*|input\w*)\b/i;

/** A callback that only clicks, focuses or scrolls to an element: no search runs. */
function onlyActsOnElement(callback: ts.Node): boolean {
  const t = getTs();
  let acts = false;
  let other = false;
  walkNodes(callback, (child) => {
    if (!t.isCallExpression(child)) return;
    const name = t.isPropertyAccessExpression(child.expression) ? child.expression.name.text : '';
    if (/^(?:click|focus|blur|scrollIntoView)$/.test(name)) acts = true;
    else if (!/^(?:getElementById|querySelector)$/.test(name)) other = true;
  });
  return acts && !other;
}

function isDebouncedSearchTimeout(node: ts.Node): boolean {
  const t = getTs();
  if (!t.isCallExpression(node) || !/^(?:window\.|globalThis\.)?setTimeout$/.test(callee(node) ?? '')) return false;
  const [cb, delay] = node.arguments;
  if (!cb || !delay) return false;
  if (t.isNumericLiteral(delay) && Number(delay.text) <= 0) return false;
  if (t.isPrefixUnaryExpression(delay)) return false;
  if (!/search|query|filter|keyword/i.test(surroundingFunction(node))) return false;
  if (onlyActsOnElement(cb)) return false;
  if (SEARCH_VALUE_RE.test(cb.getText())) return true;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (t.isCallExpression(cur) && /^(?:React\.)?useEffect$/.test(callee(cur) ?? '')) {
      const deps = cur.arguments[1];
      if (deps && SEARCH_EFFECT_DEP_RE.test(deps.getText())) return true;
    }
    if (t.isFunctionLike(cur)) {
      const name = functionLikeName(cur);
      if (/^(?:on|handle)(?:Search|Query|Filter|Input)?Change$|^onSearch$/i.test(name)) return true;
      if (name) break;
    }
  }
  return false;
}

const NON_CALLER_SCOPES_RE =
  /\b(?:selected|available|all|default|supported|known|checked|visible|active|enabled)Scopes?\b|\b(?:cols|columns|fields|headers|keys|tables)\b/i;
const SCOPE_DECISION_RE =
  /\bthrow\b|\b(?:401|403)\b|\b(?:Forbidden|Unauthorized|insufficient_scope|denied|access[_ ]denied|not[_ ]allowed|McpError)\b|isError\s*:\s*true|\b(?:next|deny|reject|refuse|abort)\s*\(/i;

function isCustomScopeCheck(node: ts.Node): boolean {
  const t = getTs();
  if (!t.isCallExpression(node) || !/\.(?:includes|has)$/.test(callee(node) ?? '')) return false;
  if (!/scope/i.test(node.getText())) return false;
  const around = surroundingFunction(node);
  if (!/(?:mcp|tool)/i.test(around)) return false;
  if (t.isPropertyAccessExpression(node.expression) && NON_CALLER_SCOPES_RE.test(node.expression.expression.getText())) {
    return false;
  }
  const arg = node.arguments[0];
  const argText = arg ? (stringText(arg) ?? arg.getText()) : '';
  if (/_json\b|_schema\b|_col\b|_column\b/i.test(argText)) return false;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (t.isConditionalExpression(cur) && !SCOPE_DECISION_RE.test(cur.getText())) return false;
    if (t.isIfStatement(cur) || t.isConditionalExpression(cur) || t.isReturnStatement(cur)) {
      if (SCOPE_DECISION_RE.test(cur.getText())) return true;
    }
    if (t.isFunctionLike(cur) && functionLikeName(cur)) break;
  }
  return SCOPE_DECISION_RE.test(around);
}

const TIMER_TYPE_RE = /^(?:ReturnType<\s*typeof\s+(?:setTimeout|setInterval)\s*>|NodeJS\.(?:Timeout|Timer))$/;

/** A `Map` whose values are timer handles, such as pending debounced writes. */
function isTimerMap(node: ts.NewExpression): boolean {
  const t = getTs();
  let args = node.typeArguments;
  const parent = node.parent;
  if (!args && (t.isVariableDeclaration(parent) || t.isPropertyDeclaration(parent)) &&
    parent.type && t.isTypeReferenceNode(parent.type)) args = parent.type.typeArguments;
  return TIMER_TYPE_RE.test(args?.[1]?.getText() ?? '');
}

const GROUP_COLLECTION_RE = /(?:^|\.)groups$/i;
const ROLE_CONTEXT_RE =
  /\brole\b|\broles\b|['"`](?:admin|editor|viewer|operator|owner|member|user)['"`]/i;

/** The names under which a file imports these exports from `@agent-fabric/core`, as `callee` writes them. */
function coreImportNames(ast: ts.SourceFile, exported: readonly string[]): Set<string> {
  const t = getTs();
  const names = new Set<string>();
  for (const statement of ast.statements) {
    if (!t.isImportDeclaration(statement) || !/^@agent-fabric\/core(?:\/|$)/.test(stringText(statement.moduleSpecifier) ?? '')) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    if (t.isNamespaceImport(bindings)) for (const name of exported) names.add(`${bindings.name.text}.${name}`);
    else for (const item of bindings.elements) {
      if (exported.includes((item.propertyName ?? item.name).text)) names.add(item.name.text);
    }
  }
  return names;
}

/** True when the value goes into the groups argument of `mapRoles` from `@agent-fabric/core`. */
function feedsCoreMapRoles(node: ts.Node): boolean {
  const t = getTs();
  const names = coreImportNames(node.getSourceFile(), ['mapRoles']);
  for (let cur = node; cur.parent && !t.isFunctionLike(cur.parent); cur = cur.parent) {
    const parent = cur.parent;
    if (t.isCallExpression(parent) && parent.arguments[0] === cur && names.has(callee(parent) ?? '')) return true;
  }
  return false;
}

function isAdHocGroupToRoleMapping(node: ts.Node): boolean {
  const t = getTs();
  if (t.isForOfStatement(node)) {
    return GROUP_COLLECTION_RE.test(node.expression.getText()) && ROLE_CONTEXT_RE.test(node.statement.getText());
  }
  if (!t.isCallExpression(node) || !t.isPropertyAccessExpression(node.expression)) return false;
  const method = node.expression.name.text;
  if (!/^(?:map|flatMap|reduce|includes|some)$/.test(method)) return false;
  if (!GROUP_COLLECTION_RE.test(node.expression.expression.getText())) return false;
  if (ROLE_CONTEXT_RE.test(node.getText())) return true;
  if (/^(?:map|flatMap)$/.test(method) && feedsCoreMapRoles(node)) return false;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (t.isIfStatement(cur) || t.isConditionalExpression(cur) || t.isReturnStatement(cur) || t.isVariableDeclaration(cur)) {
      if (ROLE_CONTEXT_RE.test(cur.getText())) return true;
    }
    if (t.isFunctionLike(cur) && functionLikeName(cur)) break;
  }
  return false;
}

const TSVECTOR_SQL_FN_RE = /\b(?:to_tsvector|plainto_tsquery|websearch_to_tsquery|phraseto_tsquery|to_tsquery)\s*\(/i;
const TSVECTOR_SQL_DDL_RE =
  /\b(?:CREATE(?:\s+TEMP(?:ORARY)?)?\s+TABLE|ALTER\s+TABLE|ADD(?:\s+COLUMN)?|CREATE(?:\s+UNIQUE)?\s+INDEX|USING\s+GIN|GENERATED\s+ALWAYS\s+AS)\b[\s\S]*\b(?:tsvector|gin_trgm_ops)\b|::\s*tsvector\b|\bCAST\s*\([^)]+\s+AS\s+tsvector\b/i;
const TSVECTOR_IDENT_RE = /\b(?:tsvector|to_tsvector|to_tsquery|plainto_tsquery|phraseto_tsquery|websearch_to_tsquery|gin_trgm_ops)\b/i;

function isTsvectorSqlOrSchema(node: ts.Node): boolean {
  const t = getTs();
  if (t.isCallExpression(node)) {
    const name = callee(node) ?? '';
    return /(?:^|\.)tsvector$/i.test(name);
  }
  if (isSqlTaggedTemplate(node)) {
    return TSVECTOR_IDENT_RE.test(stringText(node) ?? '');
  }
  const text = concatStringText(node) ?? (isPlusConcat(node.parent) ? undefined : stringText(node));
  if (text === undefined) return false;
  if (TSVECTOR_SQL_FN_RE.test(text) || TSVECTOR_SQL_DDL_RE.test(text)) return true;
  return /^\s*tsvector\s*$/i.test(text) && /(?:customType|dataType)/i.test(surroundingFunction(node));
}

function isBootstrapConfigFileIo(node: ts.Node): boolean {
  const t = getTs();
  if (!t.isCallExpression(node)) return false;
  const call = callee(node) ?? '';
  if (!/(?:^|\.)(?:readFile|writeFile)(?:Sync)?$/.test(call)) return false;
  if (!/(?:bootstrap|infra).*config/i.test(surroundingFunction(node))) return false;
  const pathText = node.arguments[0]?.getText() ?? '';
  const holder = holderName(node);
  const dataText = /writeFile/.test(call) ? (node.arguments[1]?.getText() ?? '') : '';
  if (/\b(?:ca|cert|certificate|pem|key|tls|ssl|privkey|pubkey)\b|\.(?:pem|crt|cer|key|der|p12)\b/i.test(pathText)) {
    return false;
  }
  if (/^(?:ca|cert|certificate|key|pem|privateKey|publicKey)$/i.test(holder)) return false;
  return /(?:bootstrap|settings|config|\.json\b)/i.test(pathText) ||
    /(?:bootstrap|settings|config)/i.test(holder) ||
    /(?:bootstrap|settings|config)/i.test(dataText);
}

const BOOTSTRAP_PATH_TAKERS = ['resolveBootstrapPath', 'loadBootstrapConfig'];

/** What core's bootstrap functions receive: their arguments and the `const` values those name. */
function handedToCoreBootstrap(ast: ts.SourceFile): Set<ts.Node> {
  const t = getTs();
  const names = coreImportNames(ast, BOOTSTRAP_PATH_TAKERS);
  const handed = new Set<ts.Node>();
  const follow = (node: ts.Node): void => {
    if (handed.has(node)) return;
    handed.add(node);
    if (t.isIdentifier(node)) {
      const value = constValue(node);
      if (value) follow(value);
    } else if (t.isPropertyAssignment(node)) {
      // The key is not a use of a `const` with the same name.
      follow(node.initializer);
    } else if (t.isPropertyAccessExpression(node)) {
      follow(node.expression);
    } else {
      node.forEachChild(follow);
    }
  };
  walkNodes(ast, (node) => {
    if (t.isCallExpression(node) && names.has(callee(node) ?? '')) node.arguments.forEach(follow);
  });
  return handed;
}

/** A saved-settings file name that the service does not hand to core as the legacy bootstrap path. */
const ownSettingsFiles: Detector = (scan) => {
  const handed = handedToCoreBootstrap(scan.source.ast);
  return nodes((node) => !handed.has(node) && /\b(?:bootstrap|settings)\.json\b/i.test(stringText(node) ?? ''))(scan);
};

function hasDispatchAction(node: ts.Node): boolean {
  const t = getTs();
  let found = false;
  walkNodes(node, (child) => {
    if (t.isCallExpression(child) || t.isNewExpression(child) || t.isAwaitExpression(child)) found = true;
  });
  return found;
}

function isPathnameDispatch(node: ts.Node): boolean {
  const t = getTs();
  if (!/(?:^|\/)(?:app\/.*\/route|pages\/api\/.*|server|router)\.[cm]?[jt]sx?$/.test(node.getSourceFile().fileName)) {
    return false;
  }
  if (!t.isBinaryExpression(node)) return false;
  const op = node.operatorToken.kind;
  if (
    op !== t.SyntaxKind.EqualsEqualsEqualsToken &&
    op !== t.SyntaxKind.ExclamationEqualsEqualsToken &&
    op !== t.SyntaxKind.EqualsEqualsToken &&
    op !== t.SyntaxKind.ExclamationEqualsToken
  ) return false;
  if (!/(?:pathname|url\.pathname)/.test(node.left.getText())) return false;
  let current: ts.Node = node;
  while (current.parent) {
    const parent = current.parent;
    if (t.isParenthesizedExpression(parent) ||
      (t.isPrefixUnaryExpression(parent) && parent.operator === t.SyntaxKind.ExclamationToken) ||
      (t.isBinaryExpression(parent) &&
        (parent.operatorToken.kind === t.SyntaxKind.AmpersandAmpersandToken ||
          parent.operatorToken.kind === t.SyntaxKind.BarBarToken))) {
      current = parent;
      continue;
    }
    if (t.isIfStatement(parent) && parent.expression === current) return true;
    if (t.isConditionalExpression(parent) && parent.condition === current) {
      return hasDispatchAction(parent.whenTrue) || hasDispatchAction(parent.whenFalse);
    }
    return false;
  }
  return false;
}

/** What a `replaces` text means in the source. A text that looks like a package name needs no row. */
const PII_PLACEHOLDER_RE = /\[[A-Z][A-Z0-9_-]{1,24}\]|<[A-Z][A-Z0-9_-]{1,24}>|\*{3,}|\bredacted\b/i;
const PII_LABEL_RE =
  /e[-_]?mail|phone|telephone|\btel\b|mobile|ssn|social[-_]?security|(?:credit|debit|payment|bank)[-_]?(?:card|pan)|card[-_]?num|\bcc[-_]?num|\bipv?[46]\b|ip[-_]?addr|(?:person|full|first|last|given|family|sur)[-_]?name|(?:postal|street|home|mailing|billing|shipping)[-_]?address|(?:postal|zip)[-_]?code/i;
const PII_TAG_RE =
  /(?:\[|<)(?:E[-_]?MAIL|PHONE|MOBILE|SSN|SOCIAL[-_]?SECURITY|CARD|CREDIT[-_]?CARD|IP|IP[-_]?ADDRESS|NAME|PERSON|ADDRESS|POSTAL[-_]?ADDRESS)(?:[-_]\d+)?(?:\]|>)/i;
const PII_EMAIL_PATTERN_RE = /@(?:\[|\\[Swd.]|[a-z0-9])/i;
const PII_PHONE_PATTERN_RE = /(?:\\d|\[0-9\])\{3\}.*(?:\\d|\[0-9\])\{3,4\}.*(?:\\d|\[0-9\])\{4\}/;
const PII_SSN_PATTERN_RE = /(?:\\d|\[0-9\])\{3\}[^a-z0-9]*(?:\\d|\[0-9\])\{2\}[^a-z0-9]*(?:\\d|\[0-9\])\{4\}/;
const PII_CARD_PATTERN_RE =
  /(?:\\d|\[0-9\])\{4\}.*(?:\{3\}|(?:\\d|\[0-9\])\{4\}.*(?:\\d|\[0-9\])\{4\}).*(?:\\d|\[0-9\])\{4\}|(?:\\d|\[0-9\])\{13,19\}/;
const PII_IP_PATTERN_RE =
  /(?:\\d|\[0-9\]|25\[0-5\]).*\\..*\{3\}|(?:\\d|\[0-9\])\{1,3\}\\\.(?:\\d|\[0-9\])\{1,3\}\\\.(?:\\d|\[0-9\])\{1,3\}|\[0-9a-f(?:A-F)?\].*:.*\{2,7\}/i;

function isPersonalDataPattern(patternText: string, replacementText: string, fnName: string): boolean {
  if (PII_LABEL_RE.test(patternText) || PII_LABEL_RE.test(fnName) || PII_TAG_RE.test(replacementText)) return true;
  if (!/https?:|:\//i.test(patternText) && PII_EMAIL_PATTERN_RE.test(patternText)) return true;
  return (
    PII_PHONE_PATTERN_RE.test(patternText) ||
    PII_SSN_PATTERN_RE.test(patternText) ||
    PII_CARD_PATTERN_RE.test(patternText) ||
    PII_IP_PATTERN_RE.test(patternText)
  );
}

/** Reports `.replace` / `.replaceAll` calls that redact personal data with a placeholder. */
function isCustomPiiRedactor(node: ts.Node): boolean {
  const t = getTs();
  if (!t.isCallExpression(node) || !/\.replace(?:All)?$/.test(callee(node) ?? '')) return false;
  const surrounding = surroundingFunction(node);
  if (!/(?:pii|redact|scrub)/i.test(surrounding)) return false;
  const pattern = node.arguments[0];
  const replacement = node.arguments[1];
  if (!pattern || !replacement) return false;
  const replacementText = literalText(replacement) ?? replacement.getText();
  if (!PII_PLACEHOLDER_RE.test(replacementText)) return false;
  const fnName = surrounding.split(/\s+/, 1)[0] ?? '';
  return isPersonalDataPattern(pattern.getText(), replacementText, fnName);
}

const RUNNER_CONTEXT = 'ModelSlotRunnerContext';

/** The local names under which the file imports the context type of core's runner. */
function runnerContextNames(ast: ts.SourceFile): Set<string> {
  const t = getTs();
  return new Set(ast.statements.flatMap((statement) => {
    if (!t.isImportDeclaration(statement) || !FABRIC_MODULE_RE.test(literalText(statement.moduleSpecifier) ?? '')) return [];
    const named = statement.importClause?.namedBindings;
    if (!named || !t.isNamedImports(named)) return [];
    return named.elements.filter((item) => (item.propertyName ?? item.name).text === RUNNER_CONTEXT).map((item) => item.name.text);
  }));
}

/** A function that only puts together the context that core's `ModelSlotRunner` takes. */
function buildsRunnerContext(node: ts.Node): boolean {
  const t = getTs();
  if (!t.isFunctionLike(node)) return false;
  const names = runnerContextNames(node.getSourceFile());
  const isContext = (type: ts.TypeNode | undefined): boolean => !!type && names.has(type.getText());
  const returned = returnedBy(node);
  const builds = returned.length > 0 && returned.every((value) => {
    let object = value;
    let typed = isContext(node.type);
    while (t.isParenthesizedExpression(object) || t.isSatisfiesExpression(object) || t.isAsExpression(object)) {
      if (!t.isParenthesizedExpression(object)) typed ||= isContext(object.type);
      object = object.expression;
    }
    if (!typed || !t.isObjectLiteralExpression(object)) return false;
    const members = new Set(object.properties.map((property) => property.name?.getText()));
    return members.has('getRoleSlot') && members.has('resolveEndpoint');
  });
  // Trying one target after another is a runner's work, wherever the function puts it.
  return builds && !/\btry\s*\{|\bfor\s*\(|\bwhile\s*\(|\.catch\s*\(/.test(node.getText());
}

const DETECTORS: Readonly<Record<string, Detector>> = {
  'own session stores': (scan) =>
    signsOwnSessionCookies(getTs(), scan.source.ast) ? [1] : ownStoreMembers(scan),
  'own session revocation': ownRevocation,
  'drizzle-kit migrate': nodes((node) => /\bdrizzle-kit\s+migrate\b/.test(execCommandText(node) ?? '')),
  pg_advisory_lock: sqlCalls(/pg_(?:try_)?advisory_/),
  'custom _migrations tables': sqlCalls(/\bCREATE\s+TABLE\b[^(]*migrat/i),
  Pool: packages(['pg'], 'Pool'),
  'BEGIN / COMMIT / ROLLBACK': sqlCalls(/^\s*(?:BEGIN(?:\s+(?:IMMEDIATE|EXCLUSIVE|TRANSACTION))?|COMMIT|ROLLBACK)\s*;?\s*$/i),
  'client.query("BEGIN")': sqlCalls(/^\s*BEGIN(?:\s+(?:IMMEDIATE|EXCLUSIVE|TRANSACTION))?\s*;?\s*$/i),
'async-mutex around sqlite': (scan) =>
scan.imports.some((item) => item.module === 'better-sqlite3' || /\/db(?:\/(?:client|index))?$/.test(item.module))
? packages(['async-mutex'])(scan) : [],
  'SET LOCAL app.tenant_id': strings(/SET\s+(?:LOCAL\s+)?app\.tenant_id|set_config\(\s*'app\.tenant_id'/i),
  'x-tenant-id header parsing': headerContext(/^x-tenant-id$/i),
  'OFFSET/LIMIT pagination': strings(/\b(?:LIMIT\b[\s\S]*\bOFFSET|OFFSET\b[\s\S]*\bLIMIT)\s+[$?\d:]/i),
  'process.env parsing': nodes((node) => {
    const t = getTs();
    if (t.isCallExpression(node)) {
      return /^(?:Number\.)?(?:parseInt|parseFloat)$|^(?:Number|Boolean)$|^JSON\.parse$/.test(callee(node) ?? '') &&
        node.arguments.some(mentionsEnv);
    }
    return t.isBinaryExpression(node) && envName(node.left) !== undefined &&
      /^(?:true|false|1|0|yes|no|on|off)$/i.test(literalText(node.right) ?? '');
  }),
  'parseInt(process.env.X)': nodes((node) =>
    /^(?:Number\.)?parseInt$|^Number$/.test(callee(node) ?? '') && (node as ts.CallExpression).arguments?.some(mentionsEnv) === true),
  'fs.readFileSync(process.env.*_FILE)': nodes((node) => {
    const first = /(?:^|\.)readFile(?:Sync)?$/.test(callee(node) ?? '') ? (node as ts.CallExpression).arguments[0] : undefined;
    return first !== undefined && mentionsEnv(first);
  }),
  'untyped process.env access': nodes((node) => {
    const name = envName(node);
    return name !== undefined && !['NODE_ENV', 'PORT', 'HOSTNAME'].includes(name) && !name.startsWith('NEXT_') &&
      !isSystemEnvName(name);
  }),
  'AUTH_MODE env checks': nodes((node) => envName(node) === 'AUTH_MODE'),
  'x-forwarded-for parsing': headerContext(/^x-forwarded-for$/i),
  'custom secret length checks': nodes((node) => {
    const t = getTs();
    return t.isBinaryExpression(node) && /(?:secret|password|encryption_?key)\w*\??\.length$/i.test(node.left.getText()) &&
      t.isNumericLiteral(node.right) && Number(node.right.text) >= 8;
  }),
  'placeholder secret checks': placeholderChecks(/^change[-_]?me\b/i),
  'timingSafeEqual wrappers': packages(['node:crypto', 'crypto'], 'timingSafeEqual'),
  'node:crypto createCipheriv/createDecipheriv': ({ imports }) =>
    imports.filter((item) => /^(?:node:)?crypto$/.test(item.module) && /^create(?:C|Dec)ipheriv$/.test(item.name ?? ''))
      .map((item) => item.line),
  'crypto.randomBytes key generation': nodes((node) => {
    const t = getTs();
    if (!/(?:^|\.)randomBytes$/.test(callee(node) ?? '')) return false;
    for (let current = node.parent; current; current = current.parent) {
      if ((t.isVariableDeclaration(current) || t.isFunctionDeclaration(current)) && /api_?key/i.test(current.name?.getText() ?? '')) return true;
    }
    return false;
  }),
  'jose cookie signing': packages(['jose'], 'SignJWT'),
  'jose jwtVerify for OIDC': packages(['jose'], 'jwtVerify'),
  'cookie parsing': packages(['cookie', 'cookie-parser']),
  'Authorization: Bearer parsing': nodes((node) => {
    const t = getTs();
    if (t.isRegularExpressionLiteral(node)) return /\^?Bearer(?:\\s|\s)/i.test(node.text) && !redactsText(node);
    return /\.(?:startsWith|split|replace)$/.test(callee(node) ?? '') &&
      /^Bearer\s*$/i.test(literalText((node as ts.CallExpression).arguments[0]) ?? '');
  }),
  'direct fetch to af-keys /introspect': httpCalls(/\/introspect\b/),
  'rate-limiter-flexible (memory)': packages(['rate-limiter-flexible'], 'RateLimiterMemory'),
  'rate-limiter-flexible (Redis)': packages(['rate-limiter-flexible'], 'RateLimiterRedis'),
  'Map<string, number[]> rate limiters': nodes((node) =>
    callee(node) === 'Map' && (node as ts.NewExpression).typeArguments?.map((type) => type.getText()).join(',') === 'string,number[]' &&
    /hit|rate|limit|bucket|window|attempt|request/i.test(holderName(node))),
  'raw @modelcontextprotocol/server wiring': packages(['@modelcontextprotocol/server', '@modelcontextprotocol/sdk/server']),
  'raw @modelcontextprotocol/client wiring': packages(['@modelcontextprotocol/client', '@modelcontextprotocol/sdk/client']),
  // Over stdin and stdout core's HTTP client has no part to play.
  'custom JSON-RPC fetch': (scan) => (callsFetch(scan).length > 0 ? jsonRpcMessages(scan) : []),
  'custom skill:// resource handlers': (scan) => (registersResources(scan).length > 0 ? skillUris(scan) : []),
  'gray-matter frontmatter parsing': packages(['gray-matter']),
  'WWW-Authenticate header formatting': (scan) => ownChallengeHeaders(scan),
  'NextResponse.json error wrappers': nodes((node) => (answeredStatus(node) ?? 0) >= 400),
  'custom 404 JSON responses': nodes((node) => answeredStatus(node) === 404),
  'custom AppError classes': nodes((node) => {
    const t = getTs();
    return t.isClassDeclaration(node) && /^(?:App|Api|Http)\w*Error$/.test(node.name?.text ?? '');
  }),
  'console.log JSON wrappers': nodes((node) => {
    const first = /^console\.(?:log|info|warn|error)$/.test(callee(node) ?? '') ? (node as ts.CallExpression).arguments[0] : undefined;
    return first !== undefined && callee(first) === 'JSON.stringify';
  }),
  'custom CSP and HSTS header maps': headerContext(/^(?:content-security-policy|strict-transport-security)$/i),
  'request.json()': calls(/^(?:req|request)\.json$/),
  'unbounded body reads': calls(/^(?:req|request)\.(?:text|arrayBuffer)$/),
  'custom AF_UI_ENABLED middleware checks': nodes((node) => envName(node) === 'AF_UI_ENABLED'),
  'Redis SETNX request dedupe': calls(/\.setnx$/i),
  'raw fetch()': nodes((node) => {
    // A path on the service itself is how its own pages call it.
    if (callee(node) !== 'fetch') return false;
    const target = (node as ts.CallExpression).arguments[0];
    return target !== undefined && !(stringText(target) ?? '').startsWith('/');
  }),
  'custom webhook fetch + HMAC signing': (scan) => {
    if (callsFetch(scan).length === 0) return [];
    const importLines = scan.imports.filter((item) => item.name === 'createHmac').map((item) => item.line);
    const callLines = nodes((node) => /(?:^|\.)createHmac$/.test(callee(node) ?? ''))(scan);
    return [...new Set([...importLines, ...callLines])].sort((a, b) => a - b);
  },
  'new Redis(process.env.REDIS_URL)': (scan) => {
    const clusterOrNew = calls(/^(?:Redis|IORedis)(?:\.Cluster)?$/)(scan);
    const v4Named = packages(['redis'], 'createClient')(scan);
    const v4Default = scan.imports.some((item) => item.module === 'redis')
      ? calls(/\.createClient$/)(scan)
      : [];
    return [...new Set([...clusterOrNew, ...v4Named, ...v4Default])].sort((a, b) => a - b);
  },
  'redis.get / redis.setex wrappers': calls(/^redis\.(?:get|setex)$/i),
  'SET key val NX PX Lua unlock scripts': strings(/redis\.call\(\s*['"]del['"]/i),
  'custom Redis INCR/EXPIRE': calls(/^redis\.incr$/i),
  'ioredis duplicate().subscribe()': calls(/\.duplicate$/),
  '@aws-sdk/client-s3 direct wiring': packages(['@aws-sdk/client-s3']),
  'custom OTLP fetch exporters': httpCalls(/\/v1\/traces\b/),
  'custom OpenBao HTTP clients': headerContext(/^x-vault-token$/i),
  'new OpenAI()': calls(/^OpenAI$/),
  'custom /v1/models discovery': nodes((node) => MODELS_PATH_RE.test(stringText(node) ?? '') && !declaresRoute(node) && !inRouteMap(node)),
  'manual SSE [DONE] checks': readsDone,
  'custom /rerank fetch wrappers': httpCalls(/\/rerank\b/),
  'custom cosine similarity functions': nodes((node) => {
    const t = getTs();
    return (t.isFunctionDeclaration(node) || t.isVariableDeclaration(node)) && /^cosine(?:Similarity|Distance)?$/i.test(node.name?.getText() ?? '');
  }),
  'js-tiktoken direct wiring': packages(['js-tiktoken']),
  'langchain text splitters': packages(['@langchain/textsplitters', 'langchain/text_splitter']),
  'custom ReadableStream SSE encoders': (scan) => {
    const streamLines = nodes((node) => callee(node) === 'ReadableStream')(scan);
    if (streamLines.length === 0) return [];
    let hasSseAst = false;
    walkNodes(scan.source.ast, (node) => {
      if (hasSseAst) return;
      const text = evalString(node) ?? stringText(node);
      if (text !== undefined && (/text\/event-stream/i.test(text) || /(?:^|\n)(?:data|event):[^\n]*\n\n/.test(text))) {
        hasSseAst = true;
      }
    });
    return hasSseAst ? streamLines : [];
  },
  'custom /audio/transcriptions, /audio/speech, and OCR fetch wrappers': httpCalls(/\/audio\/(?:transcriptions|speech)\b/),
  '@tanstack/react-table wrappers': packages(['@tanstack/react-table']),
  'custom HTML tables': jsx(/^table$/),
  'custom modal/dialog components': jsx(/^\w+$/, { name: 'role', value: 'dialog' }),
  'window.confirm': calls(/^(?:window\.)?confirm$/),
  'custom login forms': (scan) => (loginSigns.some((sign) => sign(scan).length > 0) ? passwordInputs(scan) : []),
  'custom Button/Input/Card/Tabs components': nodes((node) => {
    const t = getTs();
    return (t.isFunctionDeclaration(node) || t.isVariableDeclaration(node)) && /\.[jt]sx$/.test(node.getSourceFile().fileName) &&
      /^(?:Button|Input|Card|Tabs)$/.test(node.name?.getText() ?? '');
  }),
  'custom localStorage theme providers': nodes((node) => {
    if (!/localStorage\.setItem$|^\.setItem$/.test(callee(node) ?? '')) return false;
    const key = (node as ts.CallExpression).arguments?.[0]?.getText() ?? '';
    return /theme/i.test(`${key} ${surroundingFunction(node)}`);
  }),
  'hand-drawn service SVGs': nodes(isHandDrawnIconSvg),
  'custom tailwind.config colors and font tokens': nodes((node) => {
    const t = getTs();
    return /(?:^|\/)tailwind\.config\./.test(node.getSourceFile().fileName) && t.isPropertyAssignment(node) &&
      /^(?:colors|fontFamily)$/.test(node.name.getText());
  }),
  'ai (Vercel AI SDK)': packages(['ai']),
  'presidio clients': httpCalls(/presidio/i),
  'hand-written tsvector columns and GIN indexes': nodes(isTsvectorSqlOrSchema),
  'custom SQLite FTS5 tables and triggers': strings(/\bUSING\s+fts5\b|\bfts5\s*\(/i),
  'ts_rank/bm25 query builders': strings(/\b(?:ts_rank(?:_cd)?|bm25)\s*\(/i),
  'ad-hoc dialect value mappers': nodes((node) =>
    getTs().isFunctionDeclaration(node) &&
    /^(?:booleanToInt|intToBoolean|isoTextToTimestamp|toBoolean|toJsonText)$/i.test(node.name?.text ?? '')),
  'custom HA startup checks': strings(/\bpg_is_in_recovery\b/i),
  'SQLite replica guard': strings(/\b(?:replica|read[_-]?only).*sqlite|sqlite.*(?:replica|read[_-]?only)/i),
  'error.message of a pg or SQLite error in a response': nodes(exposesDbErrorDetail),
  'custom SQL or connection-string scrubbing': strings(/postgres(?:ql)?:\/\/[^'"\s]+@|sqlite:\/\/\//i),
  'custom pub/sub JSON wrappers': calls(/^(?:redis|pub|sub|publisher|subscriber)\.(?:publish|subscribe|psubscribe)$/i),
  'ipaddr.js SSRF checks': packages(['ipaddr.js']),
  'fs/promises file upload stores': nodes((node) =>
    /(?:upload|blob|file)/i.test(surroundingFunction(node)) &&
    /(?:^|\.)writeFile$/.test(callee(node) ?? '') &&
    !inFunctionThatRunsGit(node)),
  'custom scope checks': nodes(isCustomScopeCheck),
  'JSON.stringify truncation': nodes((node) =>
    getTs().isCallExpression(node) &&
    /\.slice$/.test(callee(node) ?? '') &&
    /JSON\.stringify\s*\(/.test(node.expression.getText())),
  'unbounded tool responses': nodes((node) =>
    getTs().isObjectLiteralExpression(node) &&
    /content\s*:\s*\[\s*\{\s*type\s*:\s*['"]text['"]/.test(node.getText()) &&
    !/budget|truncat|maxBytes/i.test(node.getSourceFile().text)),
  'own mcp_client_servers table': strings(/\bmcp_client_servers\b/i),
  'hand-written JSON-RPC calls to MCP servers': sendsMcpRequest,
  'custom outbox tables': strings(/\b(?:outbox_events|mcp_outbox|event_outbox)\b/i),
  'custom event polling/webhook dispatchers': nodes((node) =>
    /(?:outbox|dispatchEvents|pollEvents)/i.test(surroundingFunction(node)) &&
    /^(?:setInterval|fetch)$/.test(callee(node) ?? '')),
  'custom event polling loops': nodes((node) =>
    /(?:poll|subscribe).*event|event.*(?:poll|subscribe)/i.test(surroundingFunction(node)) &&
    callee(node) === 'setInterval'),
  'ad-hoc cursor files': strings(/(?:event|mcp)[_-]?cursor\.(?:json|txt)\b/i),
  'custom model fallback loops': nodes((node) =>
    getTs().isForOfStatement(node) &&
    /model|target|provider/i.test(node.expression.getText()) &&
    /try\s*\{/.test(node.statement.getText()) &&
    /(?:complete|generate|chat|invoke|callModel|fetch)/i.test(node.statement.getText())),
  'custom embedding batch loops': httpCalls(/\/embeddings\b/),
  'custom role fallback runners': nodes((node) => {
    const name = functionLikeName(node);
    if (!name || buildsRunnerContext(node)) return false;
    if (/^(?:runRole|resolveRoleSlot|fallbackRunner)$/i.test(name)) return true;
    if (!/(?:role|slot)/i.test(name) || !/(?:run|runner|fallback|execute|invoke|call)/i.test(name)) return false;
    const body = node.getText();
    return /(?:try\s*\{|for\s*\(|\.catch\s*\(|retry|circuit|cooldown)/i.test(body) &&
      /(?:model|provider|target|endpoint|circuit|cooldown|llm|chat|complete|generate|slot)/i.test(body);
  }),
  'custom gateway endpoint resolvers': nodes((node) => {
    const t = getTs();
    const name = functionLikeName(node);
    if (!name) return false;
    if (/^(?:resolveGatewayEndpoint|buildEndpointResolver)$/i.test(name)) return true;
    const className = t.isMethodDeclaration(node) && t.isClassDeclaration(node.parent) ? (node.parent.name?.text ?? '') : '';
    const qualified = `${className} ${name}`;
    if (!/(?:gateway|endpoint)/i.test(qualified) || !/(?:resolve|resolver|build|pick|select|get|lookup)/i.test(name)) return false;
    const body = node.getText();
    const hasGatewayContext = /gateway/i.test(qualified) || /(?:gateway|model|provider|role|slot|llm|openai|anthropic)/i.test(body);
    const hasUrlWork = /(?:https?:\/\/|url|endpoint|baseUrl|BASE_URL|gateway|host|port)/i.test(body);
    return hasGatewayContext && hasUrlWork;
  }),
  'custom regex PII redactors': nodes(isCustomPiiRedactor),
  'custom run-folder JSON schemas': nodes((node) => /\b(?:brief|proxy|token)\.json\b/i.test(stringText(node) ?? '') && !isDocProse(node)),
  'custom app navigation sidebars': nodes((node) =>
    /\.[jt]sx$/.test(node.getSourceFile().fileName) &&
    getTs().isJsxOpeningElement(node) &&
    /^(?:nav|aside)$/i.test(node.tagName.getText()) &&
    /sidebar|nav/i.test(node.getText())),
  'custom Next.js layout shells': nodes((node) =>
    /(?:^|\/)app\/layout\.[jt]sx$/.test(node.getSourceFile().fileName) &&
    getTs().isJsxOpeningElement(node) &&
    /^(?:html|body)$/i.test(node.tagName.getText())),
  'custom /api/auth/session React hooks': httpCalls(/\/api\/auth\/session\b/),
  'custom form field wrappers': nodes((node) =>
    /\.[jt]sx$/.test(node.getSourceFile().fileName) &&
    (getTs().isFunctionDeclaration(node) || getTs().isVariableDeclaration(node)) &&
    /^FormField$/i.test(node.name?.getText() ?? '')),
  'ad-hoc settings input renderers': nodes((node) =>
    /\.[jt]sx$/.test(node.getSourceFile().fileName) &&
    /(?:setting|config)/i.test(surroundingFunction(node)) &&
    getTs().isJsxSelfClosingElement(node) &&
    node.tagName.getText() === 'input'),
  'toast notification libraries': packages(['sonner', 'react-hot-toast', 'react-toastify']),
  'custom toast components': nodes((node) =>
    /\.[jt]sx$/.test(node.getSourceFile().fileName) &&
    (getTs().isFunctionDeclaration(node) || getTs().isVariableDeclaration(node)) &&
    /^(?:Toast|Toaster|ToastProvider)$/i.test(node.name?.getText() ?? '')),
  'custom debounced search inputs': nodes(isDebouncedSearchTimeout),
  'ad-hoc URLSearchParams search state': nodes((node) => {
    if (!/\.[jt]sx$/.test(node.getSourceFile().fileName) || !getTs().isNewExpression(node) || callee(node) !== 'URLSearchParams') return false;
    const around = surroundingFunction(node);
    if (!WRITES_URL_RE.test(around)) return false;
    return SEARCH_KEY_RE.test(around) || (CURRENT_PARAMS_RE.test(around) && !changesOnlyFixedParams(surroundingFunctionNode(node)!));
  }),
  'custom activity feeds': nodes((node) =>
    /\.[jt]sx$/.test(node.getSourceFile().fileName) &&
    (getTs().isFunctionDeclaration(node) || getTs().isVariableDeclaration(node)) &&
    /^(?:ActivityFeed|ActivityList)$/i.test(node.name?.getText() ?? '') &&
    !rendersCoreActivityList(node)),
  'custom event timeline components': nodes((node) =>
    /\.[jt]sx$/.test(node.getSourceFile().fileName) &&
    (getTs().isFunctionDeclaration(node) || getTs().isVariableDeclaration(node)) &&
    /^(?:EventTimeline|Timeline)$/i.test(node.name?.getText() ?? '')),
  'custom manifest.json / favicon generators': nodes((node) =>
    /manifest\.json|favicon\.ico/i.test(stringText(node) ?? '') &&
    /(?:writeFile|Response\.json)/.test(node.getSourceFile().text)),
  'custom bootstrap config file readers and writers': nodes(isBootstrapConfigFileIo),
  'saved settings in a file or on a volume': ownSettingsFiles,
  'hand-rolled mock OIDC servers': nodes((node) =>
    TEST_PATH_RE.test(node.getSourceFile().fileName) &&
    /(?:^|\.)createServer$/.test(callee(node) ?? '') &&
    /\.well-known\/openid-configuration/.test(node.getText())),
  'ad-hoc SQLite temp file setup': nodes((node) =>
    TEST_PATH_RE.test(node.getSourceFile().fileName) &&
    /^(?:mkdtempSync|tmpdir)$/.test(callee(node) ?? '') &&
    /['"`][^'"`]*\.(?:sqlite3?|db)['"`]|new\s+Database\s*\(/.test(node.getSourceFile().text) &&
    !node.getSourceFile().text.includes('@agent-fabric/core/testing')),
  'hand-written next.config.mjs defaults and security header rules': nodes((node) =>
    /(?:^|\/)next\.config\.[cm]?[jt]s$/.test(node.getSourceFile().fileName) &&
    getTs().isPropertyAssignment(node) &&
    /^(?:headers|poweredByHeader|images|reactStrictMode)$/.test(node.name.getText()) &&
    !node.getSourceFile().text.includes('@agent-fabric/core/next/config')),
  'hand-written pathname matching': nodes(isPathnameDispatch),
  'custom request validation wrappers': nodes((node) =>
    /(?:parse|validate)(?:Body|Query|Request)/i.test(surroundingFunction(node)) &&
    /\.safeParse$/.test(callee(node) ?? '')),
  'custom idempotency_keys tables': usesTable('idempotency_keys'),
  'custom setInterval task loops': taskLoops,
  'ad-hoc in-memory job queues': nodes((node) =>
    getTs().isClassDeclaration(node) && /JobQueue|TaskQueue/i.test(node.name?.text ?? '')),
  'LIKE/ILIKE string concatenation': likeTextFilters(/\b(?:I?LIKE)\s+['%?$]/i),
  'lower(column) LIKE filters': likeTextFilters(/\blower\s*\([^)]+\)\s+(?:I?LIKE)\b/i),
  'custom search-term tokenizers': nodes((node) =>
    /tokenize/i.test(surroundingFunction(node)) && /\.split$/.test(callee(node) ?? '')),
  'custom audit_logs inserts': strings(/\bINSERT\s+INTO\s+audit_logs?\b/i),
  'ad-hoc mutation logging': nodes((node) => /audit/i.test(surroundingFunction(node)) && insertsAuditRows(node)),
  // A migration that reads rows to convert them is no audit query.
  'hand-written cross-tenant audit queries': (scan) =>
    MIGRATION_PATH_RE.test(scan.source.file) ? [] : strings(/\bFROM\s+audit_logs?\b/i)(scan),
  'ad-hoc MCP tool naming and schema checks': nodes((node) =>
    getTs().isFunctionDeclaration(node) &&
    /^(?:validateMcpTool|checkToolName|validateToolSchema)$/i.test(node.name?.text ?? '')),
  'manual spreadsheets or ad-hoc core feature inventories': nodes((node) =>
    /(?:catalogue|inventory)/i.test(surroundingFunction(node)) &&
    /@agent-fabric\/core\//.test(stringText(node) ?? '')),
  'ad-hoc secret tables': strings(/\b(?:FROM|INTO)\s+secrets\b/i),
  'ad-hoc crypto.createHmac / timingSafeEqual token helpers': nodes((node) =>
    /(?:token|sign|verify)/i.test(surroundingFunction(node)) &&
    /(?:^|\.)(?:createHmac|timingSafeEqual)$/.test(callee(node) ?? '')),
  'own user settings tables': strings(/\buser_(?:settings|preferences)\b/i),
  'personalization fields': strings(/\b(?:preferred_locale|preferred_theme|timezone_pref)\b/i),
  'theme or language kept in the browser only': nodes((node) =>
    /(?:locale|language|lang|theme)/i.test(surroundingFunction(node)) &&
    /(?:^|\.)localStorage\.setItem$/.test(callee(node) ?? '')),
  // A migration that upgrades the table defines no key table of its own.
  'custom API key tables': usesTable('api_keys', { migrationSql: false }),
  'custom Bearer key middleware': nodes((node) =>
    isBearerCheckNode(node) && READS_AUTH_HEADER_RE.test(surroundingFunction(node))),
  'custom introspection TTL caches': nodes((node) =>
    /introspect/i.test(surroundingFunction(node)) &&
    getTs().isNewExpression(node) &&
    callee(node) === 'Map' &&
    !isTimerMap(node)),
  'ad-hoc group-to-role mapping': nodes(isAdHocGroupToRoleMapping),
  'custom Origin/Referer checks': headerContext(/^(?:origin|referer)$/i),
};

/** Catalogue ids whose own-work detection is complete enough that absent work is `not-applicable`. */
const WORK_RULE_IDS = new Set<string>([
  'db-client',
  'db-migrations',
  'db-table-shape',
  'db-transactions',
  'db-tenancy',
  'db-topology',
  'db-errors',
  'db-pagination',
  'db-full-text-search',
  'redis-client',
  'redis-cache',
  'distributed-lock',
  'distributed-rate-limit',
  'redis-pubsub',
  'safe-fetch',
  'webhook-delivery',
  'blob-storage',
  'mcp-server',
  'mcp-output-budget',
  'mcp-client',
  'mcp-server-registry',
  'mcp-prm',
  'mcp-skills',
  'mcp-events-emit',
  'mcp-events-subscribe',
  'ai-client',
  'ai-fallback',
  'embeddings',
  'reranking',
  'text-chunking',
  'model-slot-runner',
  'pii-guard',
  'agent-run-files',
  'ui-shell',
  'ui-theme',
  'ui-auth',
  'ui-oauth-consent',
  'ui-primitives',
  'ui-table',
  'ui-form',
  'ui-toast',
  'ui-search',
  'ui-dialog',
  'ui-activity-list',
  'tailwind-preset',
  'suite-icons',
  'secret-encryption',
  'bootstrap-config',
  'test-helpers',
  'next-config',
  'body-limit',
  'ui-gate',
  'capabilities-endpoint',
  'openapi-spec',
  'route-table',
  'idempotency',
  'background-jobs',
  'db-text-filter',
  'audit-record',
  'mcp-contract',
  'capability-catalogue',
  'telemetry-traces',
  'secret-store',
  'secret-token',
  'user-preferences',
  'sessions',
  'local-users',
  'oidc-sso',
  'api-keys',
  'af-keys-introspection',
  'rbac-actor',
  'csrf-guard',
  'auth-audit-routes',
  'in-memory-rate-limiter',
]);

/** Additional per-id own-work detectors beyond `replaces` strings. */
const WORK_DETECTORS: Readonly<Record<string, (context: Context) => AlignmentFinding[]>> = {
  'db-pagination': ({ scans }) =>
    scans
      .filter(({ source }) => !TEST_PATH_RE.test(source.file) && !SCRIPT_PATH_RE.test(source.file))
      .flatMap((scan) => {
        const lines = nodes((node) =>
          /cursor/i.test(surroundingFunction(node)) &&
          /(?:Buffer\.from|toString)\s*\(/.test(node.getText()) &&
          /base64/i.test(node.getText()))(scan);
        return lines.length > 0 ? [{ replaces: 'custom base64 JSON cursor helpers', file: scan.source.file, line: lines[0]! }] : [];
      }),
};

/** Work-presence predicates for entries whose applicability depends on service facts rather than `replaces`. */
const WORK_APPLICABLE: Readonly<Record<string, (facts: NoPlaceFacts) => boolean>> = {
  'ui-oauth-consent': (facts) => facts.authorizationServer !== undefined,
};

const hasWorkRule = (id: string): boolean => WORK_RULE_IDS.has(id) || id in WORK_DETECTORS;

function sourceParseErrors(source: Source): string[] {
  const t = getTs();
  const diagnostics = (source.ast as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length === 0) return [];
  const first = diagnostics[0]!;
  const line = first.start !== undefined ? source.ast.getLineAndCharacterOfPosition(first.start).line + 1 : 1;
  return [`${source.file}:${line}: failed to parse (${t.flattenDiagnosticMessageText(first.messageText, ' ')})`];
}

interface RouteSpec {
  kind: 'api' | 'page';
  pattern: RegExp;
}

/** Own route handlers and pages: the file, with what it imports locally, takes nothing of the entry. */
const ROUTES: Readonly<Record<string, RouteSpec>> = {
  'custom /api/auth/login and /api/local-users routes': {
    kind: 'api',
    pattern: /^\/(?:api\/(?:v\d+\/)?)?(?:auth\/login|(?:auth\/)?local-users)(?:\/|$)/,
  },
  'custom /api/audit GET handlers': {
    kind: 'api',
    pattern: /^\/(?:api\/(?:v\d+\/)?)?audit(?:\/|$)/,
  },
  'custom /api/capabilities handlers': {
    kind: 'api',
    pattern: /^\/(?:api\/(?:v\d+\/)?)?capabilities(?:\/|$)/,
  },
  'custom /health and /ready route handlers': {
    kind: 'api',
    pattern: /^\/(?:api\/(?:v\d+\/)?)?(?:healthz?|readyz?)(?:\/|$)/,
  },
  'custom /.well-known/oauth-protected-resource handlers': {
    kind: 'api',
    pattern: /^\/\.well-known\/oauth-protected-resource(?:\/|$)/,
  },
  'own /api/mcp-servers routes': {
    kind: 'api',
    pattern: /^\/(?:api\/(?:v\d+\/)?)?mcp-servers(?:\/|$)/,
  },
  'custom /settings pages': {
    kind: 'page',
    pattern: /^\/settings(?:\/|$)/,
  },
  'custom OAuth consent pages': {
    kind: 'page',
    pattern: /^\/(?:oauth\/)?consent(?:\/|$)/,
  },
};

const HTTP_ROUTE_METHODS = /^(?:get|post|put|patch|delete|head|options|all|use)$/i;
const CLIENT_HTTP_CALLEE = /^(?:axios|http|https|fetch)$/i;
const UI_PRIMITIVE_NAME_RE = /^(?:Button|Input|Card|Tabs|Badge|Dialog|Select|Label|Textarea|Switch|Checkbox|Table|Tooltip)$/;

/** Route paths (file-based and AST-registered) in `scan` matching `spec`. */
function matchingRouteLines(scan: Scan, spec: RouteSpec): number[] {
  const t = getTs();
  const file = `/${scan.source.file}`;
  const fileMatch = spec.kind === 'page'
    ? (/(?:^|\/)app\/(.*\/)?page\.[cm]?[jt]sx?$/.exec(file) ?? /(?:^|\/)pages\/(?!api\/)(.*)\.[cm]?[jt]sx?$/.exec(file))
    : (/(?:^|\/)app\/(.*\/)?route\.[cm]?[jt]sx?$/.exec(file) ?? /(?:^|\/)pages\/(api\/.*)\.[cm]?[jt]sx?$/.exec(file));
  if (fileMatch) {
    const raw = (fileMatch[1] ?? '').replace(/\/$/, '').replace(/\/index$/, '');
    const normalized = `/${raw.split('/').filter((seg) => seg && !/^\(.*\)$/.test(seg)).join('/')}`;
    if (spec.pattern.test(normalized)) return [1];
  }
  if (spec.kind === 'page') return [];
  const lines: number[] = [];
  walkNodes(scan.source.ast, (node) => {
    if (!t.isCallExpression(node)) return;
    const target = callee(node);
    if (!target) return;
    const dot = target.lastIndexOf('.');
    if (dot < 0) return;
    const receiver = target.slice(0, dot);
    const method = target.slice(dot + 1);
    if (CLIENT_HTTP_CALLEE.test(receiver) || !HTTP_ROUTE_METHODS.test(method)) return;
    const path = literalText(node.arguments[0]);
    if (!path || !spec.pattern.test(path)) return;
    if (node.arguments.slice(1).some((arg) =>
      t.isArrowFunction(arg) || t.isFunctionExpression(arg) || t.isIdentifier(arg) || t.isCallExpression(arg))) {
      lines.push(lineOf(node));
    }
  });
  return lines;
}

/** True when `path` in `dir` is a hand-written OpenAPI/Swagger JSON schema. */
function isOpenApiJson(dir: string, path: string): boolean {
  if (!/(?:^|\/)(?:openapi|swagger)\.json$/i.test(path)) return false;
  try {
    const parsed = JSON.parse(readFileSync(join(dir, path), 'utf8')) as unknown;
    return isObject(parsed) &&
      (typeof parsed.openapi === 'string' || typeof parsed.swagger === 'string') &&
      (isObject(parsed.paths) || isObject(parsed.components));
  } catch {
    return false;
  }
}

/** AST detection for shadcn/ui primitive duplicates (excluding test/script files via `own`). */
function shadcnDuplicateLines(scan: Scan): number[] {
  const t = getTs();
  if (!/\.[jt]sx$/i.test(scan.source.file)) return [];
  const inUiDir = /(?:^|\/)components\/ui\/[^/]+\.[jt]sx$/i.test(scan.source.file);
  const usesShadcnDeps = scan.imports.some((item) =>
    item.module.startsWith('@radix-ui/react-') || item.module === 'class-variance-authority');
  if (!inUiDir && !usesShadcnDeps) return [];
  return nodes((node) =>
    (t.isFunctionDeclaration(node) || t.isVariableDeclaration(node)) &&
    UI_PRIMITIVE_NAME_RE.test(node.name?.getText() ?? ''))(scan);
}

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][a-z0-9.-]*(?:\/[a-z0-9][a-z0-9.-]*)*$/;

/** The files of the service a local import can mean. */
function localFile(from: string, module: string, files: ReadonlySet<string>): string | undefined {
  let bases: string[];
  if (module.startsWith('.')) bases = [join(dirname(from), module)];
  else if (module.startsWith('@/')) bases = [join('src', module.slice(2)), module.slice(2)];
  else return undefined;
  for (const raw of bases) {
    const base = raw.replace(/\\/g, '/');
    const bare = base.replace(/\.[cm]?js$/, '');
    const found = [base, ...['.ts', '.tsx', '.js', '.jsx', '.mjs'].flatMap((ext) => [`${bare}${ext}`, `${base}/index${ext}`])]
      .find((path) => files.has(path));
    if (found) return found;
  }
  return undefined;
}

/** The file of the service that an import in `from` loads, also through the `@/` of a package inside it. */
function importedFile(from: string, module: string, known: ReadonlySet<string>, allFiles: ReadonlySet<string>): string | undefined {
  const root = packageRoot(from, allFiles);
  if (!root || !module.startsWith('@/')) return localFile(from, module, known);
  return localFile(`${root}package.json`, `./src/${module.slice(2)}`, known) ??
    localFile(`${root}package.json`, `./${module.slice(2)}`, known);
}

/** The packages the catalogue describes. */
const FABRIC_MODULE_RE = /^@agent-fabric\/(?:core|models)(?:\/|$)/;

const takes = (entry: CatalogueEntry, item: Imported): boolean =>
  item.name !== undefined && ((entry.exports[item.module]?.includes(item.name) ?? false) ||
    (FABRIC_MODULE_RE.test(item.module) && (entry.includedIn?.includes(item.name) ?? false)));

/** Core's Assistant calls the saved servers with core's MCP client. */
const ASSISTANT_MOUNTS = new Set([
  'createAssistantRoutes', 'createAssistantHandlers', 'createAssistantEntryRoutes', 'createAssistantEntryChat',
  'createServiceAgents',
]);

/** Where a file mounts core's Assistant and passes it the saved servers as `mcpServers`. */
function assistantWithServers(source: Source, imports: readonly Imported[]): number | undefined {
  const t = getTs();
  if (!imports.some((item) => item.module === '@agent-fabric/core/agent' && ASSISTANT_MOUNTS.has(item.name ?? ''))) return undefined;
  let line: number | undefined;
  walkNodes(source.ast, (node) => {
    if ((t.isPropertyAssignment(node) || t.isShorthandPropertyAssignment(node)) && node.name.getText() === 'mcpServers') {
      line ??= source.ast.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    }
  });
  return line;
}

function reachesEntry(start: Scan, { scans, files, entry }: Context): boolean {
  const byFile = new Map(scans.map((scan) => [scan.source.file, scan]));
  const known = new Set(byFile.keys());
  const allFiles = new Set(files);
  const seen = new Set<Scan>([start]);
  for (const scan of seen) {
    if (scan.imports.some((item) => takes(entry, item))) return true;
    for (const module of loadedModules(scan)) {
      const target = importedFile(scan.source.file, module, known, allFiles);
      const next = target ? byFile.get(target) : undefined;
      if (next) seen.add(next);
    }
  }
  return false;
}

// ── use by configuration ───────────────────────────────────────────────────

const MCP_MODULE = '@agent-fabric/core/mcp';
const MCP_FACTORY = 'createMcpHandler';

/** What the local names of one file are bound to, followed into the service's own files. */
interface Bindings {
  byFile: ReadonlyMap<string, Scan>;
  known: ReadonlySet<string>;
  allFiles: ReadonlySet<string>;
}

interface Bound {
  /** The initializer or the function; `undefined` when the source does not show the value. */
  value?: ts.Node;
  scan: Scan;
}

function declaredIn(statements: ts.NodeArray<ts.Statement>, name: string): { value?: ts.Node } | undefined {
  const t = getTs();
  for (const statement of statements) {
    if (t.isFunctionDeclaration(statement) && statement.name?.text === name) return { value: statement };
    if (!t.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (t.isIdentifier(declaration.name) && declaration.name.text === name) return { value: declaration.initializer };
    }
  }
  return undefined;
}

/** The declaration a name refers to: in an enclosing block, or imported from a file of the service. */
function boundTo(name: ts.Identifier, scan: Scan, bindings: Bindings): Bound | undefined {
  const t = getTs();
  for (let current: ts.Node = name.parent; current; current = current.parent) {
    if (t.isFunctionLike(current) && current.parameters.some((parameter) => parameter.name.getText() === name.text)) {
      return { scan };
    }
    if (t.isBlock(current) || t.isSourceFile(current) || t.isModuleBlock(current)) {
      const found = declaredIn(current.statements, name.text);
      if (found) return { ...found, scan };
    }
  }
  for (const statement of scan.source.ast.statements) {
    if (!t.isImportDeclaration(statement)) continue;
    const named = statement.importClause?.namedBindings;
    if (!named || !t.isNamedImports(named)) continue;
    const element = named.elements.find((candidate) => candidate.name.text === name.text);
    const module = literalText(statement.moduleSpecifier);
    if (!element || !module) continue;
    const file = importedFile(scan.source.file, module, bindings.known, bindings.allFiles);
    const target = file ? bindings.byFile.get(file) : undefined;
    const found = target && declaredIn(target.source.ast.statements, (element.propertyName ?? element.name).text);
    return found ? { ...found, scan: target } : { scan };
  }
  return undefined;
}

function returnedBy(fn: ts.Node): ts.Expression[] {
  const t = getTs();
  if (t.isArrowFunction(fn) && !t.isBlock(fn.body)) return [fn.body];
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (t.isFunctionLike(node)) return;
    if (t.isReturnStatement(node) && node.expression) found.push(node.expression);
    node.forEachChild(visit);
  };
  if (t.isFunctionLike(fn)) (fn as ts.FunctionLikeDeclaration).body?.forEachChild(visit);
  return found;
}

/**
 * True when `node` can hold a value under the property `path`. With an empty
 * path, a value the source does not show counts: the property is set.
 */
function holds(node: ts.Node, path: readonly string[], scan: Scan, bindings: Bindings, seen = new Set<ts.Node>()): boolean {
  const t = getTs();
  if (seen.has(node)) return false;
  const inside = new Set(seen).add(node);
  const into = (next: ts.Node, rest = path, from = scan): boolean => holds(next, rest, from, bindings, inside);

  if (t.isParenthesizedExpression(node) || t.isAsExpression(node) || t.isSatisfiesExpression(node) ||
    t.isNonNullExpression(node)) return into(node.expression);
  if (t.isConditionalExpression(node)) return into(node.whenTrue) || into(node.whenFalse);
  if (t.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === t.SyntaxKind.AmpersandAmpersandToken) return into(node.right);
    if (operator === t.SyntaxKind.BarBarToken || operator === t.SyntaxKind.QuestionQuestionToken) {
      return into(node.left) || into(node.right);
    }
  }
  if (t.isObjectLiteralExpression(node)) {
    if (path.length === 0) return true;
    // The last property of a name wins, so read from the end.
    for (const property of [...node.properties].reverse()) {
      if (t.isSpreadAssignment(property)) {
        if (into(property.expression)) return true;
      } else if (property.name && (t.isIdentifier(property.name) || t.isStringLiteral(property.name)) &&
        property.name.text === path[0]) {
        if (t.isPropertyAssignment(property)) return into(property.initializer, path.slice(1));
        return t.isShorthandPropertyAssignment(property) && into(property.name, path.slice(1));
      }
    }
    return false;
  }
  if (t.isIdentifier(node)) {
    if (node.text === 'undefined') return false;
    const bound = boundTo(node, scan, bindings);
    return bound?.value ? into(bound.value, path, bound.scan) : path.length === 0;
  }
  if (t.isCallExpression(node) && t.isIdentifier(node.expression)) {
    const bound = boundTo(node.expression, scan, bindings);
    const returned = bound?.value ? returnedBy(bound.value) : [];
    return returned.length > 0 ? returned.some((value) => into(value, path, bound!.scan)) : path.length === 0;
  }
  if (path.length === 0) {
    return node.kind !== t.SyntaxKind.NullKeyword && node.kind !== t.SyntaxKind.FalseKeyword && !t.isVoidExpression(node);
  }
  return t.isPropertyAccessExpression(node) && into(node.expression, [node.name.text, ...path]);
}

/** The names under which a file can call core's `createMcpHandler`, or another named factory. */
function mcpFactoryNames({ source }: Scan, factory = MCP_FACTORY): Set<string> {
  const t = getTs();
  const found = new Set<string>();
  walkNodes(source.ast, (node) => {
    if (t.isImportDeclaration(node) && literalText(node.moduleSpecifier) === MCP_MODULE) {
      const named = node.importClause?.namedBindings;
      if (named && t.isNamespaceImport(named)) found.add(`${named.name.text}.${factory}`);
      else if (named) {
        for (const element of named.elements) {
          if ((element.propertyName ?? element.name).text === factory) found.add(element.name.text);
        }
      }
    } else if (t.isVariableDeclaration(node) && t.isObjectBindingPattern(node.name) && node.initializer) {
      const loaded = t.isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (loadedModule(loaded) !== MCP_MODULE) return;
      for (const element of node.name.elements) {
        if ((element.propertyName ?? element.name).getText() === factory) found.add(element.name.getText());
      }
    }
  });
  return found;
}

type LintOption = 'false' | 'other' | undefined;

/** Whether an options value sets `lint` to the literal `false`, another value, or leaves it unset. */
function lintOption(node: ts.Node, scan: Scan, bindings: Bindings, seen = new Set<ts.Node>()): LintOption {
  const t = getTs();
  if (seen.has(node)) return undefined;
  const inside = new Set(seen).add(node);
  const into = (next: ts.Node, from = scan): LintOption => lintOption(next, from, bindings, inside);
  if (t.isParenthesizedExpression(node) || t.isAsExpression(node) || t.isSatisfiesExpression(node) ||
    t.isNonNullExpression(node)) return into(node.expression);
  if (node.kind === t.SyntaxKind.FalseKeyword) return 'false';
  if (t.isConditionalExpression(node)) {
    const a = into(node.whenTrue);
    const b = into(node.whenFalse);
    return a === 'false' || b === 'false' ? 'false' : a ?? b;
  }
  if (t.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === t.SyntaxKind.AmpersandAmpersandToken) return into(node.right);
    if (operator === t.SyntaxKind.BarBarToken || operator === t.SyntaxKind.QuestionQuestionToken) {
      const a = into(node.left);
      const b = into(node.right);
      return a === 'false' || b === 'false' ? 'false' : a ?? b;
    }
  }
  if (t.isObjectLiteralExpression(node)) {
    // The last property of a name wins, so read from the end.
    for (const property of [...node.properties].reverse()) {
      if (t.isSpreadAssignment(property)) {
        const spread = into(property.expression);
        if (spread !== undefined) return spread;
        continue;
      }
      if (!(t.isPropertyAssignment(property) || t.isShorthandPropertyAssignment(property))) continue;
      if (!property.name || !(t.isIdentifier(property.name) || t.isStringLiteral(property.name))) continue;
      if (property.name.text !== 'lint') continue;
      return t.isPropertyAssignment(property) ? into(property.initializer) : into(property.name);
    }
    return undefined;
  }
  if (t.isIdentifier(node)) {
    if (node.text === 'undefined') return undefined;
    const bound = boundTo(node, scan, bindings);
    return bound?.value ? lintOption(bound.value, bound.scan, bindings, inside) : undefined;
  }
  return 'other';
}

/** Lines where the service calls core's `createMcpHandler` with tool linting enabled. */
function mcpContractLines(scan: Scan, bindings: Bindings): number[] {
  const t = getTs();
  const names = mcpFactoryNames(scan);
  const lines: number[] = [];
  if (names.size === 0) return lines;
  walkNodes(scan.source.ast, (node) => {
    if (!t.isCallExpression(node) || !names.has(callee(node) ?? '')) return;
    const options = node.arguments[0];
    if (options && lintOption(options, scan, bindings) === 'false') return;
    lines.push(lineOf(node));
  });
  return lines;
}

/** Lines where core's MCP handler is made with event webhooks, which core then delivers. */
function mcpWebhookLines(scan: Scan, bindings: Bindings): number[] {
  const t = getTs();
  const names = mcpFactoryNames(scan);
  const lines: number[] = [];
  if (names.size === 0) return lines;
  walkNodes(scan.source.ast, (node) => {
    if (!t.isCallExpression(node) || !names.has(callee(node) ?? '')) return;
    const options = node.arguments[0];
    if (options && holds(options, ['eventOptions', 'webhooks'], scan, bindings)) lines.push(lineOf(node));
  });
  return lines;
}

const serviceAgentsLines = (scan: Scan): number[] => scan.imports
  .filter((item) => item.module === '@agent-fabric/core/agent' && item.name === 'createServiceAgents')
  .map((item) => item.line);

/** True when code of the service, outside tests and scripts, takes core's `defineModelRoles`. */
const definesModelRoles = ({ byFile }: Bindings): boolean => [...byFile.values()].some(({ source, imports }) =>
  !TEST_PATH_RE.test(source.file) && !SCRIPT_PATH_RE.test(source.file) &&
  imports.some((item) => item.name === 'defineModelRoles' && FABRIC_MODULE_RE.test(item.module)));

/**
 * Lines that call `resolveRole` in a service with core's model roles. The roles
 * are often defined in one place and resolved in another, so the two are matched
 * across the service, not by following the value.
 */
function modelRoleLines({ source }: Scan, bindings: Bindings): number[] {
  const t = getTs();
  const lines: number[] = [];
  walkNodes(source.ast, (node) => {
    if (t.isCallExpression(node) && t.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'resolveRole') lines.push(lineOf(node));
  });
  return lines.length > 0 && definesModelRoles(bindings) ? lines : [];
}

/** Entries that a configuration of core also uses, beside an import of one of their names. */
const CONFIGURED_USE: Readonly<Record<string, (scan: Scan, bindings: Bindings) => number[]>> = {
  'webhook-delivery': mcpWebhookLines,
  // Core's `createMcpHandler` lints its registered MCP tools with `lintTools` unless `lint: false`.
  'mcp-contract': mcpContractLines,
  // Core's agents, and `resolveRole` of core's model roles, call a role's model through `createFallbackLLM`.
  'ai-fallback': (scan, bindings) => [...serviceAgentsLines(scan), ...modelRoleLines(scan, bindings)],
  // Core's agents rank their knowledge entries with `createReranker` when the `reranker` role has a model.
  reranking: serviceAgentsLines,
};

// ── browser code ───────────────────────────────────────────────────────────

/** The directive at the top of a file, such as `'use client'`. */
function hasDirective({ ast }: Source, directive: string): boolean {
  const t = getTs();
  for (const statement of ast.statements) {
    if (!t.isExpressionStatement(statement) || !t.isStringLiteral(statement.expression)) return false;
    if (statement.expression.text === directive) return true;
  }
  return false;
}

/** Directory, with a trailing slash, of the nearest `package.json` above a file; empty for the service itself. */
export function packageRoot(file: string, files: ReadonlySet<string>): string {
  for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) {
    if (files.has(`${dir}/package.json`)) return `${dir}/`;
  }
  return '';
}

/** Every module a file loads at run time; `importsOf` leaves out `export * from`. */
function loadedModules({ source, imports }: Scan): string[] {
  const t = getTs();
  const stars = source.ast.statements.map((node) =>
    t.isExportDeclaration(node) && !node.isTypeOnly && (!node.exportClause || t.isNamespaceExport(node.exportClause))
      ? literalText(node.moduleSpecifier)
      : undefined);
  return [...imports.map((item) => item.module), ...stars.filter((module) => module !== undefined)];
}

/**
 * Files that run only in the browser: `'use client'` files, files under `public/`,
 * and files that nothing but such files import. Tests and scripts do not count as
 * importers. A `'use server'` file runs on the server, whoever imports it.
 */
function browserFiles(scans: readonly Scan[], files: readonly string[]): Set<string> {
  const all = new Set(files);
  const known = new Set(scans.map((scan) => scan.source.file));
  const imported = new Map<string, string[]>();
  const importers = new Map<string, string[]>();
  for (const scan of scans) {
    const from = scan.source.file;
    if (TEST_PATH_RE.test(from) || SCRIPT_PATH_RE.test(from)) continue;
    const root = packageRoot(from, all);
    for (const module of loadedModules(scan)) {
      // `@/` starts at the package of the importing file.
      const to = root && module.startsWith('@/')
        ? localFile(`${root}package.json`, `./src/${module.slice(2)}`, known) ??
          localFile(`${root}package.json`, `./${module.slice(2)}`, known)
        : localFile(from, module, known);
      if (!to) continue;
      imported.set(from, [...(imported.get(from) ?? []), to]);
      importers.set(to, [...(importers.get(to) ?? []), from]);
    }
  }
  const server = new Set(scans.filter((scan) => hasDirective(scan.source, 'use server')).map((scan) => scan.source.file));
  const marked = new Set(scans.filter(({ source }) =>
    !server.has(source.file) &&
    (hasDirective(source, 'use client') || source.file.startsWith(`${packageRoot(source.file, all)}public/`)))
    .map((scan) => scan.source.file));
  // Take all that marked files reach, then drop what something else imports too. This also holds for circles.
  const browser = new Set(marked);
  for (const file of browser) {
    for (const next of imported.get(file) ?? []) if (!server.has(next)) browser.add(next);
  }
  let dropped = true;
  while (dropped) {
    dropped = false;
    for (const file of browser) {
      if (!marked.has(file) && importers.get(file)!.some((from) => !browser.has(from))) {
        browser.delete(file);
        dropped = true;
      }
    }
  }
  return browser;
}

/** Where one `replaces` text shows, or `undefined` when the source cannot show it. */
/** What a package-free process's env reader does by hand, having no core to do it with. */
const ENV_READER_TEXTS = new Set([
  'process.env parsing', 'parseInt(process.env.X)', 'fs.readFileSync(process.env.*_FILE)', 'untyped process.env access',
]);

const TABLE_COPY_HINT = 'Declare the table once with defineTable from @agent-fabric/core/db.';

function handWrittenTableCopies(scans: readonly Scan[]): Array<{ file: string; line: number }> {
  const t = getTs();
  const perScan = scans.map((scan) => {
    const pg: Array<{ line: number; name: string | undefined }> = [];
    const sqlite: Array<{ line: number; name: string | undefined }> = [];
    walkNodes(scan.source.ast, (node) => {
      if (!t.isCallExpression(node)) return;
      const target = callee(node);
      if (target !== 'pgTable' && target !== 'sqliteTable') return;
      const entry = { line: lineOf(node), name: resolveExprText(node.arguments[0]) };
      if (target === 'pgTable') pg.push(entry);
      else sqlite.push(entry);
    });
    return { file: scan.source.file, pg, sqlite };
  });

  const pgNames = new Set<string>();
  const sqliteNames = new Set<string>();
  for (const item of perScan) {
    for (const call of item.pg) if (call.name) pgNames.add(call.name);
    for (const call of item.sqlite) if (call.name) sqliteNames.add(call.name);
  }
  const shared = new Set([...pgNames].filter((name) => sqliteNames.has(name)));

  const findings: Array<{ file: string; line: number }> = [];
  for (const item of perScan) {
    if (item.pg.length > 0 && item.sqlite.length > 0) {
      findings.push({ file: item.file, line: item.pg[0]!.line });
      continue;
    }
    const match = [...item.pg, ...item.sqlite].find((call) => call.name !== undefined && shared.has(call.name));
    if (match) findings.push({ file: item.file, line: match.line });
  }
  return findings;
}

function search(text: string, context: Context): AlignmentFinding[] | undefined {
  const at = (file: string, line: number): AlignmentFinding => ({ replaces: text, file, line });
  const own = context.scans.filter(({ source }) =>
    context.entry.area === TEST_AREA || (!TEST_PATH_RE.test(source.file) && !SCRIPT_PATH_RE.test(source.file)));

  if (text === 'hand-written pgTable / sqliteTable copies') {
    return handWrittenTableCopies(own).map((found) => ({
      ...at(found.file, found.line),
      hint: TABLE_COPY_HINT,
    }));
  }

  const route = ROUTES[text];
  if (route) {
    return own.flatMap((scan) => {
      const lines = matchingRouteLines(scan, route);
      return lines.length > 0 && !reachesEntry(scan, context) ? [at(scan.source.file, lines[0]!)] : [];
    });
  }
  if (text === 'hand-written openapi.json') {
    return context.files
      .filter((path) => !TEST_PATH_RE.test(path) && !SCRIPT_PATH_RE.test(path) && isOpenApiJson(context.dir, path))
      .map((path) => at(path, 1));
  }
  if (text === 'shadcn/ui duplicates') {
    return own.flatMap((scan) => shadcnDuplicateLines(scan).slice(0, 1).map((line) => at(scan.source.file, line)));
  }
  if (text === 'drizzle-kit migrate') {
    const pkgFindings = context.files
      .filter((path) => /(?:^|\/)package\.json$/.test(path) && !TEST_PATH_RE.test(path) && !SCRIPT_PATH_RE.test(path))
      .flatMap((path) => {
        try {
          const raw = readFileSync(join(context.dir, path), 'utf8');
          const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
          const scripts = isObject(parsed?.scripts) ? Object.values(parsed.scripts) : [];
          if (!scripts.some((cmd) => typeof cmd === 'string' && /\bdrizzle-kit\s+migrate\b/.test(cmd))) return [];
          const lineIdx = raw.split('\n').findIndex((line) => /\bdrizzle-kit\s+migrate\b/.test(line));
          return [at(path, lineIdx >= 0 ? lineIdx + 1 : 1)];
        } catch {
          return [];
        }
      });
    const codeFindings = own.flatMap((scan) => DETECTORS[text]!(scan).slice(0, 1).map((line) => at(scan.source.file, line)));
    return [...pkgFindings, ...codeFindings];
  }
  if (text === 'sessions without createSqlSessionStore') {
    const hasStore = own.some(({ imports }) => imports.some((item) => takesCore(item, new Set([SESSION_STORE]))));
    return own.flatMap((scan) => sessionsWithoutStore(scan, hasStore).slice(0, 1).map((line) => at(scan.source.file, line)));
  }
  const detector = DETECTORS[text] ?? (PACKAGE_NAME_RE.test(text) ? packages([text]) : undefined);
  if (!detector) return undefined;
  // `safe-fetch` protects a server, so a fetch in the browser is no own version.
  // A browser button that asks the server to revoke is no own revocation either.
  // A timer in the browser is no job runner.
  const browser = text === 'raw fetch()' || text === 'own session revocation' || text === 'custom setInterval task loops' ? browserFiles(context.scans, context.files) : new Set<string>();
  // One finding per file and text is enough to act on.
  const readers = ENV_READER_TEXTS.has(text) ? context.readers : new Set<string>();
  return own.filter(({ source }) => !browser.has(source.file) && !readers.has(source.file)).flatMap((scan) => detector(scan).slice(0, 1).map((line) => at(scan.source.file, line)));
}

// ── sign-on routes ─────────────────────────────────────────────────────────

const SIGN_ON = '/api/auth/oidc';
const SIGN_ON_ROUTES = ['login', 'callback', 'logout'].map((step) => `${SIGN_ON}/${step}`);
const HANDLERS = 'createOidcHandlers';

const makesHandlers = (item: Imported): boolean => item.name === HANDLERS && item.module.startsWith('@agent-fabric/core');

/**
 * Whether a Next route file answers `address`. A file for that very address does;
 * a catch-all above it does when it reaches what `makes` names.
 */
export function routeFileAnswers(
  scan: Scan, address: string, scans: readonly Scan[], files: ReadonlySet<string>, makes: (item: Imported) => boolean,
): boolean {
  const { file } = scan.source;
  const route = /^(?:src\/)?(?:app\/(.*\/)?route|pages\/(.*))\.[cm]?[jt]sx?$/.exec(file.slice(packageRoot(file, files).length));
  if (!route) return false;
  const segments = (route[1] ?? route[2] ?? '').split('/')
    .filter((segment) => segment && segment !== 'index' && !/^(\(.*\)|@.*)$/.test(segment));
  const wanted = address.slice(1).split('/');
  const rest = segments.findIndex((segment) => /^\[\[?\.\.\./.test(segment));
  const matches = (segment: string, i: number): boolean => segment === wanted[i] || /^\[[^.]/.test(segment);
  const literal = rest < 0 ? segments : segments.slice(0, rest);
  if (literal.length === wanted.length && literal.every((segment, i) => segment === wanted[i]) &&
    (rest < 0 || segments[rest]!.startsWith('[['))) return true;
  const catchAll = rest < 0
    ? segments.length === wanted.length && segments.every(matches)
    : segments.slice(0, rest).every(matches) && (rest < wanted.length || segments[rest]!.startsWith('[['));
  return catchAll && reached(scan, scans).some((next) => next.imports.some(makes));
}

/** A file and what it imports locally. */
export function reached(start: Scan, scans: readonly Scan[]): Scan[] {
  const byFile = new Map(scans.map((scan) => [scan.source.file, scan]));
  const known = new Set(byFile.keys());
  const seen = new Set<Scan>([start]);
  for (const scan of seen) {
    for (const module of loadedModules(scan)) {
      const next = byFile.get(localFile(scan.source.file, module, known) ?? '');
      if (next) seen.add(next);
    }
  }
  return [...seen];
}

/**
 * The addresses a program's source answers: texts and patterns that are a path.
 * A full URL or a redirect address says where to go, not what is answered.
 */
export function programPaths(scans: readonly Scan[]): string[] {
  const t = getTs();
  const paths: string[] = [];
  for (const { source } of scans) {
    walkNodes(source.ast, (node) => {
      const text = t.isRegularExpressionLiteral(node)
        ? node.text.slice(1, node.text.lastIndexOf('/')).replace(/\\\//g, '/').replace(/^\^|\$$/g, '')
        : stringText(node);
      if (text !== undefined && !/redirect|callbackUrl/i.test(holderName(node))) {
        paths.push(text.replace(/^(?:GET|POST) /, ''));
      }
    });
  }
  return paths;
}

/** A prefix or pattern that takes every address below sign-on. */
export const BELOW_SIGN_ON_RE = /^\/api\/auth(?:\/oidc\/(?:$|\*|:|\(|\.\*)|\/\*)/;

/** The scan of `walk.start` of af-verify.json, when the service has its own start program. */
export function startProgram(dir: string, scans: readonly Scan[], errors: string[]): Scan | undefined {
  try {
    const config = JSON.parse(readFileSync(join(dir, 'af-verify.json'), 'utf8')) as { walk?: { start?: unknown } } | null;
    if (config?.walk?.start === undefined) return undefined;
  } catch {
    // No file, or one that `loadAnswers` reports.
    return undefined;
  }
  try {
    const file = relative(resolve(dir), startArgs(resolve(dir), 0)[0]!).replace(/\\/g, '/');
    return scans.find((scan) => scan.source.file === file);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/** Where the service makes core's sign-on handlers, and which of their addresses it does not answer. */
function signOnRoutes(dir: string, scans: readonly Scan[], files: readonly string[], errors: string[]):
  { places: AlignmentFinding[]; missing: string[] } {
  const running = scans.filter(({ source }) => !TEST_PATH_RE.test(source.file) && !SCRIPT_PATH_RE.test(source.file));
  const places = running.flatMap((scan) =>
    scan.imports.filter(makesHandlers).slice(0, 1).map((item) => ({ replaces: HANDLERS, file: scan.source.file, line: item.line })));
  if (places.length === 0) return { places, missing: [] };
  const known = new Set(files);
  const start = startProgram(dir, scans, errors);
  const paths = start ? programPaths(reached(start, scans)) : [];
  const missing = SIGN_ON_ROUTES.filter((address) =>
    !running.some((scan) => routeFileAnswers(scan, address, scans, known, makesHandlers)) &&
    !paths.some((path) => path.replace(/\/?(?:\?.*)?$/, '') === address || BELOW_SIGN_ON_RE.test(path)));
  return { places, missing };
}

// ── af-verify.json ─────────────────────────────────────────────────────────

export interface Exception {
  reason: string;
  coreLacks: string;
  approvedBy: string;
  /** Paths or `dir/*`; empty for what the source does not show. `undefined` when missing or malformed. */
  files?: string[];
}

interface Answers {
  noPlace: Map<string, string>;
  exceptions: Map<string, Exception>;
  sameRules: Map<string, string>;
  errors: string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const filled = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

function loadAnswers(dir: string): Answers {
  const answers: Answers = { noPlace: new Map(), exceptions: new Map(), sameRules: new Map(), errors: [] };
  const fail = (message: string): void => {
    answers.errors.push(`af-verify.json: ${message}`);
  };
  const path = join(dir, 'af-verify.json');
  if (!existsSync(path)) return answers;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    answers.errors.push(`invalid af-verify.json: ${error instanceof Error ? error.message : String(error)}`);
    return answers;
  }
  const alignment = isObject(parsed) ? parsed.alignment : undefined;
  if (alignment === undefined) return answers;
  if (!isObject(alignment)) {
    fail('alignment must be an object');
    return answers;
  }
  for (const key of Object.keys(alignment)) {
    if (!['noPlace', 'exceptions', 'sameRules'].includes(key)) {
      fail(`unknown key alignment.${key} (noPlace, exceptions, sameRules)`);
    }
  }
  for (const key of ['noPlace', 'sameRules'] as const) {
    const map = alignment[key] ?? {};
    if (!isObject(map)) {
      fail(`alignment.${key} must be an object of id to text`);
      continue;
    }
    for (const [id, value] of Object.entries(map)) {
      const text = filled(value);
      if (!text) fail(`alignment.${key}.${id} must be a non-empty text`);
      answers[key].set(id, text ?? '');
    }
  }
  parseExceptions(alignment.exceptions, 'alignment', answers.exceptions, fail);
  return answers;
}

/** The `exceptions` list of one section of af-verify.json; every check that takes exceptions reads this form. */
export function parseExceptions(
  value: unknown,
  section: string,
  exceptions: Map<string, Exception>,
  fail: (message: string) => void,
): void {
  const list = value ?? [];
  if (!Array.isArray(list)) {
    fail(`${section}.exceptions must be a list`);
    return;
  }
  for (const entry of list as unknown[]) {
    const id = isObject(entry) ? filled(entry.id) : undefined;
    if (!isObject(entry) || !id) {
      fail(`every ${section}.exceptions entry needs an id`);
      continue;
    }    const missing = ['reason', 'coreLacks', 'approvedBy'].filter((field) => !filled(entry[field]));
    if (missing.length > 0) fail(`exception for "${id}" requires ${missing.join(', ')}`);
    const files = Array.isArray(entry.files) && entry.files.every(filled)
      ? (entry.files as string[]).map((file) => file.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
      : undefined;
    if (!files) fail(`exception for "${id}" requires files (a list of paths or dir/*; [] for what is not in the source)`);
    if (exceptions.has(id)) fail(`exception for "${id}" is listed twice`);
    exceptions.set(id, {
      ...(files ? { files } : {}),
      reason: filled(entry.reason) ?? '',
      coreLacks: filled(entry.coreLacks) ?? '',
      approvedBy: filled(entry.approvedBy) ?? '',
    });
  }
}

export const complete = (exception: Exception | undefined): exception is Exception =>
  exception !== undefined && Boolean(exception.reason && exception.coreLacks && exception.approvedBy && exception.files);

/** A path names one file; `dir/*` the files directly in that directory. */
export const names = (path: string, file: string): boolean =>
  path.endsWith('/*') ? dirname(file) === path.slice(0, -'/*'.length) : file === path;

function sameRulesProblem(dir: string, file: string): string | undefined {
  const path = resolve(dir, file);
  if (relative(resolve(dir), path).startsWith('..')) return 'must be a file inside the service';
  if (!SAME_RULES_EXTENSIONS.has(extname(path))) return 'must name a Go or Python file';
  return existsSync(path) && statSync(path).isFile() ? undefined : `${file} does not exist`;
}

// ── judging ────────────────────────────────────────────────────────────────

function declaredName(dir: string): string | undefined {
  const read = (file: string): string => {
    try {
      return readFileSync(join(dir, file), 'utf8');
    } catch {
      return '';
    }
  };
  let name: string | undefined;
  try {
    name = (JSON.parse(read('package.json')) as { name?: string }).name;
  } catch {
    name = undefined;
  }
  return name ??
    /^module\s+(?:\S*\/)?(\S+)/m.exec(read('go.mod'))?.[1] ??
    /^name\s*=\s*["']([^"']+)["']/m.exec(read('pyproject.toml'))?.[1];
}

const serviceName = (dir: string): string => declaredName(dir) ?? basename(resolve(dir));

// ── OAuth authorization server ─────────────────────────────────────────────

/** Metadata (RFC 8414, OpenID Connect discovery) and the authorize and token endpoints. */
const AUTHORIZATION_SERVER_PATH =
  '\\/(?:\\.well-known\\/(?:oauth-authorization-server|openid-configuration)|(?:api\\/(?:v\\d+\\/)?)?oauth2?\\/(?:authorize|token))(?![\\w-])';
const AUTHORIZATION_SERVER_PATH_RE = new RegExp(`^${AUTHORIZATION_SERVER_PATH}`);
/** Go and Python are not parsed: a quoted path, with or without its method. Not a whole URL or a path joined onto one. */
const AUTHORIZATION_SERVER_TEXT_RE = new RegExp(`(?<!\\+\\s*)["'\`](?:[A-Z]+ )?${AUTHORIZATION_SERVER_PATH}`);
const OTHER_TEST_FILE_RE = /(?:_test\.(?:go|py)|(?:^|\/)test_[^/]*\.py)$/;

/** The path is served here: declared, compared with a request path, or rewritten from. */
function servesPath(node: ts.Node): boolean {
  const t = getTs();
  if (!AUTHORIZATION_SERVER_PATH_RE.test(literalText(node) ?? '')) return false;
  const parent = node.parent;
  return declaresRoute(node) || comparedWith(parent).includes(node as ts.Expression) ||
    (t.isPropertyAssignment(parent) && parent.initializer === node && parent.name.getText() === 'source');
}

/** The first place where the service serves an authorization server endpoint. */
function authorizationServer(dir: string, scans: readonly Scan[], files: readonly string[]): NoPlaceFacts['authorizationServer'] {
  const running = (file: string): boolean => !TEST_PATH_RE.test(file) && !SCRIPT_PATH_RE.test(file);
  const route: RouteSpec = { kind: 'api', pattern: AUTHORIZATION_SERVER_PATH_RE };
  for (const scan of scans.filter(({ source }) => running(source.file))) {
    const lines = matchingRouteLines(scan, route);
    walkNodes(scan.source.ast, (node) => {
      if (servesPath(node)) lines.push(scan.source.ast.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    });
    if (lines.length > 0) return { file: scan.source.file, line: lines[0]! };
  }
  for (const file of files.filter((path) => SAME_RULES_EXTENSIONS.has(extname(path)) && running(path) && !OTHER_TEST_FILE_RE.test(path))) {
    const index = readFileSync(join(dir, file), 'utf8').split('\n').findIndex((line) => AUTHORIZATION_SERVER_TEXT_RE.test(line));
    if (index >= 0) return { file, line: index + 1 };
  }
  return undefined;
}

/** One state per catalogue entry, and what is wrong. */
export function checkAlignment(
  dir: string,
  catalogue: readonly CatalogueEntry[],
  coreVersion?: string,
  noPlaceAllow: readonly string[] = NO_PLACE_ALLOW,
): AlignmentReport {
  const allowNoPlace = new Set(noPlaceAllow);
  const files = collectFiles(dir);
  const hasPackageJson = files.includes('package.json');
  const scans = parseSources(dir, files).map((source) => ({ source, imports: importsOf(source) }));
  const answers = loadAnswers(dir);
  const errors = [...answers.errors];
  for (const scan of scans) errors.push(...sourceParseErrors(scan.source));
  const processes = loadProcesses(dir);
  errors.push(...processes.errors.map((message) => `af-verify.json: ${message}`));
  const readers = new Set(processes.readers.keys());

  const ids = new Set(catalogue.map((entry) => entry.id));
  for (const [list, map] of [['noPlace', answers.noPlace], ['exceptions', answers.exceptions], ['sameRules', answers.sameRules]] as const) {
    for (const id of map.keys()) {
      if (!ids.has(id)) errors.push(`af-verify.json: unknown id "${id}" in alignment.${list}; the installed core has no such entry`);
    }
  }

  const signOn = signOnRoutes(dir, scans, files, errors);
  const facts: NoPlaceFacts = { declaredName: declaredName(dir), authorizationServer: authorizationServer(dir, scans, files) };

  const bindings: Bindings = {
    byFile: new Map(scans.map((scan) => [scan.source.file, scan])),
    known: new Set(scans.map((scan) => scan.source.file)),
    allFiles: new Set(files),
  };

  const entries = catalogue.map((entry): AlignmentItem => {
    const used = scans
      .filter(({ source }) =>
        (entry.area === TEST_AREA || TEST_ALLOWED_IDS.has(entry.id) || !TEST_PATH_RE.test(source.file)) &&
        (SCRIPT_AREAS.has(entry.area) || !SCRIPT_PATH_RE.test(source.file)))
      .flatMap((scan) => {
        const line = scan.imports.find((item) => takes(entry, item))?.line ??
          (entry.id === 'mcp-client' ? assistantWithServers(scan.source, scan.imports) : undefined) ??
          CONFIGURED_USE[entry.id]?.(scan, bindings)[0];
        return line === undefined ? [] : [`${scan.source.file}:${line}`];
      });

    const context: Context = { dir, scans, files, entry, readers };
    const own: AlignmentFinding[] = [];
    const notSearched: string[] = [];
    for (const text of entry.replaces) {
      const found = search(text, context);
      if (found) own.push(...found);
      else notSearched.push(text);
    }
    const extraWork = WORK_DETECTORS[entry.id]?.(context) ?? [];
    for (const finding of extraWork) {
      if (!own.some((existing) => existing.file === finding.file && existing.line === finding.line && existing.replaces === finding.replaces)) {
        own.push(finding);
      }
    }

    const noPlace = answers.noPlace.get(entry.id);
    const refusal = NO_PLACE_CONDITIONS[entry.id]?.(facts);
    const noPlaceAllowed = noPlace !== undefined && allowNoPlace.has(entry.id) && refusal === undefined;
    const exception = answers.exceptions.get(entry.id);
    let sameRules = answers.sameRules.get(entry.id);
    if (sameRules) {
      const problem = sameRulesProblem(dir, sameRules);
      if (problem) {
        errors.push(`af-verify.json: alignment.sameRules.${entry.id} ${problem}`);
        sameRules = undefined;
      }
    }
    const mustHave = entry.required || (Boolean(entry.everyService) && hasPackageJson);
    const workPresent = own.length > 0 || (WORK_APPLICABLE[entry.id]?.(facts) ?? false);
    const notApplicable = !mustHave && hasWorkRule(entry.id) && used.length === 0 && !workPresent && !sameRules;
    const item = (state: AlignmentState, more: Partial<AlignmentItem> = {}): AlignmentItem => ({
      id: entry.id, area: entry.area, required: entry.required, state, used, own, notSearched,
      ...(sameRules ? { sameRules } : {}), ...more,
    });

    if (notApplicable) {
      if (noPlace !== undefined) errors.push(`noPlace "${entry.id}" is not needed (no such work in service); remove it`);
      if (exception !== undefined) errors.push(`exception for "${entry.id}" is not needed (no such work in service); remove it`);
      return item('not-applicable');
    }

    if (noPlace !== undefined) {
      if (exception) errors.push(`"${entry.id}" has both noPlace and an exception; keep one`);
      if (sameRules) errors.push(`"${entry.id}" has both noPlace and sameRules; keep one`);
      if (mustHave) errors.push(`noPlace "${entry.id}" is a required entry; use it, or add an approved exception`);
      else if (used.length > 0) errors.push(`noPlace "${entry.id}" is in use (${used[0]}); remove it`);
      else if (own.length > 0) errors.push(`noPlace "${entry.id}" has an own version (${own[0]!.file}:${own[0]!.line}); remove it`);
      else if (!noPlaceAllowed) {
        const why = allowNoPlace.has(entry.id) ? refusal : 'is not on the reviewed allow-list';
        errors.push(`noPlace "${entry.id}" ${why}; use the core part, or add an approved exception`);
      }
    }

    // Missing sign-on routes are answered under the entry that brings the handlers.
    const routes = Object.values(entry.exports).some((names) => names.includes(HANDLERS)) ? signOn : { places: [], missing: [] };
    const unrouted = routes.missing.length > 0 ? routes.places : [];
    let routeErrors = routes.missing.map((address) =>
      `no sign-on route ${address} (${routes.places.map((found) => `${found.file}:${found.line}`).join(', ')} uses ${HANDLERS}). ` +
      `Add the route, or add an approved exception for "${entry.id}" (reason, coreLacks, approvedBy, files)`);

    let uncovered = own;
    if (complete(exception)) {
      const paths = exception.files!;
      uncovered = own.filter((found) => !paths.some((path) => names(path, found.file)));
      if (paths.some((path) => unrouted.some((found) => names(path, found.file)))) routeErrors = [];
      for (const path of paths) {
        if (![...own, ...unrouted].some((found) => names(path, found.file))) {
          errors.push(`exception for "${entry.id}": no own version in ${path}; remove it from files`);
        }
      }
      // Where the source can show every own version and shows none, the exception is stale.
      if (used.length > 0 && own.length === 0 && unrouted.length === 0 && notSearched.length === 0) {
        errors.push(`exception for "${entry.id}" is not needed: core's part is used and no own version is left; remove it`);
      } else if (uncovered.length === 0 && routeErrors.length === 0) {
        return item('excepted', exception);
      }
    }
    errors.push(...routeErrors);
    if (uncovered.length > 0) {
      const places = uncovered.map((found) => `${found.file}:${found.line} (${found.replaces})`).join(', ');
      const hints = [...new Set(uncovered.map((found) => found.hint).filter((hint): hint is string => Boolean(hint)))];
      const guidance = hints.length > 0 ? ` ${hints.join(' ')}` : '';
      errors.push(`own version of "${entry.id}": ${places}. Use core, or add an approved exception (reason, coreLacks, approvedBy, files)${guidance}`);
      return item('own');
    }
    if (used.length > 0) return item('used');
    if (sameRules) return item('same-rules');
    if (noPlace !== undefined && !mustHave && !exception) {
      if (noPlaceAllowed) return item('no-place', { reason: noPlace });
      return item('unanswered');
    }
    const how = mustHave ? 'required: use it, or add an approved exception' : 'use it, or give alignment.noPlace a reason';
    errors.push(`unanswered "${entry.id}": ${how}. Applies when: ${entry.appliesWhen}`);
    return item('unanswered');
  });

  return {
    kind: 'af-alignment-report',
    service: serviceName(dir),
    ...(coreVersion ? { coreVersion } : {}),
    entries,
    errors,
  };
}

const COLUMNS: ReadonlyArray<[AlignmentState, string]> = [
  ['used', 'used'], ['own', 'own'], ['excepted', 'excepted'], ['no-place', 'no place'],
  ['same-rules', 'same rules'], ['not-applicable', 'not applicable'], ['unanswered', 'unanswered'],
];

export function formatAlignmentTable(report: AlignmentReport): string {
  const areas = [...new Set(report.entries.map((entry) => entry.area))];
  return [
    `alignment: ${report.service}${report.coreVersion ? ` (core ${report.coreVersion})` : ''}`,
    `| area | ${COLUMNS.map(([, title]) => title).join(' | ')} |`,
    `| --- |${' ---: |'.repeat(COLUMNS.length)}`,
    ...areas.map((area) => {
      const counts = COLUMNS.map(([state]) => report.entries.filter((e) => e.area === area && e.state === state).length);
      return `| ${area} | ${counts.join(' | ')} |`;
    }),
  ].join('\n');
}

/** One column per service, then what two or more keep for themselves: candidates for core. */
export function compareAlignmentReports(reports: readonly AlignmentReport[]): string {
  const rows = new Map<string, string>();
  for (const report of reports) for (const entry of report.entries) rows.set(entry.id, entry.area);
  const find = (report: AlignmentReport, id: string): AlignmentItem | undefined => report.entries.find((entry) => entry.id === id);

  const candidates: string[] = [];
  for (const id of rows.keys()) {
    const holders = reports.filter((report) => ['own', 'excepted'].includes(find(report, id)?.state ?? ''));
    if (holders.length < 2) continue;
    candidates.push(`- ${id}: ${holders.map((report) => report.service).join(', ')}`);
    for (const report of holders) {
      const lacks = find(report, id)!.coreLacks;
      if (lacks) candidates.push(`    ${report.service}: core lacks ${lacks}`);
    }
  }
  return [
    `| area | entry | ${reports.map((report) => report.service).join(' | ')} |`,
    `| --- | --- |${' --- |'.repeat(reports.length)}`,
    ...[...rows].map(([id, area]) => `| ${area} | ${id} | ${reports.map((report) => find(report, id)?.state ?? '-').join(' | ')} |`),
    '',
    'candidates for core (own version or exception in two or more services):',
    ...(candidates.length > 0 ? candidates : ['none']),
  ].join('\n');
}

/** The comparison of saved JSON reports, or `undefined` when none of the files is one. */
export function compareAlignmentReportFiles(files: readonly string[]): string | undefined {
  const reports = files.map((file): AlignmentReport | undefined => {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<AlignmentReport>;
      return parsed.kind === 'af-alignment-report' && Array.isArray(parsed.entries) ? (parsed as AlignmentReport) : undefined;
    } catch {
      return undefined;
    }
  });
  if (reports.every((report) => report === undefined)) return undefined;
  const other = files.find((_, index) => !reports[index]);
  if (other) throw new Error(`${other} holds no alignment report; save it with --alignment --report <file>`);
  return compareAlignmentReports(reports as AlignmentReport[]);
}

export async function loadCatalogue(dir: string): Promise<{ catalogue: CatalogueEntry[]; version?: string }> {
  let path: string | undefined;
  for (const from of [join(resolve(dir), 'package.json'), import.meta.url]) {
    try {
      path = createRequire(from).resolve('@agent-fabric/core/contract');
      break;
    } catch {
      // Try the next place.
    }
  }
  if (!path) {
    throw new Error('cannot load @agent-fabric/core/contract; install @agent-fabric/core 0.4.3 or newer in the service or next to af-verify');
  }
  const { catalogue } = (await import(pathToFileURL(path).href)) as { catalogue?: CatalogueEntry[] };
  if (!catalogue) throw new Error('the installed @agent-fabric/core has no catalogue; install 0.4.3 or newer');
  let version: string | undefined;
  for (let current = dirname(path); current !== dirname(current); current = dirname(current)) {
    const manifest = join(current, 'package.json');
    if (!existsSync(manifest)) continue;
    version = (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version;
    break;
  }
  return { catalogue, ...(version ? { version } : {}) };
}

export function alignmentCheck(dir: string, options: AlignmentCheckOptions = {}): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'alignment', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const { catalogue, version } = await loadCatalogue(dir);
      const report = checkAlignment(dir, catalogue, version, options.noPlaceAllow);
      if (options.reportFile) {
        mkdirSync(dirname(resolve(options.reportFile)), { recursive: true });
        writeFileSync(options.reportFile, `${JSON.stringify(report, null, 2)}\n`);
      }
      const ok = report.errors.length === 0;
      const output = [...report.errors.map((error) => `FAIL ${error}`), formatAlignmentTable(report)].join('\n');
      return result(ok, ok ? undefined : `${report.errors.length} error(s)`, output);
    } catch (error) {
      return result(false, 'could not run', error instanceof Error ? error.message : String(error));
    }
  };
}
