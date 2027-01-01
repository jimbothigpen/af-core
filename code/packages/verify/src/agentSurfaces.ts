/**
 * `agent-surfaces`: every service serves the one Assistant with the settings
 * agent and the data agent, chat completions, the model list, AG-UI and A2A
 * (with its agent card) with core's handlers: those of `createServiceAgents`,
 * or the same ones taken from core directly. Importing a handler is not
 * serving it: a route file, or the service's own start program, has to use it.
 * Only an approved exception in af-verify.json (`agentSurfaces.exceptions`:
 * `id`, `reason`, `approvedBy`) leaves one out. It applies to the same services
 * as `settings-sections`.
 */

import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import type * as ts from 'typescript';
import {
  SCRIPT_PATH_RE, TEST_PATH_RE, collectFiles, importsOf, packageRoot, parseSources, programPaths,
  reached, startProgram, walkNodes, type Scan,
} from './alignment.js';
import type { CheckFn, CheckResult } from './exec.js';
import { usesCoreHandler, type CoreHandler } from './repo.js';
import { applies, loadExceptions } from './settingsSections.js';

const require = createRequire(import.meta.url);
let typescript: typeof ts | undefined;
const getTs = (): typeof ts => (typescript ??= require('typescript') as typeof ts);

const AGENT = '@agent-fabric/core/agent';

interface Surface extends CoreHandler {
  /** Exception id. */
  id: string;
  address: string;
  agent: string;
}

const surface = (id: string, address: string, agent: string, subpath: string, ...handlers: string[]): Surface =>
  ({ id, address, agent, module: `@agent-fabric/core/${subpath}`, handlers });

const ASSISTANT = '/api/assistant/chat';

const SURFACES: readonly Surface[] = [
  surface('settingsAgent', ASSISTANT, 'assistant', 'agent',
    'createAssistantEntryRoutes', 'createAssistantRoutes', 'createAssistantHandlers'),
  surface('dataAgent', ASSISTANT, 'assistant', 'agent',
    'createAssistantEntryRoutes', 'createDataAgentRoutes', 'createDataAgentHandlers'),
  surface('chatCompletions', '/api/v1/chat/completions', 'chatCompletions', 'protocol', 'createChatCompletionsHandler'),
  surface('models', '/api/v1/models', 'models', 'protocol', 'createModelsHandler'),
  surface('agui', '/api/ag-ui', 'agui', 'protocol', 'createAgUiHandler'),
  surface('a2a', '/api/a2a', 'a2a', 'a2a', 'createA2aHandler'),
  surface('agentCard', '/.well-known/agent-card.json', 'agentCard', 'a2a', 'createAgentCardHandler'),
];

const IDS: ReadonlySet<string> = new Set(SURFACES.map((item) => item.id));

const ROUTE_FILE_RE = /^(?:src\/)?(?:app\/(.*\/)?route|pages\/(.*))\.[cm]?[jt]sx?$/;

/**
 * How closely a route file's segments match an address, one digit per segment
 * (literal, `[x]`, `[...x]`, `[[...x]]`); the higher one wins, as in Next.js.
 * `undefined` when the file does not answer the address.
 */
function rank(segments: readonly string[], wanted: readonly string[]): string | undefined {
  let digits = '';
  for (const [i, segment] of segments.entries()) {
    if (segment.startsWith('[[...')) return `${digits}1`;
    if (segment.startsWith('[...')) return i < wanted.length ? `${digits}2` : undefined;
    if (i >= wanted.length) return undefined;
    if (segment === wanted[i]) digits += '4';
    else if (segment.startsWith('[')) digits += '3';
    else return undefined;
  }
  return segments.length === wanted.length ? digits : undefined;
}

/** Whether the route file that Next.js picks for the address, in any package, uses core's handler. */
function routeServes(dir: string, item: Surface, running: readonly Scan[], files: ReadonlySet<string>): boolean {
  const wanted = item.address.slice(1).split('/');
  const best = new Map<string, { rank: string; route: string }>();
  for (const { source } of running) {
    const root = packageRoot(source.file, files);
    const route = source.file.slice(root.length);
    const match = ROUTE_FILE_RE.exec(route);
    if (!match) continue;
    const segments = (match[1] ?? match[2] ?? '').split('/')
      .filter((segment) => segment && segment !== 'index' && !/^(\(.*\)|@.*)$/.test(segment));
    const found = rank(segments, wanted);
    if (found !== undefined && found > (best.get(root)?.rank ?? '')) best.set(root, { rank: found, route });
  }
  return [...best].some(([root, { route }]) => usesCoreHandler(join(dir, root), route, item));
}

