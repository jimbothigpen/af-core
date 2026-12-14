import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import type { z } from 'zod';
import { jsonResponse } from './response.js';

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
  routes: readonly OpenApiRoute[];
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
  return rest;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
): void {
  const schema = toOpenApiSchema(source);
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

function normalizeParameters(route: OpenApiRoute, method: HttpMethod): OpenApiParameter[] {
  const parameters: OpenApiParameter[] = (route.parameters ?? []).map((param) => ({
    ...param,
    schema: toOpenApiSchema(param.schema),
  }));

  for (const param of parameters) {
    if (param.in === 'path' && param.required !== true) {
      throw new Error(
        `OpenAPI route ${method.toUpperCase()} ${route.path} declares path parameter "${param.name}" without required: true`,
      );
    }
  }

  if (route.params !== undefined) appendParametersFromSchema(parameters, 'path', route.params);
  if (route.query !== undefined) appendParametersFromSchema(parameters, 'query', route.query);
  if (route.headers !== undefined) appendParametersFromSchema(parameters, 'header', route.headers);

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
): Record<string, OpenApiMediaTypeObject> {
  const normalized: Record<string, OpenApiMediaTypeObject> = {};
  for (const [mediaType, media] of Object.entries(content)) {
    normalized[mediaType] = {
      schema: toOpenApiSchema(media.schema),
      ...(media.example !== undefined ? { example: media.example } : {}),
      ...(media.examples !== undefined ? { examples: media.examples } : {}),
    };
  }
  return normalized;
}

function normalizeRequestBody(spec: OpenApiRequestBodySpec): OpenApiRequestBodyObject {
  if (isZodSchema(spec)) {
    return {
      required: true,
      content: { 'application/json': { schema: zodToOpenApi(spec) } },
    };
  }
  if ('content' in spec && isPlainRecord(spec.content)) {
    return {
      ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
      ...(typeof spec.required === 'boolean' ? { required: spec.required } : {}),
      content: normalizeContentMap(spec.content as Record<string, OpenApiMediaTypeInput>),
    };
  }
  if ('schema' in spec && spec.schema !== undefined) {
    const contentType = typeof spec.contentType === 'string' ? spec.contentType : 'application/json';
    return {
      ...(typeof spec.description === 'string' ? { description: spec.description } : {}),
      required: typeof spec.required === 'boolean' ? spec.required : true,
      content: { [contentType]: { schema: toOpenApiSchema(spec.schema as z.ZodTypeAny | Record<string, unknown>) } },
    };
  }
  return {
    required: true,
    content: { 'application/json': { schema: toOpenApiSchema(spec) } },
  };
}

function normalizeResponse(status: string, spec: OpenApiResponseSpec): OpenApiResponseObject {
  const fallbackDescription = DEFAULT_STATUS_DESCRIPTIONS[status] ?? 'Response';
  if (isZodSchema(spec)) {
    return {
      description: fallbackDescription,
      content: { 'application/json': { schema: zodToOpenApi(spec) } },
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
      content = normalizeContentMap(spec.content as Record<string, OpenApiMediaTypeInput>);
    } else if (hasSchema) {
      const contentType = typeof spec.contentType === 'string' ? spec.contentType : 'application/json';
      content = { [contentType]: { schema: toOpenApiSchema(spec.schema as z.ZodTypeAny | Record<string, unknown>) } };
    }
    return {
      description,
      ...(headers ? { headers } : {}),
      ...(content ? { content } : {}),
    };
  }

  return {
    description: fallbackDescription,
    content: { 'application/json': { schema: toOpenApiSchema(spec) } },
  };
}

function normalizeResponses(
  responses: Record<string | number, OpenApiResponseSpec> | undefined,
): Record<string, OpenApiResponseObject> {
  if (!responses || Object.keys(responses).length === 0) {
    return { '200': { description: 'OK' } };
  }
  const out: Record<string, OpenApiResponseObject> = {};
  for (const [status, spec] of Object.entries(responses)) {
    out[String(status)] = normalizeResponse(String(status), spec);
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

  const paths: Record<string, Record<string, OpenApiOperation>> = {};

  for (const route of options.routes) {
    const method = route.method.toLowerCase() as HttpMethod;
    if (!VALID_HTTP_METHODS.has(method)) {
      throw new Error(`Unsupported HTTP method ${JSON.stringify(route.method)} on ${route.path}`);
    }

    const parameters = normalizeParameters(route, method);
    const pathItem = (paths[route.path] ??= {});
    if (pathItem[method]) {
      throw new Error(`Duplicate OpenAPI route ${method.toUpperCase()} ${route.path}`);
    }

    const operation: OpenApiOperation = {
      ...(route.operationId ? { operationId: route.operationId } : {}),
      ...(route.summary ? { summary: route.summary } : {}),
      ...(route.description ? { description: route.description } : {}),
      ...(route.tags && route.tags.length > 0 ? { tags: [...route.tags] } : {}),
      ...(route.deprecated !== undefined ? { deprecated: route.deprecated } : {}),
      ...(route.security ? { security: route.security.map((item) => ({ ...item })) } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(route.requestBody !== undefined ? { requestBody: normalizeRequestBody(route.requestBody) } : {}),
      responses: normalizeResponses(route.responses),
    };
    pathItem[method] = operation;
  }

  let components: OpenApiDocument['components'];
  if (options.components) {
    const schemas = options.components.schemas
      ? Object.fromEntries(
          Object.entries(options.components.schemas).map(([name, schema]) => [name, toOpenApiSchema(schema)]),
        )
      : undefined;
    components = {
      ...(schemas ? { schemas } : {}),
      ...(options.components.securitySchemes ? { securitySchemes: options.components.securitySchemes } : {}),
    };
  }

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
