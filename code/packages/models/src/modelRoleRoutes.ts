/**
 * Read, save and try the model roles of a service:
 * `GET`, `PUT /api/model-roles` and `POST /api/model-roles/test`.
 */

import { deflateSync, crc32 } from 'node:zlib';
import {
  OpenAiChatModel,
  OpenAiEmbeddingModel,
  createOpenAiClient,
  type RoleCatalogue,
  type RoleSlot,
  type RoleSlotTarget,
} from '@agent-fabric/core/ai';
import { assertCsrf, createActor, writeAuditLog, type Actor, type CsrfConfig } from '@agent-fabric/core/auth';
import { mayConfigureService } from '@agent-fabric/core/contract';
import { apiError, isPublicError, readJsonWithLimit, type OpenApiRoute } from '@agent-fabric/core/ops';
import { scrubPii } from './piiGuard.js';
import type { ProviderRoutesAuditSink } from './providerRoutes.js';
import type { ModelRegistry } from './registry.js';
import { RerankerClient } from './reranker.js';
import { ModelSlotRunner, createGatewayEndpointResolver, type ResolvedGatewayEndpoint } from './slotRunner.js';
import { extractTextWithOcr, synthesizeSpeech, transcribeAudio } from './specialists.js';
import { SystemOneClient } from './systemOne.js';
import type { FetchLike } from './types.js';

const BASE_PATH = '/api/model-roles';
const MAX_TEST_MS = 15_000;

export interface ModelRoleRoutesOptions {
  /** The service's catalogue, for example from `defineModelRoles`. */
  roles: RoleCatalogue<any>;
  registry: ModelRegistry;
  /**
   * The caller of a request (session or API key): null without one, false when
   * refused. The same forms as for `createProviderRoutes`.
   */
  authorize: (request: Request) => Actor | Response | boolean | null | Promise<Actor | Response | boolean | null>;
  /**
   * Short lower-case service name. When given, the caller needs the admin right
   * or a right covering `<service>:config:write`, and no other right counts.
   */
  service?: string;
  /** Receives one `model_roles.updated` entry per save. */
  audit?: ProviderRoutesAuditSink;
  /** Defaults to `/api/model-roles`. */
  basePath?: string;
  /** CSRF config for writing requests; `false` turns the check off. */
  csrf?: CsrfConfig | false;
  /** Environment for targets without a provider (`OPENAI_BASE_URL`, ...). Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Time one test may take; 15 seconds at most, which is the default. */
  testTimeoutMs?: number;
  fetchImpl?: FetchLike;
}

export interface ModelRoleTestResult {
  ok: boolean;
  latencyMs: number;
  /** Names no key and no address. */
  error?: string;
}

/** A failure whose message is safe to show. */
class TestFailure extends Error {}

/** What the requests of one attempt came to; the clients themselves hide it. */
interface Seen {
  status?: number;
  unreachable?: boolean;
  /** Text of the last successful transcription, which may be empty. */
  transcript?: string;
}

function trackingFetch(base: FetchLike, deadline: AbortSignal, seen: Seen): FetchLike {
  return async (input, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    let res: Response;
    try {
      res = await base(input, { ...init, signal });
    } catch (err) {
      seen.unreachable = true;
      throw err;
    }
    seen.status = res.status;
    if (res.ok && String(input).endsWith('/audio/transcriptions')) {
      const body = (await res.clone().json().catch(() => undefined)) as { text?: unknown } | undefined;
      if (typeof body?.text === 'string') seen.transcript = body.text;
    }
    return res;
  };
}

/** One second of a 440 Hz tone as 16 kHz mono WAV. */
function toneWav(): Buffer {
  const rate = 16_000;
  const wav = Buffer.alloc(44 + rate * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + rate * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i++) {
    wav.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  }
  return wav;
}

