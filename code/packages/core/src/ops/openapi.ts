import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import type { z } from 'zod';
import { jsonResponse } from './response.js';
import { buildCoreRoutes, buildCoreSecuritySchemes, type CoreRouteOptions } from './routes.js';

/**
 * OpenAPI 3.1.0 schema and handler helpers for `@agent-fabric/core/ops`.
 *
 * Converts Zod schemas via the MCP SDK's `toJsonSchemaCompat` (Draft 2020-12,
 * stripped of top-level `$schema`), supports raw JSON Schemas, and validates
 * that every `{param}` template in a route path has a matching `in: 'path',
 * required: true` parameter.
 */

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'options' | 'head' | 'trace';
export type OpenApiParameterIn = 'path' | 'query' | 'header' | 'cookie';

export interface OpenApiParameter {
  name: string;
  in: OpenApiParameterIn;
  required?: boolean;
  description?: string;
  deprecated?: boolean;
  schema: Record<string, unknown>;
}

export interface OpenApiMediaTypeObject {
  schema: Record<string, unknown>;
  example?: unknown;
  examples?: Record<string, unknown>;
}

export interface OpenApiMediaTypeInput {
  schema: z.ZodTypeAny | Record<string, unknown>;
  example?: unknown;
  examples?: Record<string, unknown>;
}

export interface OpenApiRequestBodyObject {
  description?: string;
  required?: boolean;
  content: Record<string, OpenApiMediaTypeObject>;
}

export type OpenApiRequestBodySpec =
  | z.ZodTypeAny
  | {
      description?: string;
      required?: boolean;
      contentType?: string;
      schema: z.ZodTypeAny | Record<string, unknown>;
    }
  | {
      description?: string;
      required?: boolean;
      content: Record<string, OpenApiMediaTypeInput>;
    }
  | Record<string, unknown>;

export interface OpenApiResponseObject {
  description: string;
  headers?: Record<string, unknown>;
  content?: Record<string, OpenApiMediaTypeObject>;
}

export type OpenApiResponseSpec =
  | z.ZodTypeAny
  | {
      description?: string;
      contentType?: string;
      headers?: Record<string, unknown>;
      schema?: z.ZodTypeAny | Record<string, unknown>;
      content?: Record<string, OpenApiMediaTypeInput>;
    }
  | Record<string, unknown>;

export interface OpenApiRoute {
  method: HttpMethod | Uppercase<HttpMethod>;
  path: string;
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: readonly string[];
  deprecated?: boolean;
  security?: readonly Record<string, string[]>[];
  parameters?: readonly OpenApiParameter[];
  /** Path parameters schema (Zod object or JSON Schema); auto-populates `in: 'path', required: true`. */
  params?: z.ZodTypeAny | Record<string, unknown>;
  /** Query parameters schema (Zod object or JSON Schema); auto-populates `in: 'query'`. */
  query?: z.ZodTypeAny | Record<string, unknown>;
  /** Header parameters schema (Zod object or JSON Schema); auto-populates `in: 'header'`. */
  headers?: z.ZodTypeAny | Record<string, unknown>;
  requestBody?: OpenApiRequestBodySpec;
  responses?: Record<string | number, OpenApiResponseSpec>;
}

export interface OpenApiInfo {
  title: string;
  version: string;
  description?: string;
}

export interface OpenApiServer {
  url: string;
  description?: string;
}

export interface OpenApiTag {
  name: string;
  description?: string;
}

export interface OpenApiComponentsInput {
  schemas?: Record<string, z.ZodTypeAny | Record<string, unknown>>;
  securitySchemes?: Record<string, Record<string, unknown>>;
}

export interface OpenApiDocumentOptions {
  title?: string;
  service?: string;
  version?: string;
  description?: string;
  info?: Partial<OpenApiInfo>;
  servers?: readonly OpenApiServer[];
  tags?: readonly OpenApiTag[];
  security?: readonly Record<string, string[]>[];
  components?: OpenApiComponentsInput;
  routes?: readonly OpenApiRoute[];
  /** When true, includes built-in `@agent-fabric/core` routes and security schemes. */
  includeCoreRoutes?: boolean;
  /** Customization options for built-in core routes when `includeCoreRoutes` is true. */
  coreRouteOptions?: CoreRouteOptions;
}

export interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  deprecated?: boolean;
  security?: Record<string, string[]>[];
  parameters?: OpenApiParameter[];
  requestBody?: OpenApiRequestBodyObject;
  responses: Record<string, OpenApiResponseObject>;
}

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: OpenApiInfo;
  servers?: OpenApiServer[];
  tags?: OpenApiTag[];
  security?: Record<string, string[]>[];
  paths: Record<string, Record<string, OpenApiOperation>>;
  components?: {
    schemas?: Record<string, Record<string, unknown>>;
    securitySchemes?: Record<string, Record<string, unknown>>;
  };
}

const DEFAULT_STATUS_DESCRIPTIONS: Record<string, string> = {
  '200': 'OK',
  '201': 'Created',
  '202': 'Accepted',
  '204': 'No Content',
  '400': 'Bad Request',
  '401': 'Unauthorized',
  '403': 'Forbidden',
  '404': 'Not Found',
  '409': 'Conflict',
  '413': 'Payload Too Large',
  '422': 'Unprocessable Content',
  '429': 'Too Many Requests',
  '500': 'Internal Server Error',
  '503': 'Service Unavailable',
  default: 'Response',
};

const VALID_HTTP_METHODS = new Set<HttpMethod>([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'head',
  'trace',
]);

/** Type guard distinguishing runtime Zod schemas from raw JSON Schema objects. */
export function isZodSchema(value: unknown): value is z.ZodTypeAny {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('_zod' in value || '_def' in value) &&
    typeof (value as { safeParse?: unknown }).safeParse === 'function'
  );
}

/**
 * Converts a Zod schema to an OpenAPI 3.1-compatible JSON Schema (Draft 2020-12)
 * using `@modelcontextprotocol/sdk`'s `toJsonSchemaCompat`, stripping top-level
 * `$schema` so it embeds cleanly inside OpenAPI documents.
 */
export function zodToOpenApi(schema: z.ZodTypeAny): Record<string, unknown> {
  const jsonSchema = toJsonSchemaCompat(schema as Parameters<typeof toJsonSchemaCompat>[0], {
    target: 'draft-2020-12',
    strictUnions: true,
    pipeStrategy: 'input',
  });
  const { $schema: _removed, ...rest } = jsonSchema;
  return rest;
}

/** Normalizes either a Zod schema or a raw JSON Schema object for OpenAPI 3.1 embedding. */
export function toOpenApiSchema(schemaOrRaw: z.ZodTypeAny | Record<string, unknown>): Record<string, unknown> {
  if (isZodSchema(schemaOrRaw)) return zodToOpenApi(schemaOrRaw);
  const { $schema: _removed, ...rest } = schemaOrRaw;
  return normalizeLegacyJsonSchema(rest);
}

function normalizeLegacyJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return mapSchemaNodes(schema, (node) => {
    if ('dependencies' in node) {
      throw new Error('Unsupported legacy JSON Schema keyword "dependencies"; use "dependentRequired" or "dependentSchemas"');
    }
    if ('nullable' in node) {
      throw new Error('Unsupported OpenAPI 3.0 keyword "nullable"; use OpenAPI 3.1 type arrays or anyOf with "null"');
    }
    if (typeof node.id === 'string') {
      throw new Error('Unsupported Draft-04 JSON Schema keyword "id"; use "$id"');
    }

    const next: Record<string, unknown> = { ...node };

    if (Array.isArray(next.items)) {
      next.prefixItems = next.items;
      delete next.items;
      if ('additionalItems' in next) {
        if (next.additionalItems !== undefined) {
          next.items = next.additionalItems;
        }
        delete next.additionalItems;
      }
    } else if ('additionalItems' in next) {
      throw new Error('Unsupported legacy JSON Schema keyword "additionalItems" without tuple "items"');
    }

    if (typeof next.exclusiveMinimum === 'boolean') {
      if (next.exclusiveMinimum) {
        if (typeof next.minimum !== 'number') {
          throw new Error('Invalid legacy JSON Schema: boolean "exclusiveMinimum: true" requires numeric "minimum"');
        }
        next.exclusiveMinimum = next.minimum;
        delete next.minimum;
      } else {
        delete next.exclusiveMinimum;
      }
    }

    if (typeof next.exclusiveMaximum === 'boolean') {
      if (next.exclusiveMaximum) {
        if (typeof next.maximum !== 'number') {
          throw new Error('Invalid legacy JSON Schema: boolean "exclusiveMaximum: true" requires numeric "maximum"');
        }
        next.exclusiveMaximum = next.maximum;
        delete next.maximum;
      } else {
        delete next.exclusiveMaximum;
      }
    }

    return next;
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SUBSCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', 'dependentSchemas']);
const SUBSCHEMA_ARRAY_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SUBSCHEMA_SINGLE_KEYS = new Set([
  'additionalProperties',
  'unevaluatedProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'additionalItems',
  'contentSchema',
]);

function encodeJsonPointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function decodeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function sanitizeComponentSchemaName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9._-]/g, '_');
  return sanitized.length > 0 ? sanitized : 'Schema';
}

function mapSchemaNodes(
  schema: Record<string, unknown>,
  transform: (node: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> {
  const mappedChildren: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (SUBSCHEMA_MAP_KEYS.has(key) && isPlainRecord(value)) {
      const nextMap: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        nextMap[propName] = isPlainRecord(propSchema) ? mapSchemaNodes(propSchema, transform) : propSchema;
      }
      mappedChildren[key] = nextMap;
    } else if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      mappedChildren[key] = value.map((item) => (isPlainRecord(item) ? mapSchemaNodes(item, transform) : item));
    } else if (key === 'items') {
      if (Array.isArray(value)) {
        mappedChildren[key] = value.map((item) => (isPlainRecord(item) ? mapSchemaNodes(item, transform) : item));
      } else if (isPlainRecord(value)) {
        mappedChildren[key] = mapSchemaNodes(value, transform);
      } else {
        mappedChildren[key] = value;
      }
    } else if (SUBSCHEMA_SINGLE_KEYS.has(key) && isPlainRecord(value)) {
      mappedChildren[key] = mapSchemaNodes(value, transform);
    } else {
      mappedChildren[key] = value;
    }
  }
  return transform(mappedChildren);
}

function extractInlineDefs(
  schema: Record<string, unknown>,
  collected: Map<string, Record<string, unknown>>,
): Record<string, unknown> {
  return mapSchemaNodes(schema, (node) => {
    if (!('$defs' in node) && !('definitions' in node)) return node;
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if ((key === '$defs' || key === 'definitions') && isPlainRecord(value)) {
        for (const [defName, defSchema] of Object.entries(value)) {
          if (isPlainRecord(defSchema) && !collected.has(defName)) {
            collected.set(defName, extractInlineDefs(defSchema, collected));
          }
        }
        continue;
      }
      next[key] = value;
    }
    return next;
  });
}

function rewriteRefPointer(
  ref: string,
  defToComponent: ReadonlyMap<string, string>,
  selfTargetRef?: string,
): string {
  if (ref === '#') {
    return selfTargetRef ?? ref;
  }
  const defMatch = /^#\/(?:\$defs|definitions)\/([^/]+)(.*)$/.exec(ref);
  if (defMatch) {
    const defName = decodeJsonPointerSegment(defMatch[1]!);
    const targetName = defToComponent.get(defName);
    if (targetName !== undefined) {
      return `#/components/schemas/${encodeJsonPointerSegment(targetName)}${defMatch[2] ?? ''}`;
    }
  }
  if (selfTargetRef && ref.startsWith('#/') && !ref.startsWith('#/components/')) {
    return `${selfTargetRef}${ref.slice(1)}`;
  }
  return ref;
}

