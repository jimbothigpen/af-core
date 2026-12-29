/**
 * The contract for MCP tools every `af-*` service shares, so tools of all
 * services look and behave alike to an agent. `createMcpHandler` warns in
 * development when a tool breaks a rule.
 */

import { z } from 'zod';
import { listContract } from './http.js';
import { rightsContract, rightVerbs } from './rights.js';

/**
 * - `name`: `<short service name>_<object or verb>`, small letters, short.
 * - `description`: at most 200 characters; says what comes back.
 * - `annotations`: `readOnlyHint`, `destructiveHint`, `idempotentHint` are set and fit the needed right.
 * - `input`: the input object refuses unknown fields.
 * - `fields`: the same word for the same thing.
 * - `list`: a list answers `items` and `nextCursor`.
 * - `scopes`: `<short name>:<thing>:<verb>` with a verb of `rightVerbs`, or `<short name>:admin`.
 * - `errors`: a refusal carries a code from `errorCodes`.
 */
export type McpRule = 'name' | 'description' | 'annotations' | 'input' | 'fields' | 'list' | 'scopes' | 'errors';

const words = (...names: string[]): readonly string[] => Object.freeze(names);

export const mcpContract = Object.freeze({
  maxNameChars: 40,
  maxDescriptionChars: 200,
  annotations: Object.freeze(['readOnlyHint', 'destructiveHint', 'idempotentHint'] as const),
  /** The word to use, and other words for it that are refused. An id is `id` or `<thing>Id`. */
  fields: Object.freeze({
    limit: words('pageSize', 'page_size', 'perPage', 'per_page', 'maxResults', 'max_results', 'maxItems', 'max_items'),
    cursor: words('offset', 'pageToken', 'page_token', 'pageCursor', 'nextCursor', 'next_cursor', 'continuationToken'),
    query: words('q', 'search', 'searchQuery', 'search_query', 'queryText'),
    idempotencyKey: words('idempotency_key', 'idempotentKey', 'dedupeKey', 'dedupKey'),
    include: words('includes', 'expand'),
  }),
  list: listContract,
  /** Fields of a refusal under `errorForm: 'contract'`. */
  errorFields: Object.freeze(['error', 'message'] as const),
  /** Fields of an answer that is longer than `maxOutputChars`. */
  truncatedFields: Object.freeze(['truncated', 'note', 'preview'] as const),
});

/** Per-tool lint overrides. */
export interface McpToolLintOptions {
  /** Rules that are not checked for this tool. */
  ignore?: readonly McpRule[];
}

/** The parts of a tool the rules look at; an `McpToolDefinition` or a gateway catalog entry fits. */
export interface LintableMcpTool {
  name: string;
  description: string;
  /** Zod object or JSON Schema. */
  inputSchema: unknown;
  /** Zod object or JSON Schema of the answer, when known. */
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  scopes?: readonly string[];
  lint?: McpToolLintOptions;
}

export interface McpLintOptions {
  /** Defaults to `mcpContract.maxNameChars`; `Infinity` switches the limit off. */
  maxNameChars?: number;
  /** Defaults to `mcpContract.maxDescriptionChars`; `Infinity` switches the limit off. */
  maxDescriptionChars?: number;
  /** Rules that are not checked. */
  ignore?: readonly McpRule[];
  /** The service's codes from `defineErrorCodes`; defaults to core's `errorCodes`. */
  errorCodes?: Readonly<Record<string, unknown>>;
}

export interface McpLintFinding {
  tool: string;
  rule: McpRule;
  message: string;
}

interface JsonObjectSchema {
  properties?: Record<string, unknown>;
  additionalProperties?: unknown;
}

/** `undefined` when the schema cannot be read. */
function jsonSchema(schema: unknown): JsonObjectSchema | undefined {
  if (typeof schema !== 'object' || schema === null) return undefined;
  if (!('_zod' in schema)) return schema as JsonObjectSchema;
  try {
    return z.toJSONSchema(schema as z.ZodType, { io: 'input', unrepresentable: 'any' }) as JsonObjectSchema;
  } catch {
    return undefined;
  }
}

/** Short name of a service: `af-msgs` → `msgs`. */
const shortName = (service: string): string => service.replace(/^af-/, '');

const NON_READ_VERBS = new Set<string>(['write', 'delete', 'run', 'approve']);

function annotationFindings(tool: LintableMcpTool, short: string): string[] {
  const annotations = tool.annotations ?? {};
  const found: string[] = mcpContract.annotations
    .filter((hint) => typeof annotations[hint] !== 'boolean')
    .map((hint) => `set ${hint}`);
  const verbs = (tool.scopes ?? [])
    .filter((scope) => scope.startsWith(`${short}:`))
    .map((scope) => scope.split(':').at(-1));
  if (annotations.readOnlyHint === true) {
    if (annotations.destructiveHint === true) found.push('a read-only tool is not destructive');
    const mutating = verbs.find((verb) => verb !== undefined && NON_READ_VERBS.has(verb));
    if (mutating) found.push(`readOnlyHint is true but the tool needs a ${mutating} scope`);
  } else if (annotations.readOnlyHint === false && verbs.length > 0 && verbs.every((verb) => verb === 'read')) {
    found.push('readOnlyHint is false but the tool needs only a read scope');
  }
  return found;
}