/** Whether a start program calls a handler of core, or takes the address from `createServiceAgents`. */
function programUses(program: readonly Scan[], item: Surface): boolean {
  const t = getTs();
  const imported = (module: string, names: readonly string[]): boolean =>
    program.some((scan) => scan.imports.some((one) => one.module === module && names.includes(one.name ?? '')));
  const agents = imported(AGENT, ['createServiceAgents']);
  const direct = imported(item.module, item.handlers);
  let used = false;
  for (const { source } of program) {
    const aliases = new Set(item.handlers);
    walkNodes(source.ast, (node) => {
      if (t.isImportSpecifier(node) && item.handlers.includes(node.propertyName?.getText() ?? '')) aliases.add(node.name.text);
    });
    walkNodes(source.ast, (node) => {
      if (direct && t.isCallExpression(node) && t.isIdentifier(node.expression) && aliases.has(node.expression.text)) used = true;
      if (!agents) return;
      if (t.isPropertyAccessExpression(node) && node.name.text === item.agent) used = true;
      if (t.isBindingElement(node) && (node.propertyName ?? node.name).getText() === item.agent) used = true;
    });
  }
  return used;
}

/** The surfaces no route file and no start program serves with core. */
function missingSurfaces(dir: string, scans: readonly Scan[], running: readonly Scan[], files: readonly string[], errors: string[]): Surface[] {
  const known = new Set(files);
  const start = startProgram(dir, scans, errors);
  const program = start ? reached(start, scans) : [];
  const paths = new Set(programPaths(program).map((path) => path.replace(/\/?(?:\?.*)?$/, '')));
  return SURFACES.filter((item) => {
    const answered = paths.has(item.address) || (item.address === ASSISTANT && paths.has('/api/assistant'));
    return !routeServes(dir, item, running, known) && !(answered && programUses(program, item));
  });
}

/** What is wrong; empty for a service that serves everything, or has no web interface on core. */
export function checkAgentSurfaces(dir: string): string[] {
  const files = collectFiles(dir);
  const errors: string[] = [];
  // A manifest that cannot be read or parsed must not make the service look like none.
  for (const file of files.filter((one) => basename(one) === 'package.json' && !TEST_PATH_RE.test(one))) {
    const text = readFileSync(join(dir, file), 'utf8');
    try {
      JSON.parse(text);
    } catch (error) {
      errors.push(`invalid ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length > 0) return errors;

  const scans = parseSources(dir, files).map((source) => ({ source, imports: importsOf(source) }));
  const running = scans.filter(({ source }) => !TEST_PATH_RE.test(source.file) && !SCRIPT_PATH_RE.test(source.file));
  if (!applies(dir, files, running)) return [];

  const approved = loadExceptions(dir, 'agentSurfaces', IDS, errors);
  const missing = missingSurfaces(dir, scans, running, files, errors);
  for (const { id, address, handlers, module } of missing) {
    if (approved.has(id)) continue;
    errors.push(`no ${id} at ${address}: no route or start program serves it with core. ` +
      `Mount createServiceAgents of ${AGENT}, or ${handlers.join(' or ')} of ${module}, ` +
      `or add an approved exception "${id}" to agentSurfaces.exceptions in af-verify.json (reason, approvedBy)`);
  }
  for (const id of approved) {
    if (!missing.some((item) => item.id === id)) {
      errors.push(`exception "${id}" is not needed: nothing is missing; remove it`);
    }
  }
  return errors;
}

export function agentSurfacesCheck(dir: string): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'agent-surfaces', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const errors = checkAgentSurfaces(dir);
      const output = errors.map((error) => `FAIL ${error}`).join('\n');
      return result(errors.length === 0, errors.length ? `${errors.length} error(s)` : undefined, output);
    } catch (error) {
      return result(false, 'could not run', error instanceof Error ? error.message : String(error));
    }
  };
}
