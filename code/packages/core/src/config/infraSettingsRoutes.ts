/**
 * Web-Standard handlers for infrastructure settings (`@agent-fabric/core/config`):
 * `GET`, `PATCH` and `POST /api/infra-settings`, and `POST /api/infra-settings/test`.
 *
 * Admins only. The service supplies reading, saving, health and connection
 * tests; secrets leave the server only as `********`. Saving is refused when
 * `INFRA_CONFIG_LOCKED` is `true`.
 */

import { createActor, normalizeTenantId, type Actor } from '../auth/actor.js';
import { writeAuditLog, type AuditEntryInput, type AuditStore } from '../auth/audit.js';
import { assertCsrf, type CsrfConfig } from '../auth/csrf.js';
import { isPlainObject } from '../auth/util.js';
import { mayConfigureService } from '../contract/rights.js';
import { readJsonWithLimit } from '../ops/bodyLimit.js';
import { apiError } from '../ops/errors.js';
import { isPublicError } from '../ops/publicErrorMark.js';
import { json } from '../ops/response.js';
import { redactDocumentLeaves } from './manager.js';

const DEFAULT_BASE_PATH = '/api/infra-settings';
const NO_STORE_HEADERS = { 'cache-control': 'no-store' } as const;
const TARGETS = ['postgres', 'redis', 's3'] as const;

/** Field names whose values are secrets. */
const SECRET_NAME =
  /password|passwd|passphrase|^pass$|pwd|secret|token|credential|api_?key|access_?key|private_?key|encryption_?key|signing_?key|^key$|^auth$|^authorization$|cookie/i;
/** Text that carries a secret: URL user info, a secret query parameter or a `password=` pair. */
const SECRET_TEXT = /:\/\/[^\s]*@|[?&](?:password|pwd|secret|token|key|sig|signature|[\w-]*(?:secret|token|key|signature|credential))=|\bpassword\s*=/i;

export type InfraTarget = (typeof TARGETS)[number];
export type InfraSettingsAction = 'read' | 'update' | 'test';

export interface InfraStatus {
  database: unknown;
  redis: unknown;
  storage: unknown;
}

export interface InfraTestResult {
  ok: boolean;
  latencyMs?: number;
  [detail: string]: unknown;
}

export interface InfraSettingsRoutesOptions {
  /** Authenticates the caller; only the role `admin` or `*` gets through (`true` counts as admin). */
  authorize: (
    request: Request,
    action: InfraSettingsAction,
  ) => Promise<Actor | Response | boolean | null> | Actor | Response | boolean | null;
  /** The current configuration, secrets included; it is redacted before it is sent. */
  getConfig: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  /**
   * Validates and saves the request body as sent. A `********` value means
   * "keep the stored secret". Return the new configuration, or nothing to have
   * `getConfig` read it.
   */
  saveConfig: (body: Record<string, unknown>) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  healthCheck: () => Promise<InfraStatus> | InfraStatus;
  /** Tries a connection; `config` is as sent and may hold `********` for stored secrets. */
  testTarget: (target: InfraTarget, config?: Record<string, unknown>) => Promise<InfraTestResult> | InfraTestResult;
  /** Receives one `infra_config.update` entry per save, with field names only. */
  audit: AuditStore | ((input: AuditEntryInput) => Promise<unknown> | unknown);
  /** Further secret fields as dot paths (array items share the path of the array). */
  secretPaths?: Iterable<string>;
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Defaults to `'/api/infra-settings'`. */
  basePath?: string;
  /** CSRF config for `PATCH` and `POST`; pass `false` to disable. Defaults to `{}`. */
  csrf?: CsrfConfig | false;
  /** Maximum JSON request body size in bytes; defaults to `DEFAULT_MAX_JSON_BYTES`. */
  maxBodyBytes?: number;
  now?: () => Date;
  onError?: (error: unknown, context: { step: InfraSettingsAction }) => void;
}

/** Redacts by field name, by `secretPaths` and by what a text carries. */
function redact(value: unknown, secretPaths: ReadonlySet<string> = new Set()): unknown {
  const paths = new Set(secretPaths);
  const mark = (item: unknown, path: string, secret: boolean): unknown => {
    if (Array.isArray(item)) return item.map((entry) => mark(entry, path, secret));
    if (isPlainObject(item)) {
      return Object.fromEntries(
        Object.entries(item).map(([name, child]) => {
          const childPath = path ? `${path}.${name}` : name;
          return [name, mark(child, childPath, secret || SECRET_NAME.test(name) || paths.has(childPath))];
        }),
      );
    }
    const text = secret && typeof item === 'number' ? String(item) : item;
    if (typeof text === 'string' && (secret || SECRET_TEXT.test(text))) paths.add(path);
    return text;
  };
  if (value === undefined) return value;
  const marked = mark(JSON.parse(JSON.stringify(value)), '', false);
  return redactDocumentLeaves(marked, paths);
}