/** The word "OK" in black on white, as a grayscale PNG. */
function wordPng(): Buffer {
  const glyphs = ['.###. #...#', '#...# #..#.', '#...# ###..', '#...# #..#.', '.###. #...#'];
  const scale = 8;
  const margin = 2;
  const width = (glyphs[0]!.length + margin * 2) * scale;
  const height = (glyphs.length + margin * 2) * scale;
  const rows = Buffer.alloc((width + 1) * height, 255);
  for (let y = 0; y < height; y++) {
    rows[y * (width + 1)] = 0; // filter type of the row
    for (let x = 0; x < width; x++) {
      const dot = glyphs[Math.floor(y / scale) - margin]?.[Math.floor(x / scale) - margin];
      if (dot === '#') rows[y * (width + 1) + 1 + x] = 0;
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth; colour type 0 is grayscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

interface Attempt {
  role: string;
  category: string;
  target: RoleSlotTarget;
  timeoutMs: number;
  signal: AbortSignal;
  fetch: FetchLike;
  seen: Seen;
}

/** Makes one small call to one target; throws when it did not work. */
async function tryTarget(options: ModelRoleRoutesOptions, attempt: Attempt): Promise<void> {
  const { role, category, target, timeoutMs, signal, seen } = attempt;
  const env = options.env ?? process.env;
  const providers = options.registry.activeProviders;
  const provider = target.providerId
    ? providers.find((p) => p.id === target.providerId)
    : (providers.find((p) => p.type === 'openai') ?? providers.find((p) => Boolean(p.config?.baseURL)));
  if (target.providerId && !provider) throw new TestFailure('Unknown provider');

  const resolveEndpoint = createGatewayEndpointResolver({ getConfiguredProviders: () => providers, env });
  const endpoint = (): ResolvedGatewayEndpoint => {
    const resolved = resolveEndpoint(target, timeoutMs);
    if (!resolved) throw new TestFailure('The provider has no server address');
    return resolved;
  };
  const client = () => {
    const { baseURL, apiKey, headers } = endpoint();
    return createOpenAiClient({ env: {}, baseUrl: baseURL, apiKey, headers, timeoutMs, fetch: attempt.fetch });
  };
  // Other provider types speak through their own adapter in the registry.
  const adapter = provider && (provider.type !== 'openai' || !provider.config?.baseURL) ? provider : undefined;

  // By key, before the category: a reranker is never tried with a chat call.
  if (role === 'reranker') {
    const { baseURL, headers } = endpoint();
    const reranker = new RerankerClient({
      baseUrl: baseURL,
      model: target.modelKey,
      headers,
      timeoutMs,
      skipThreshold: 0,
      signal,
      fetch: attempt.fetch,
    });
    const result = await reranker.rerank({
      query: 'What colour is the sky?',
      documents: ['The sky is blue.', 'Bread is baked in an oven.'],
    });
    if (result.failOpen) throw new TestFailure('The model server sent an unusable answer');
    return;
  }

  if (category === 'chat') {
    const content = 'Reply with the single word OK.';
    if (adapter) {
      const llm = await options.registry.loadChatModel(adapter.id, target.modelKey);
      await llm.generateText({ messages: [{ role: 'user', content }], signal, options: { maxTokens: 16 } });
    } else {
      await new OpenAiChatModel(client(), target.modelKey).complete({
        messages: [{ role: 'user', content }],
        maxTokens: 16,
        signal,
      });
    }
    return;
  }

  if (role === 'embedding') {
    let vectors: number[][];
    if (adapter) {
      const model = await options.registry.loadEmbeddingModel(adapter.id, target.modelKey);
      vectors = await model.embedText(['ping']);
    } else {
      vectors = (await new OpenAiEmbeddingModel(client(), target.modelKey).embed({ input: ['ping'], signal }))
        .embeddings;
    }
    if (!vectors[0]?.length) throw new TestFailure('The model server sent an unusable answer');
    return;
  }

  if (role === 'decision') {
    const { baseURL, headers } = endpoint();
    const systemOne = new SystemOneClient({ baseUrl: baseURL, headers, timeoutMs, signal, fetch: attempt.fetch });
    await systemOne.ask({
      model: target.modelKey,
      state: 'The sky is blue.',
      questions: { check: { type: 'noul', instructions: 'Does the text name a colour?' } },
    });
    return;
  }

  // The specialist clients read a role slot; give them one that holds this target only.
  endpoint();
  const runner = new ModelSlotRunner({
    getRoleSlot: (name) =>
      name === role ? { enabled: true, targets: [{ ...target, timeoutMs }], failOpen: false } : undefined,
    resolveEndpoint,
    fetchImpl: attempt.fetch,
    enableSlotProbing: false,
    logger: { info: () => {}, warn: () => {} },
  });
  const unusable = new TestFailure('The model server sent an unusable answer');

  if (role === 'stt') {
    const result = await transcribeAudio(toneWav(), 'tone.wav', 'audio/wav', runner);
    // A tone holds no words, so an empty transcript still shows a working model.
    if (!result && seen.transcript === undefined) throw unusable;
  } else if (role === 'tts') {
    const result = await synthesizeSpeech('Hello', runner);
    if (!result?.audio.length) throw unusable;
  } else if (role === 'ocr') {
    if ((await extractTextWithOcr(wordPng(), 'image/png', runner)) === null) throw unusable;
  } else if (role === 'pii_guard') {
    await scrubPii('Send the report to jane.doe@example.com today.', runner);
  } else {
    throw new TestFailure('There is no test for this role');
  }
}

function describeFailure(err: unknown, seen: Seen, deadline: AbortSignal): string {
  const status = (err as { status?: unknown } | null)?.status;
  const code = typeof status === 'number' ? status : seen.status;
  if (code !== undefined && code >= 400) return `The model server answered HTTP ${code}`;
  const name = err instanceof Error ? `${err.name} ${err.constructor.name}` : '';
  if (deadline.aborted || /Timeout/.test(name) || (err as { code?: unknown } | null)?.code === 'TIMEOUT') {
    return 'The model server did not answer in time';
  }
  // Only the fixed texts above and below leave this function: others may hold a key or an address.
  if (err instanceof TestFailure) return err.message;
  if (seen.unreachable) return 'The model server could not be reached';
  if (err instanceof Error && err.message.includes('Invalid Model Selected')) {
    return "The model is not in the provider's list";
  }
  return 'The model server sent an unusable answer';
}

async function testRole(
  options: ModelRoleRoutesOptions,
  role: string,
  targets: RoleSlotTarget[],
): Promise<ModelRoleTestResult> {
  if (targets.length === 0) return { ok: false, latencyMs: 0, error: 'No model is set for this role' };

  const limit = Math.min(options.testTimeoutMs ?? MAX_TEST_MS, MAX_TEST_MS);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), limit);
  // Ends the wait also for calls that take no signal.
  const expired = new Promise<never>((_, reject) => {
    deadline.signal.addEventListener('abort', () => reject(new DOMException('Timed out', 'TimeoutError')));
  });
  expired.catch(() => {});

  const started = Date.now();
  const { category } = options.roles.getDefinition(role);
  let error = '';
  try {
    for (const target of targets) {
      const seen: Seen = {};
      try {
        const attempt = tryTarget(options, {
          role,
          category,
          target,
          timeoutMs: Math.min(target.timeoutMs ?? limit, limit),
          signal: deadline.signal,
          fetch: trackingFetch(options.fetchImpl ?? globalThis.fetch, deadline.signal, seen),
          seen,
        });
        await Promise.race([attempt, expired]);
        return { ok: true, latencyMs: Date.now() - started };
      } catch (err) {
        error = describeFailure(err, seen, deadline.signal);
      }
      if (deadline.signal.aborted) break;
    }
    return { ok: false, latencyMs: Date.now() - started, error };
  } finally {
    clearTimeout(timer);
  }
}

class BadRequest extends Error {
  constructor(
    message: string,
    readonly code = 'validation_error',
  ) {
    super(message);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTargetList(value: unknown): RoleSlotTarget[] {
  if (!Array.isArray(value)) throw new BadRequest('targets must be a list');
  return value.map((item: unknown) => {
    if (!isObject(item) || typeof item.modelKey !== 'string' || !item.modelKey.trim()) {
      throw new BadRequest('Each target needs a modelKey');
    }
    const { providerId, timeoutMs } = item;
    if (providerId !== undefined && typeof providerId !== 'string') {
      throw new BadRequest('providerId must be text');
    }
    if (timeoutMs !== undefined && !(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)) {
      throw new BadRequest('timeoutMs must be a number above 0');
    }
    return {
      ...(providerId?.trim() ? { providerId: providerId.trim() } : {}),
      modelKey: item.modelKey.trim(),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  });
}

function parseSlotPatch(value: unknown): Partial<RoleSlot> {
  if (!isObject(value)) throw new BadRequest('Each role must be an object');
  const patch: Partial<RoleSlot> = {};
  for (const flag of ['enabled', 'failOpen'] as const) {
    if (value[flag] === undefined) continue;
    if (typeof value[flag] !== 'boolean') throw new BadRequest(`${flag} must be true or false`);
    patch[flag] = value[flag];
  }
  if (value.targets !== undefined) patch.targets = parseTargetList(value.targets);
  return patch;
}

function isKnownRole(roles: RoleCatalogue<any>, key: unknown): key is string {
  return roles.definitions.some((d) => d.key === key);
}

function describeRoles(roles: RoleCatalogue<any>) {
  const slots = roles.definitions.map((definition) => {
    const key = definition.key;
    const slot = { ...roles.getSlot(key), source: roles.getSlotSource(key), envVar: roles.envVar(key) };
    return [key, slot] as const;
  });
  return {
    definitions: roles.definitions.map((d) => ({ ...d, envVar: roles.envVar(d.key) })),
    roles: Object.fromEntries(slots),
  };
}

function unchanged(current: RoleSlot, patch: Partial<RoleSlot>): boolean {
  const targets = (list: RoleSlotTarget[]) =>
    JSON.stringify(list.map((t) => [t.providerId ?? '', t.modelKey, t.timeoutMs ?? 0]));
  return (
    (patch.enabled === undefined || patch.enabled === current.enabled) &&
    (patch.failOpen === undefined || patch.failOpen === current.failOpen) &&
    (patch.targets === undefined || targets(patch.targets) === targets(current.targets))
  );
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await readJsonWithLimit<unknown>(request);
  if (!isObject(body)) throw new BadRequest('Request body must be a JSON object');
  return body;
}

function hasAdminRight(actor: Actor, service: string): boolean {
  const admin = ['*', 'admin', `${service}:admin`, 'core:admin'];
  return Boolean(actor.roles?.includes('admin') || [...(actor.scopes ?? []), ...(actor.grants ?? [])].some((g) => admin.includes(g)));
}

/**
 * Request handler for the model role addresses. Every address needs the admin
 * right: the `admin` role, or an API key with `<service>:admin` or `core:admin`.
 * With the option `service`, the role `admin`, `*` or a right covering
 * `<service>:config:write` is needed instead.
 */
export function createModelRoleRoutes(options: ModelRoleRoutesOptions): (request: Request) => Promise<Response> {
  const { roles } = options;
  const basePath = options.basePath ?? BASE_PATH;
  const json = (body: unknown) => Response.json(body, { headers: { 'cache-control': 'no-store' } });

  async function save(request: Request, actor: Actor): Promise<Response> {
    const body = await readBody(request);
    if (!isObject(body.roles)) throw new BadRequest('roles must be an object');

    // Check every sent role before the first one is saved.
    const changes: Array<[string, Partial<RoleSlot>]> = [];
    for (const [key, value] of Object.entries(body.roles)) {
      if (!isKnownRole(roles, key)) throw new BadRequest(`Unknown role "${key}"`, 'unknown_role');
      const patch = parseSlotPatch(value);
      if (roles.getSlotSource(key) === 'environment') {
        // The page sends every role back, so an unchanged locked one is left alone.
        if (unchanged(roles.getSlot(key), patch)) continue;
        return apiError(409, 'role_locked', `Role "${key}" is set by ${roles.envVar(key)}`);
      }
      changes.push([key, patch]);
    }

    for (const [key, patch] of changes) await roles.saveSlot(key, patch);
    if (changes.length > 0 && options.audit) {
      const entry = {
        actor: actor.subject ?? null,
        authMethod: actor.authMethod ?? null,
        tenantId: actor.tenantId,
        resourceType: 'model_roles',
        action: 'model_roles.updated',
        detail: { roles: changes.map(([key]) => key) },
      };
      if (typeof options.audit === 'function') await options.audit(entry);
      else await writeAuditLog(entry, { store: options.audit });
    }
    return json(describeRoles(roles));
  }

  async function test(request: Request): Promise<Response> {
    const body = await readBody(request);
    if (!isKnownRole(roles, body.role)) throw new BadRequest('Unknown role', 'unknown_role');
    const targets = body.targets === undefined ? roles.getSlot(body.role).targets : parseTargetList(body.targets);
    return json(await testRole(options, body.role, targets));
  }

  return async (request) => {
    try {
      const path = new URL(request.url).pathname.replace(/\/+$/, '');
      if (path !== basePath && path !== `${basePath}/test`) return apiError(404, 'not_found', 'Not found');
      const allowed = path === basePath ? ['GET', 'PUT'] : ['POST'];
      if (!allowed.includes(request.method)) {
        return apiError(405, 'method_not_allowed', 'Method not allowed', { headers: { allow: allowed.join(', ') } });
      }

      const result = await options.authorize(request);
      if (result instanceof Response) return result;
      if (result === null || result === undefined) {
        return apiError(401, 'unauthorized', 'Authentication required');
      }
      const actor = result === true ? createActor({ subject: 'admin', roles: ['admin'] }) : result;
      const allowedActor =
        actor &&
        (options.service === undefined ? hasAdminRight(actor, roles.service) : mayConfigureService(actor, options.service));
      if (!actor || !allowedActor) {
        return apiError(403, 'forbidden', 'The admin right is required');
      }
      if (request.method !== 'GET' && options.csrf !== false) assertCsrf(request, options.csrf ?? {});

      if (request.method === 'GET') return json(describeRoles(roles));
      return request.method === 'PUT' ? await save(request, actor) : await test(request);
    } catch (err) {
      if (err instanceof BadRequest) return apiError(400, err.code, err.message);
      if (isPublicError(err)) return apiError(err.status, err.code, err.message, { retryAfter: err.retryAfter });
      return apiError(503, 'service_unavailable', 'Model role service unavailable');
    }
  };
}

const targetSchema = {
  type: 'object',
  required: ['modelKey'],
  properties: {
    providerId: { type: 'string' },
    modelKey: { type: 'string' },
    timeoutMs: { type: 'number' },
  },
};
const slotSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    targets: { type: 'array', items: targetSchema },
    failOpen: { type: 'boolean' },
  },
};
const rolesSchema = {
  type: 'object',
  properties: {
    definitions: { type: 'array', items: { type: 'object' } },
    roles: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          ...slotSchema.properties,
          source: { type: 'string', enum: ['saved', 'environment', 'default'] },
          envVar: { type: 'string' },
          error: { type: 'string' },
        },
      },
    },
  },
};