function rewriteSchemaRefs(
  schema: Record<string, unknown>,
  defToComponent: ReadonlyMap<string, string>,
  selfTargetRef?: string,
): Record<string, unknown> {
  return mapSchemaNodes(schema, (node) => {
    if (typeof node.$ref !== 'string') return node;
    return {
      ...node,
      $ref: rewriteRefPointer(node.$ref, defToComponent, selfTargetRef),
    };
  });
}

function hasRootSelfRef(schema: Record<string, unknown>): boolean {
  let found = false;
  mapSchemaNodes(schema, (node) => {
    if (
      typeof node.$ref === 'string' &&
      (node.$ref === '#' || (node.$ref.startsWith('#/') && !node.$ref.startsWith('#/components/')))
    ) {
      found = true;
    }
    return node;
  });
  return found;
}

type SchemaNormalizer = (
  schemaOrRaw: z.ZodTypeAny | Record<string, unknown>,
  componentName?: string,
) => Record<string, unknown>;

function createSchemaHoister(): { hoist: SchemaNormalizer; schemas: Record<string, Record<string, unknown>> } {
  const schemas: Record<string, Record<string, unknown>> = {};

  const allocateUniqueName = (baseName: string, extraReserved?: ReadonlySet<string>): string => {
    const base = sanitizeComponentSchemaName(baseName);
    if (!(base in schemas) && !extraReserved?.has(base)) return base;
    let index = 2;
    while (`${base}_${index}` in schemas || extraReserved?.has(`${base}_${index}`)) {
      index += 1;
    }
    return `${base}_${index}`;
  };

  const registerDefs = (defs: Map<string, Record<string, unknown>>): Map<string, string> => {
    const mapping = new Map<string, string>();
    if (defs.size === 0) return mapping;

    for (const defName of defs.keys()) {
      mapping.set(defName, sanitizeComponentSchemaName(defName));
    }

    let changed = true;
    while (changed) {
      changed = false;
      const reservedInBatch = new Set<string>();
      for (const [defName, defSchema] of defs) {
        const candidateName = mapping.get(defName)!;
        if (reservedInBatch.has(candidateName)) {
          const fresh = allocateUniqueName(defName, reservedInBatch);
          mapping.set(defName, fresh);
          reservedInBatch.add(fresh);
          changed = true;
          continue;
        }
        const existing = schemas[candidateName];
        if (existing !== undefined) {
          const candidateTargetRef = `#/components/schemas/${encodeJsonPointerSegment(candidateName)}`;
          const rewritten = rewriteSchemaRefs(defSchema, mapping, candidateTargetRef);
          if (JSON.stringify(rewritten) !== JSON.stringify(existing)) {
            const fresh = allocateUniqueName(defName, reservedInBatch);
            mapping.set(defName, fresh);
            reservedInBatch.add(fresh);
            changed = true;
            continue;
          }
        }
        reservedInBatch.add(candidateName);
      }
    }

    for (const [defName, defSchema] of defs) {
      const targetName = mapping.get(defName)!;
      if (!(targetName in schemas)) {
        const selfTargetRef = `#/components/schemas/${encodeJsonPointerSegment(targetName)}`;
        schemas[targetName] = rewriteSchemaRefs(defSchema, mapping, selfTargetRef);
      }
    }

    return mapping;
  };

  const hoist: SchemaNormalizer = (schemaOrRaw, componentName) => {
    const raw = toOpenApiSchema(schemaOrRaw);
    const defs = new Map<string, Record<string, unknown>>();
    const stripped = extractInlineDefs(raw, defs);
    const mapping = registerDefs(defs);

    if (componentName !== undefined) {
      const selfTargetRef = `#/components/schemas/${encodeJsonPointerSegment(componentName)}`;
      const rewritten = rewriteSchemaRefs(stripped, mapping, selfTargetRef);
      schemas[componentName] = rewritten;
      return rewritten;
    }

    const rewritten = rewriteSchemaRefs(stripped, mapping);
    if (hasRootSelfRef(rewritten)) {
      for (const [existingName, existingSchema] of Object.entries(schemas)) {
        const candidateTargetRef = `#/components/schemas/${encodeJsonPointerSegment(existingName)}`;
        const candidateRewritten = rewriteSchemaRefs(rewritten, mapping, candidateTargetRef);
        if (JSON.stringify(candidateRewritten) === JSON.stringify(existingSchema)) {
          return { $ref: candidateTargetRef };
        }
      }
      const targetName = allocateUniqueName('__schema0');
      const selfTargetRef = `#/components/schemas/${encodeJsonPointerSegment(targetName)}`;
      schemas[targetName] = rewriteSchemaRefs(rewritten, mapping, selfTargetRef);
      return { $ref: selfTargetRef };
    }

    return rewritten;
  };

  return { hoist, schemas };
}

