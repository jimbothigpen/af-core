/**
* `model-roles`: every service that depends on core offers every standard model
* role in settings, web interface or not, even when it has no use for it.
*
* `defineModelRoles(service, { own })` always includes `STANDARD_MODEL_ROLES`;
* `defineRoleCatalogue` and `defineServiceRoles` do not, so their role list is
* read and compared with the standard keys. Only an approved exception in
* af-verify.json (`modelRoles.exceptions`: `id`, `reason`, `approvedBy`) leaves
* one out.
*/

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import type * as ts from 'typescript';
import {
SCRIPT_PATH_RE, TEST_PATH_RE, collectFiles, importsOf, parseSources, walkNodes, type Scan,
} from './alignment.js';
import type { CheckFn, CheckResult } from './exec.js';

const require = createRequire(import.meta.url);
let typescript: typeof ts | undefined;
const getTs = (): typeof ts => (typescript ??= require('typescript') as typeof ts);

const CORE = '@agent-fabric/core';
const BUILDER = 'defineModelRoles';
const CATALOGUE_BUILDERS = ['defineRoleCatalogue', 'defineServiceRoles'] as const;
const STANDARD_LIST = 'STANDARD_MODEL_ROLES';

/** `STANDARD_MODEL_ROLES` of `@agent-fabric/core/ai`, by key. */
const STANDARD = [
'agent', 'utility', 'embedding', 'reranker', 'decision', 'stt', 'tts', 'ocr', 'pii_guard',
] as const;

const IDS: ReadonlySet<string> = new Set<string>(STANDARD);

const isObject = (value: unknown): value is Record<string, unknown> =>
typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether the service depends on core; a web interface is not needed. */
function applies(files: readonly string[], dir: string): boolean {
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
return declared.has(CORE);
}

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

/** The role keys an argument names, and whether it brings `STANDARD_MODEL_ROLES` in. */
interface Declared {
keys: Set<string>;
standard: boolean;
}

/** The keys of one definition or name: a string, or an entry with a string `key`. */
function addDefinition(node: ts.Expression, declared: Declared): void {
const t = getTs();
const value = unwrap(node);
if (t.isStringLiteral(value) || t.isNoSubstitutionTemplateLiteral(value)) declared.keys.add(value.text);
else if (t.isObjectLiteralExpression(value)) {
for (const property of value.properties) {
if (!t.isPropertyAssignment(property)) continue;
const name = property.name.getText();
if (name !== 'key') continue;
const key = unwrap(property.initializer);
if (t.isStringLiteral(key) || t.isNoSubstitutionTemplateLiteral(key)) declared.keys.add(key.text);
}
}
}

/** What the array argument of a role builder gives, following spreads of constants of the same file. */
function readList(expression: ts.Expression, declared: Declared, seen = new Set<ts.Node>()): void {
const t = getTs();
const node = unwrap(expression);
if (seen.has(node)) return;
seen.add(node);
if (t.isIdentifier(node)) {
const value = constant(node);
if (value) readList(value, declared, seen);
return;
}
if (!t.isArrayLiteralExpression(node)) return;
for (const element of node.elements) {
if (t.isSpreadElement(element)) {
const spread = unwrap(element.expression);
if (t.isIdentifier(spread) && spread.text === STANDARD_LIST) declared.standard = true;
else readList(element.expression, declared, seen);
} else {
addDefinition(element, declared);
}
}
}