/** The three addresses for `createOpenApiDocument`. */
export function buildModelRoleOpenApiRoutes(basePath: string = BASE_PATH): OpenApiRoute[] {
  const security: Record<string, string[]>[] = [{ bearerAuth: [] }, { cookieAuth: [] }];
  const shared = { tags: ['model-roles'], security };
  const refusals = {
    401: { description: 'Authentication required' },
    403: { description: 'The admin right is required' },
  };
  const body = (schema: Record<string, unknown>) => ({ required: true, schema });
  return [
    {
      ...shared,
      method: 'get',
      path: basePath,
      summary: 'Model role definitions, slots and the source of each value',
      responses: { 200: { description: 'Model roles', schema: rolesSchema }, ...refusals },
    },
    {
      ...shared,
      method: 'put',
      path: basePath,
      summary: 'Save the sent model roles',
      requestBody: body({
        type: 'object',
        required: ['roles'],
        properties: { roles: { type: 'object', additionalProperties: slotSchema } },
      }),
      responses: {
        200: { description: 'Model roles after saving', schema: rolesSchema },
        400: { description: 'Invalid role or slot' },
        409: { description: 'The role is set by the environment, or configuration is locked' },
        ...refusals,
      },
    },
    {
      ...shared,
      method: 'post',
      path: `${basePath}/test`,
      summary: 'Try one role with the sent or saved targets',
      requestBody: body({
        type: 'object',
        required: ['role'],
        properties: { role: { type: 'string' }, targets: { type: 'array', items: targetSchema } },
      }),
      responses: {
        200: {
          description: 'Result of one small model call',
          schema: {
            type: 'object',
            required: ['ok', 'latencyMs'],
            properties: { ok: { type: 'boolean' }, latencyMs: { type: 'number' }, error: { type: 'string' } },
          },
        },
        400: { description: 'Unknown role or invalid targets' },
        ...refusals,
      },
    },
  ];
}