function extractPathTemplateParams(path: string): string[] {
  if (!path.startsWith('/')) {
    throw new Error(`OpenAPI route path must start with "/": ${JSON.stringify(path)}`);
  }
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of path.matchAll(/\{([^}]*)\}/g)) {
    const name = match[1]?.trim() ?? '';
    if (name === '') {
      throw new Error(`OpenAPI route path contains an empty parameter template: ${JSON.stringify(path)}`);
    }
    if (seen.has(name)) {
      throw new Error(`OpenAPI route path contains duplicate parameter "{${name}}": ${JSON.stringify(path)}`);
    }
    seen.add(name);
    names.push(name);
  }
  return names;
}

function appendParametersFromSchema(
  target: OpenApiParameter[],
  location: OpenApiParameterIn,
  source: z.ZodTypeAny | Record<string, unknown>,
  normalizeSchema: SchemaNormalizer,
): void {
  const schema = normalizeSchema(source);
  const properties = isPlainRecord(schema.properties) ? schema.properties : undefined;
  if (!properties) {
    throw new Error(`OpenAPI ${location} schema must be an object schema with properties`);
  }
  const requiredNames = new Set(
    Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : [],
  );

  for (const [name, propValue] of Object.entries(properties)) {
    if (target.some((existing) => existing.name === name && existing.in === location)) {
      continue;
    }
    const propSchema = isPlainRecord(propValue) ? propValue : {};
    const param: OpenApiParameter = {
      name,
      in: location,
      required: location === 'path' ? true : requiredNames.has(name),
      ...(typeof propSchema.description === 'string' ? { description: propSchema.description } : {}),
      schema: propSchema,
    };
    target.push(param);
  }
}

function normalizeParameters(
  route: OpenApiRoute,
  method: HttpMethod,
  normalizeSchema: SchemaNormalizer,
): OpenApiParameter[] {
  const parameters: OpenApiParameter[] = (route.parameters ?? []).map((param) => ({
    ...param,
    schema: normalizeSchema(param.schema),
  }));

  for (const param of parameters) {
    if (param.in === 'path' && param.required !== true) {
      throw new Error(
        `OpenAPI route ${method.toUpperCase()} ${route.path} declares path parameter "${param.name}" without required: true`,
      );
    }
  }

  if (route.params !== undefined) appendParametersFromSchema(parameters, 'path', route.params, normalizeSchema);
  if (route.query !== undefined) appendParametersFromSchema(parameters, 'query', route.query, normalizeSchema);
  if (route.headers !== undefined) appendParametersFromSchema(parameters, 'header', route.headers, normalizeSchema);

  const templateParams = extractPathTemplateParams(route.path);
  for (const paramName of templateParams) {
    const defined = parameters.find(
      (param) => param.name === paramName && param.in === 'path' && param.required === true,
    );
    if (!defined) {
      throw new Error(
        `OpenAPI route ${method.toUpperCase()} ${route.path} is missing a required path parameter for "{${paramName}}"`,
      );
    }
  }

  return parameters;
}

function normalizeContentMap(
  content: Record<string, OpenApiMediaTypeInput>,
  normalizeSchema: SchemaNormalizer,
): Record<string, OpenApiMediaTypeObject> {
  const normalized: Record<string, OpenApiMediaTypeObject> = {};
  for (const [mediaType, media] of Object.entries(content)) {
    normalized[mediaType] = {
      schema: normalizeSchema(media.schema),
      ...(media.example !== undefined ? { example: media.example } : {}),
      ...(media.examples !== undefined ? { examples: media.examples } : {}),
    };
  }
  return normalized;
}

