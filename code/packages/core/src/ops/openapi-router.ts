import type { z } from 'zod';
import { isPlainObject } from '../auth/util.js';
import { parseJsonBody, type ReadBodyOptions } from './bodyLimit.js';
import { PublicError, publicError } from './errors.js';
import { toOpenApiSchema, type HttpMethod, type OpenApiParameter, type OpenApiRoute } from './openapi.js';

/**
 * Declarative route table for `@agent-fabric/core/ops`: one list of routes
 * drives Web Standard request routing, Zod input validation and OpenAPI
 * registration.
 */

type Schema = z.ZodTypeAny | undefined;
type Output<S extends Schema, Fallback> = S extends z.ZodTypeAny ? z.output<S> : Fallback;

export interface RouteContext<P extends Schema = undefined, Q extends Schema = undefined, B extends Schema = undefined> {
  request: Request;
  /** Percent-decoded path parameters, replaced by the `params` schema output when one is set. */
  params: Output<P, Record<string, string>>;
  /** The `query` schema output, or the raw values (arrays for repeated names). */
  query: Output<Q, Record<string, string | string[]>>;
  /** The `body` schema output. Without a `body` schema the request body is left unread. */
  body: Output<B, undefined>;
}

export interface RouteDefinition<P extends Schema = undefined, Q extends Schema = undefined, B extends Schema = undefined>
  extends Omit<OpenApiRoute, 'params' | 'query' | 'requestBody'> {
  /** Validates path parameters. */
  params?: P;
  /** Validates query parameters. */
  query?: Q;
  /** Validates the JSON request body. */
  body?: B;
  /** `headers` is documentation only; check header values in the handler. */
  handler(context: RouteContext<P, Q, B>): Response | Promise<Response>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyRouteDefinition = RouteDefinition<any, any, any>;

export interface RouteTableOptions extends ReadBodyOptions {}

export interface RouteTable {
  handle(request: Request): Promise<Response>;
  /** Pass as `routes` to `createOpenApiDocument`. */
  openApiRoutes: OpenApiRoute[];
}

/** Types a route's handler context from its `params`, `query` and `body` schemas. */
export function defineRoute<P extends Schema = undefined, Q extends Schema = undefined, B extends Schema = undefined>(
  route: RouteDefinition<P, Q, B>,
): RouteDefinition<P, Q, B> {
  return route;
}

interface CompiledRoute {
  route: AnyRouteDefinition;
  method: string;
  /** A `null` name marks a literal segment. */
  segments: { literal: string; name: string | null }[];
  arrayQueryNames: Set<string>;
}

function compile(route: AnyRouteDefinition): CompiledRoute {
  if (!route.path.startsWith('/')) {
    throw new Error(`Route path must start with "/": ${JSON.stringify(route.path)}`);
  }
  const segments = route.path.split('/').map((literal) => {
    const name = /^\{([^{}]+)\}$/.exec(literal)?.[1] ?? null;
    if (name === null && /[{}]/.test(literal)) {
      throw new Error(`Route parameter must fill a whole path segment: ${JSON.stringify(route.path)}`);
    }
    return { literal, name };
  });

  const arrayQueryNames = new Set<string>();
  if (route.query) {
    const { properties } = toOpenApiSchema(route.query);
    for (const [name, schema] of Object.entries(isPlainObject(properties) ? properties : {})) {
      if (isPlainObject(schema) && schema.type === 'array') arrayQueryNames.add(name);
    }
  }

  return { route, method: route.method.toUpperCase(), segments, arrayQueryNames };
}

/** Orders literal segments ahead of parameters, comparing from the left. */
function bySpecificity(a: CompiledRoute, b: CompiledRoute): number {
  const rank = (compiled: CompiledRoute) => compiled.segments.map((s) => (s.name === null ? '0' : '1')).join('');
  return rank(a).localeCompare(rank(b));
}

function matches(compiled: CompiledRoute, parts: readonly string[]): boolean {
  return (
    compiled.segments.length === parts.length &&
    compiled.segments.every(({ literal, name }, i) => (name === null ? parts[i] === literal : parts[i] !== ''))
  );
}

function pathParams(compiled: CompiledRoute, parts: readonly string[]): Record<string, string> {
  try {
    return Object.fromEntries(
      compiled.segments.flatMap(({ name }, i) => (name === null ? [] : [[name, decodeURIComponent(parts[i]!)]])),
    );
  } catch (error) {
    throw new PublicError(400, 'invalid_request', 'Invalid percent-encoding in path', { cause: error });
  }
}

function queryValues(url: URL, arrayNames: ReadonlySet<string>): Record<string, string | string[]> {
  return Object.fromEntries(
    [...new Set(url.searchParams.keys())].map((name) => {
      const values = url.searchParams.getAll(name);
      return [name, values.length > 1 || arrayNames.has(name) ? values : values[0]!];
    }),
  );
}

async function validate(schema: z.ZodTypeAny, input: unknown, label: string): Promise<unknown> {
  const result = await schema.safeParseAsync(input);
  if (result.success) return result.data;
  // Field names can come from the caller: bound them and drop control characters.
  const fields = [...new Set(result.error.issues.map((issue) => issue.path.map(String).join('.')))]
    .filter(Boolean)
    .slice(0, 10)
    // eslint-disable-next-line no-control-regex
    .map((field) => field.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 100));
  const suffix = fields.length > 0 ? `: ${fields.join(', ')}` : '';
  throw new PublicError(400, 'invalid_request', `Invalid ${label}${suffix}`);
}