function report(options: InfraSettingsRoutesOptions, error: unknown, step: InfraSettingsAction): void {
  try {
    options.onError?.(error, { step });
  } catch {
    // A failing onError hook must not alter the response.
  }
}

const invalid = (message: string): Response => apiError(400, 'invalid_request', message, { headers: NO_STORE_HEADERS });

const isLocked = (options: InfraSettingsRoutesOptions): boolean =>
  (options.env ?? process.env)?.INFRA_CONFIG_LOCKED === 'true';

async function readConfig(options: InfraSettingsRoutesOptions): Promise<Response> {
  const secretPaths = new Set(options.secretPaths);
  const [config, status] = await Promise.all([options.getConfig(), options.healthCheck()]);
  return json(
    { config: redact(config, secretPaths), status: redact(status), locked: isLocked(options) },
    200,
    NO_STORE_HEADERS,
  );
}

async function save(request: Request, options: InfraSettingsRoutesOptions, actor: Actor): Promise<Response> {
  if (isLocked(options)) {
    return apiError(403, 'infra_config_locked', 'Infrastructure configuration is locked by INFRA_CONFIG_LOCKED', {
      headers: NO_STORE_HEADERS,
    });
  }
  const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
  if (!isPlainObject(body)) return invalid('Request body must be a JSON object');

  const fields = Object.keys(body);
  const saved = (await options.saveConfig(body)) ?? undefined;
  try {
    const entry: AuditEntryInput = {
      actor: actor.subject ?? null,
      authMethod: actor.authMethod ?? null,
      resourceType: 'infra_config',
      resourceId: 'infra_config',
      action: 'infra_config.update',
      summary: `Changed infrastructure settings: ${fields.join(', ')}`,
      detail: { fields },
      tenantId: normalizeTenantId(actor.tenantId),
    };
    if (typeof options.audit === 'function') await options.audit(entry);
    else await writeAuditLog(entry, { store: options.audit, now: options.now });
  } catch (error) {
    // The configuration is saved; a failed answer would claim otherwise.
    report(options, error, 'update');
  }
  const config = saved ?? (await options.getConfig());
  return json({ config: redact(config, new Set(options.secretPaths)), restartRequired: true }, 200, NO_STORE_HEADERS);
}

async function test(request: Request, options: InfraSettingsRoutesOptions): Promise<Response> {
  const body = await readJsonWithLimit(request, { maxBytes: options.maxBodyBytes });
  const target = isPlainObject(body) ? TARGETS.find((name) => name === body.target) : undefined;
  if (!isPlainObject(body) || !target) return invalid(`target must be one of: ${TARGETS.join(', ')}`);
  const { config } = body;
  if (config !== undefined && !isPlainObject(config)) return invalid('config must be a JSON object');

  const started = Date.now();
  let result: InfraTestResult;
  try {
    result = await options.testTarget(target, config);
  } catch (error) {
    report(options, error, 'test');
    result = { ok: false, error: 'Connection test failed' };
  }
  const answer = { ...result, latencyMs: result.latencyMs ?? Date.now() - started };
  return json(redact(answer), 200, NO_STORE_HEADERS);
}

async function handle(
  request: Request,
  options: InfraSettingsRoutesOptions,
  action: InfraSettingsAction,
): Promise<Response> {
  try {
    const result = await options.authorize(request, action);
    if (result instanceof Response) return result;
    if (result === null || result === undefined) {
      return apiError(401, 'unauthorized', 'Authentication required', { headers: NO_STORE_HEADERS });
    }
    const actor = result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result || null;
    if (actor === null || !mayConfigureService(actor)) {
      return apiError(403, 'forbidden', 'Admin right required', { headers: NO_STORE_HEADERS });
    }
    if (action === 'read') return await readConfig(options);
    if (options.csrf !== false) assertCsrf(request, options.csrf ?? {});
    return action === 'test' ? await test(request, options) : await save(request, options, actor);
  } catch (error) {
    report(options, error, action);
    if (isPublicError(error)) {
      return apiError(error.status, error.code, error.message, { retryAfter: error.retryAfter, headers: NO_STORE_HEADERS });
    }
    return apiError(503, 'service_unavailable', 'Infrastructure settings unavailable', { headers: NO_STORE_HEADERS });
  }
}

/** Single Web-Standard router for `<basePath>` and `<basePath>/test`. */
export function createInfraSettingsRoutes(
  options: InfraSettingsRoutesOptions,
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? DEFAULT_BASE_PATH).replace(/\/+$/, '');
  const notAllowed = (allow: string): Response =>
    apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow } });
  return async (request) => {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
    if (pathname === `${basePath}/test`) {
      return request.method === 'POST' ? handle(request, options, 'test') : notAllowed('POST');
    }
    if (pathname !== basePath) return apiError(404, 'not_found', 'Not found', { headers: NO_STORE_HEADERS });
    if (request.method === 'GET') return handle(request, options, 'read');
    if (request.method === 'PATCH' || request.method === 'POST') return handle(request, options, 'update');
    return notAllowed('GET, PATCH, POST');
  };
}