function normalizeRequestBody(
  spec: OpenApiRequestBodySpec,
  normalizeSchema: SchemaNormalizer,
): OpenApiRequestBodyObject {
  if (isZodSchema(spec)) {
    return {
      required: true,
      content: { 'application/json': { schema: normalizeSchema(spec) } },
    };
  }
  if ('content' in spec && isPlainRecord(spec.content)) {
    return {
      ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
      ...(typeof spec.required === 'boolean' ? { required: spec.required } : {}),
      content: normalizeContentMap(spec.content as Record<string, OpenApiMediaTypeInput>, normalizeSchema),
    };
  }
  if ('schema' in spec && spec.schema !== undefined) {
    const contentType = typeof spec.contentType === 'string' ? spec.contentType : 'application/json';
    return {
      ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
      required: typeof spec.required === 'boolean' ? spec.required : true,
      content: { [contentType]: { schema: normalizeSchema(spec.schema as z.ZodTypeAny | Record<string, unknown>) } },
    };
  }
  return {
    required: true,
    content: { 'application/json': { schema: normalizeSchema(spec) } },
  };
}

function normalizeResponse(
  status: string,
  spec: OpenApiResponseSpec,
  normalizeSchema: SchemaNormalizer,
): OpenApiResponseObject {
  const fallbackDescription = DEFAULT_STATUS_DESCRIPTIONS[status] ?? 'Response';
  if (isZodSchema(spec)) {
    return {
      description: fallbackDescription,
      content: { 'application/json': { schema: normalizeSchema(spec) } },
    };
  }
  const hasContent = 'content' in spec && isPlainRecord(spec.content);
  const hasSchema = 'schema' in spec && spec.schema !== undefined;
  const isResponseShell =
    hasContent ||
    hasSchema ||
    ('description' in spec && typeof spec.description === 'string' && !('type' in spec) && !('properties' in spec));

  if (isResponseShell) {
    const description = typeof spec.description === 'string' ? spec.description : fallbackDescription;
    const headers = isPlainRecord(spec.headers) ? spec.headers : undefined;
    let content: Record<string, OpenApiMediaTypeObject> | undefined;
    if (hasContent) {
      content = normalizeContentMap(spec.content as Record<string, OpenApiMediaTypeInput>, normalizeSchema);
    } else if (hasSchema) {
      const contentType = typeof spec.contentType === 'string' ? spec.contentType : 'application/json';
      content = { [contentType]: { schema: normalizeSchema(spec.schema as z.ZodTypeAny | Record<string, unknown>) } };
    }
    return {
      description,
      ...(headers ? { headers } : {}),
      ...(content ? { content } : {}),
    };
  }

  return {
    description: fallbackDescription,
    content: { 'application/json': { schema: normalizeSchema(spec) } },
  };
}

function normalizeResponses(
  responses: Record<string | number, OpenApiResponseSpec> | undefined,
  normalizeSchema: SchemaNormalizer,
): Record<string, OpenApiResponseObject> {
  if (!responses || Object.keys(responses).length === 0) {
    return { '200': { description: 'OK' } };
  }
  const out: Record<string, OpenApiResponseObject> = {};
  for (const [status, spec] of Object.entries(responses)) {
    out[String(status)] = normalizeResponse(String(status), spec, normalizeSchema);
  }
  return out;
}

/**
 * Builds an OpenAPI 3.1.0 document from Zod-backed or raw JSON Schema route
 * specifications, validating every `{param}` path template against declared
 * `in: 'path', required: true` parameters.
 */