/** What the running source declares: with `defineModelRoles`, the standard roles come along. */
function declaredRoles(running: readonly Scan[]): Declared {
const t = getTs();
const declared: Declared = { keys: new Set(), standard: false };
for (const { source, imports } of running) {
if (!imports.some((item) => item.module.startsWith(CORE))) continue;
// A renamed import keeps the local name.
const renamed = new Map<string, string>();
walkNodes(source.ast, (node) => {
if (t.isImportSpecifier(node) && node.propertyName && [BUILDER, ...CATALOGUE_BUILDERS].includes(node.propertyName.getText())) {
renamed.set(node.name.text, node.propertyName.getText());
}
});
walkNodes(source.ast, (node) => {
if (!t.isCallExpression(node) || node.arguments.length === 0) return;
const callee = node.expression;
const name = t.isPropertyAccessExpression(callee) ? callee.name.text : t.isIdentifier(callee) ? callee.text : '';
const builder = renamed.get(name) ?? name;
if (builder === BUILDER) declared.standard = true;
else if ((CATALOGUE_BUILDERS as readonly string[]).includes(builder) && node.arguments.length > 1) {
readList(node.arguments[1]!, declared);
}
});
}
return declared;
}

/** The approved exceptions of af-verify.json, by id. */
function loadExceptions(dir: string, errors: string[]): Set<string> {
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
const section = isObject(parsed) ? parsed.modelRoles : undefined;
if (section === undefined) return approved;
if (!isObject(section) || !Array.isArray(section.exceptions ?? []) || Object.keys(section).some((key) => key !== 'exceptions')) {
fail('modelRoles must be an object with a list "exceptions"');
return approved;
}
const seen = new Set<string>();
for (const entry of (section.exceptions ?? []) as unknown[]) {
const id = isObject(entry) && typeof entry.id === 'string' ? entry.id.trim() : '';
if (!isObject(entry) || !id) {
fail('every modelRoles.exceptions entry needs an id');
continue;
}
if (!IDS.has(id)) fail(`unknown id "${id}" in modelRoles.exceptions (${[...IDS].join(', ')})`);
if (seen.has(id)) fail(`exception "${id}" is listed twice`);
seen.add(id);
const missing = ['reason', 'approvedBy'].filter((field) => typeof entry[field] !== 'string' || !(entry[field] as string).trim());
if (missing.length > 0) fail(`exception "${id}" requires ${missing.join(', ')}`);
else if (IDS.has(id)) approved.add(id);
}
return approved;
}

const WHY =
'every service that depends on @agent-fabric/core offers every standard model role in settings, ' +
'web interface or not, even when it has no use for it. Declare them all with defineModelRoles ' +
'(it always includes the standard roles), pass them to defineRoleCatalogue or defineServiceRoles';

/** What is wrong; empty for a service that declares every standard role, or does not depend on core. */
export function checkModelRoles(dir: string): string[] {
const files = collectFiles(dir);
const scans = parseSources(dir, files).map((source) => ({ source, imports: importsOf(source) }));
const running = scans.filter(({ source }) => !TEST_PATH_RE.test(source.file) && !SCRIPT_PATH_RE.test(source.file));
if (!applies(files, dir)) return [];

const errors: string[] = [];
const approved = loadExceptions(dir, errors);
const declared = declaredRoles(running);
const how = (id: string): string =>
`or add an approved exception "${id}" to modelRoles.exceptions in af-verify.json (reason, approvedBy)`;
const lacking = declared.standard ? [] : STANDARD.filter((key) => !declared.keys.has(key));

for (const key of lacking) {
if (approved.has(key)) continue;
errors.push(`no standard model role "${key}": not declared. ${WHY}, ${how(key)}`);
}
for (const id of approved) {
if (!lacking.some((key) => key === id)) errors.push(`exception "${id}" is not needed: nothing is missing; remove it`);
}
return errors;
}

export function modelRolesCheck(dir: string): CheckFn {
return async (): Promise<CheckResult> => {
const started = Date.now();
const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
name: 'model-roles', ok, detail, output, durationMs: Date.now() - started,
});
try {
const errors = checkModelRoles(dir);
const output = errors.map((error) => `FAIL ${error}`).join('\n');
return result(errors.length === 0, errors.length ? `${errors.length} error(s)` : undefined, output);
} catch (error) {
return result(false, 'could not run', error instanceof Error ? error.message : String(error));
}
};
}