function toOpenApiRoute(compiled: CompiledRoute): OpenApiRoute {
  const { handler: _handler, body, params, query, ...rest } = compiled.route;
  // Every template needs a declared path parameter; default the undeclared ones to strings.
  const declared = new Set((rest.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name));
  if (params) {
    const { properties } = toOpenApiSchema(params);
    for (const name of Object.keys(isPlainObject(properties) ? properties : {})) declared.add(name);
  }
  const defaults: OpenApiParameter[] = compiled.segments.flatMap(({ name }) =>
    name === null || declared.has(name) ? [] : [{ name, in: 'path', required: true, schema: { type: 'string' } }],
  );

  return {
    ...rest,
    method: compiled.method.toLowerCase() as HttpMethod,
    ...(defaults.length > 0 ? { parameters: [...(rest.parameters ?? []), ...defaults] } : {}),
    ...(params ? { params } : {}),
    ...(query ? { query } : {}),
    ...(body ? { requestBody: body } : {}),
  };
}

/**
 * Builds a request handler and the matching OpenAPI routes from one table.
 *
 * Literal path segments win over `{param}` segments. Unknown paths answer
 * `404`, known paths with another method `405` with `Allow`, and input a schema
 * refuses `400`. Errors thrown by a handler go through `publicError()`.
 * Throws at construction on duplicate routes or partial `{param}` segments.
 */
export function createRouteTable(
  routes: readonly AnyRouteDefinition[],
  options: RouteTableOptions = {},
): RouteTable {
  const compiled = routes.map(compile);
  const seen = new Set<string>();
  for (const { method, route } of compiled) {
    const key = `${method} ${route.path.replace(/\{[^}]+\}/g, '{}')}`;
    if (seen.has(key)) throw new Error(`Duplicate route ${method} ${route.path}`);
    seen.add(key);
  }
  const ordered = [...compiled].sort(bySpecificity);

  async function dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split('/');
    const onPath = ordered.filter((candidate) => matches(candidate, parts));
    if (onPath.length === 0) throw new PublicError(404, 'not_found', 'Not found');

    const match = onPath.find((candidate) => candidate.method === request.method.toUpperCase());
    if (!match) {
      const allow = [...new Set(onPath.map((candidate) => candidate.method))].sort().join(', ');
      return publicError(new PublicError(405, 'method_not_allowed', 'Method not allowed'), {
        headers: { allow },
      });
    }

    const { route } = match;
    const rawParams = pathParams(match, parts);
    const rawQuery = queryValues(url, match.arrayQueryNames);
    // Schema output is layered over the raw values so parameters outside the schema survive.
    const params = route.params
      ? { ...rawParams, ...((await validate(route.params, rawParams, 'path parameters')) as object) }
      : rawParams;
    const query = route.query ? await validate(route.query, rawQuery, 'query parameters') : rawQuery;
    const body = route.body ? await parseJsonBody(request, route.body, options) : undefined;

    return route.handler({ request, params, query, body });
  }

  return {
    async handle(request) {
      try {
        return await dispatch(request);
      } catch (error) {
        return publicError(error);
      }
    },
    openApiRoutes: compiled.map(toOpenApiRoute),
  };
}