export function createOpenApiDocument(options: OpenApiDocumentOptions): OpenApiDocument {
  const title = options.info?.title ?? options.title ?? options.service ?? 'Agent Fabric Service';
  const version = options.info?.version ?? options.version ?? '0.0.0';
  const description = options.info?.description ?? options.description;

  const { hoist, schemas: hoistedSchemas } = createSchemaHoister();
  if (options.components?.schemas) {
    for (const [name, schema] of Object.entries(options.components.schemas)) {
      hoist(schema, name);
    }
  }

  const paths: Record<string, Record<string, OpenApiOperation>> = {};
  const seenCanonicalRoutes = new Set<string>();
  const canonicalizePath = (path: string): string => path.replace(/\{[^}]+\}/g, '{}');

  const addRoute = (route: OpenApiRoute, skipIfExists: boolean): void => {
    const method = route.method.toLowerCase() as HttpMethod;
    if (!VALID_HTTP_METHODS.has(method)) {
      throw new Error(`Unsupported HTTP method ${JSON.stringify(route.method)} on ${route.path}`);
    }

    const canonicalKey = `${method}:${canonicalizePath(route.path)}`;
    if (seenCanonicalRoutes.has(canonicalKey)) {
      if (skipIfExists) return;
      throw new Error(`Duplicate OpenAPI route ${method.toUpperCase()} ${route.path}`);
    }
    seenCanonicalRoutes.add(canonicalKey);

    const pathItem = (paths[route.path] ??= {});

    const parameters = normalizeParameters(route, method, hoist);
    const operation: OpenApiOperation = {
      ...(route.operationId ? { operationId: route.operationId } : {}),
      ...(route.summary ? { summary: route.summary } : {}),
      ...(route.description ? { description: route.description } : {}),
      ...(route.tags && route.tags.length > 0 ? { tags: [...route.tags] } : {}),
      ...(route.deprecated !== undefined ? { deprecated: route.deprecated } : {}),
      ...(route.security ? { security: route.security.map((item) => ({ ...item })) } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(route.requestBody !== undefined ? { requestBody: normalizeRequestBody(route.requestBody, hoist) } : {}),
      responses: normalizeResponses(route.responses, hoist),
    };
    pathItem[method] = operation;
  };

  for (const route of options.routes ?? []) {
    addRoute(route, false);
  }

  let coreSecuritySchemes: Record<string, Record<string, unknown>> | undefined;
  if (options.includeCoreRoutes) {
    const resolvedCoreOptions: CoreRouteOptions = {
      ...options.coreRouteOptions,
      service: options.coreRouteOptions?.service ?? options.service ?? options.title ?? options.info?.title,
    };
    for (const route of buildCoreRoutes(resolvedCoreOptions)) {
      addRoute(route, true);
    }
    coreSecuritySchemes = buildCoreSecuritySchemes(resolvedCoreOptions);
  }

  const hasSchemas = Object.keys(hoistedSchemas).length > 0;
  const mergedSecuritySchemes =
    coreSecuritySchemes || options.components?.securitySchemes
      ? {
          ...(coreSecuritySchemes ?? {}),
          ...(options.components?.securitySchemes ?? {}),
        }
      : undefined;
  const components: OpenApiDocument['components'] =
    hasSchemas || mergedSecuritySchemes
      ? {
          ...(hasSchemas ? { schemas: hoistedSchemas } : {}),
          ...(mergedSecuritySchemes ? { securitySchemes: mergedSecuritySchemes } : {}),
        }
      : undefined;

  return {
    openapi: '3.1.0',
    info: {
      title,
      version,
      ...(description ? { description } : {}),
    },
    ...(options.servers && options.servers.length > 0 ? { servers: [...options.servers] } : {}),
    ...(options.tags && options.tags.length > 0 ? { tags: [...options.tags] } : {}),
    ...(options.security && options.security.length > 0
      ? { security: options.security.map((item) => ({ ...item })) }
      : {}),
    paths,
    ...(components ? { components } : {}),
  };
}

/** Creates a `GET`-compatible `/api/openapi.json` handler returning OpenAPI 3.1.0 JSON. */
export function createOpenApiHandler(options: OpenApiDocumentOptions): () => Response {
  const document = createOpenApiDocument(options);
  return function openApiHandler(): Response {
    return jsonResponse(document, 200);
  };
}