/**
 * Checks tools against {@link mcpContract}. `service` is the service or its
 * short name (`af-msgs` or `msgs`). Returns one finding per broken rule and
 * place; an empty array means every checked rule holds.
 *
 * What a tool answers and refuses at run time is checked by `createMcpHandler`
 * in development; here `list` is checked only for tools with an `outputSchema`.
 */
export function lintTools(
  tools: readonly LintableMcpTool[],
  service: string,
  options: McpLintOptions = {},
): McpLintFinding[] {
  const short = shortName(service);
  const maxNameChars = options.maxNameChars ?? mcpContract.maxNameChars;
  const maxDescriptionChars = options.maxDescriptionChars ?? mcpContract.maxDescriptionChars;
  const globalIgnored = new Set(options.ignore);
  const findings: McpLintFinding[] = [];

  for (const tool of tools) {
    const ignored = new Set(tool.lint?.ignore);
    const add = (rule: McpRule, message: string): void => {
      if (!globalIgnored.has(rule) && !ignored.has(rule)) findings.push({ tool: tool.name, rule, message });
    };

    const rest = tool.name.startsWith(`${short}_`) ? tool.name.slice(short.length + 1) : '';
    if (!/^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(rest)) add('name', `name it "${short}_<object or verb>" in small letters`);
    else if (tool.name.length > maxNameChars) add('name', `the name is longer than ${maxNameChars} characters`);

    if (!tool.description?.trim()) add('description', 'say in the description what comes back');
    else if (tool.description.length > maxDescriptionChars) {
      add('description', `the description is longer than ${maxDescriptionChars} characters`);
    }

    for (const message of annotationFindings(tool, short)) add('annotations', message);

    const input = jsonSchema(tool.inputSchema);
    if (input && input.additionalProperties !== false) add('input', 'the input object must refuse unknown fields');

    for (const field of Object.keys(input?.properties ?? {})) {
      const word = Object.entries(mcpContract.fields).find(([, others]) => others.includes(field))?.[0]
        // `thread_id`, `threadID`, `ID`, `uuid`
        ?? (/(?:_ids?|IDs?)$|^(?:ID|Id|uuid)$/.test(field) ? idWord(field) : undefined);
      if (word) add('fields', `name the field "${word}", not "${field}"`);
    }

    const output = jsonSchema(tool.outputSchema);
    if (output && isList(tool.name, input)) {
      const missing = mcpContract.list.fields.some((field) => !Object.hasOwn(output.properties ?? {}, field));
      if (missing) add('list', LIST_MESSAGE);
    }

    const scope = new RegExp(`^(?:${rightsContract.adminVerb}|[a-z][a-z0-9_-]*:(?:${rightVerbs.join('|')}))$`);
    for (const granted of tool.scopes ?? []) {
      if (!granted.startsWith(`${short}:`) || !scope.test(granted.slice(short.length + 1))) {
        add(
          'scopes',
          `scope "${granted}" is not ${short}:<thing>:<verb> (${rightVerbs.join(', ')}) or ${short}:${rightsContract.adminVerb}`,
        );
      }
    }
  }
  return findings;
}

function idWord(field: string): string {
  const many = /s$/i.test(field);
  const thing = field
    .replace(/_?(?:ids?|uuid)$/i, '')
    .replace(/_+([a-zA-Z0-9])/g, (_, next: string) => next.toUpperCase());
  if (!thing) return many ? 'ids' : 'id';
  return `${thing}${many ? 'Ids' : 'Id'}`;
}

const LIST_MESSAGE = `answer a list as { ${listContract.fields.join(', ')} }`;

/** A tool that takes a `cursor` or has `list` in its name. */
function isList(name: string, input: JsonObjectSchema | undefined): boolean {
  return /_list(?:_|$)/.test(name) || Object.hasOwn(input?.properties ?? {}, 'cursor');
}

/**
 * Checks one answer of a tool against the list form. Core's `paginate` leaves
 * `nextCursor` out on the last page, so only another word for it is refused.
 * Used by `createMcpHandler`.
 */
export function lintListAnswer(tool: LintableMcpTool, answer: unknown): string | undefined {
  if (!isList(tool.name, jsonSchema(tool.inputSchema))) return undefined;
  const fields = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {};
  const otherCursor = ['next_cursor', 'cursor', 'nextPageToken', 'next_page_token'].some((word) => Object.hasOwn(fields, word));
  return Array.isArray(fields.items) && (!otherCursor || Object.hasOwn(fields, 'nextCursor')) ? undefined : LIST_MESSAGE;
}
