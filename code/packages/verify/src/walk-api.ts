/**
 * API-only walk runner (`UI_ENABLED=false`, no browser).
 *
 * Starts the service with `UI_ENABLED=false` (or targets `--url`), signs in at
 * `/api/auth/login` with the start password, mints an API key via `POST /api/keys`,
 * signs out, and exercises all API steps using plain `fetch` requests and
 * `Authorization: Bearer <key>` alone. Also verifies all exercised `/api/` routes
 * against `/api/openapi.json` and API-key acceptance via `checkApiRequestsCoverage`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkApiRequestsCoverage, type ApiRequestRecord } from './http.js';
import { startArgs, watchOutput } from './walkStart.js';

export interface FakeApiWalkServer {
  url: string;
  seen: Array<{ method: string; path: string }>;
  close: () => Promise<void>;
}

/** Local fake OpenAI + MCP server so no test reaches a real model. */
export async function startFakeApiWalkServer(): Promise<FakeApiWalkServer> {
  const seen: Array<{ method: string; path: string }> = [];
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = (req.url ?? '/').split('?')[0]!;
      const method = req.method ?? 'GET';
      seen.push({ method, path });
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }

      res.setHeader('content-type', 'application/json');
      if (path === '/v1/models') {
        res.end(JSON.stringify({
          object: 'list',
          data: [
            { id: 'fake-chat', object: 'model' },
            { id: 'fake-embed', object: 'model' },
          ],
        }));
        return;
      }
      if (path === '/v1/embeddings') {
        const input = Array.isArray(body.input) ? body.input : [body.input ?? ''];
        res.end(JSON.stringify({
          object: 'list',
          data: input.map((_, index) => ({ object: 'embedding', index, embedding: [0.1, 0.2, 0.3] })),
          model: body.model ?? 'fake-embed',
        }));
        return;
      }
      if (path === '/v1/chat/completions') {
        res.end(JSON.stringify({
          id: 'chatcmpl-fake',
          object: 'chat.completion',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          }],
        }));
        return;
      }
      if (path === '/mcp') {
        const rpcMethod = typeof body.method === 'string' ? body.method : '';
        const id = body.id ?? 1;
        if (rpcMethod === 'initialize') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake-mcp', version: '1.0.0' } },
          }));
          return;
        }
        if (rpcMethod === 'tools/list') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { tools: [{ name: 'fake_ping', description: 'Fake ping tool', inputSchema: { type: 'object', properties: {} } }] },
          }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    seen,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

export interface WalkApiStepContext {
  baseUrl: string;
  fakeUrl: string;
  username: string;
  password: string;
  scopes: string[];
  apiKey?: string;
  providerId?: string;
  timeoutMs: number;
  observedApiRequests: ApiRequestRecord[];
  request: (
    method: string,
    path: string,
    options?: { body?: unknown; cookie?: string; useKey?: boolean; headers?: Record<string, string> },
  ) => Promise<{ status: number; headers: Headers; body: unknown }>;
}

export interface WalkApiStep {
  id: string;
  title: string;
  run: (ctx: WalkApiStepContext) => Promise<void>;
}

export interface WalkApiStepResult {
  id: string;
  title: string;
  status: 'passed' | 'failed';
  detail?: string;
}

export interface WalkApiOptions {
  /** Service directory to start with `UI_ENABLED=false` when `baseUrl` is omitted. */
  dir?: string;
  /** Already-running service URL (must have `UI_ENABLED=false`). */
  baseUrl?: string;
  username?: string;
  password?: string;
  databaseUrl?: string;
  timeoutMs?: number;
}

export interface WalkApiResult {
  ok: boolean;
  steps: WalkApiStepResult[];
  observedApiRequests: ApiRequestRecord[];
  output: string;
}

function assertStatus(status: number, expected: number | readonly number[], label: string, body?: unknown): void {
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(status)) {
    throw new Error(`${label}: expected HTTP ${allowed.join(' or ')}, got ${status} (${JSON.stringify(body)})`);
  }
}

interface WalkableSettingField {
  key?: unknown;
  type?: unknown;
  locked?: unknown;
  adminOnly?: unknown;
  secret?: unknown;
  min?: unknown;
  max?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Picks a writable, non-locked, non-adminOnly integer setting from `GET /api/settings`,
 * choosing a new value within `[min, max]` and computing its restore value.
 */
function pickWritableIntSetting(
  payload: unknown,
): { key: string; nextValue: number; restoreValue: unknown } | null {
  if (!isPlainRecord(payload) || !Array.isArray(payload.fields)) return null;
  const values = isPlainRecord(payload.values) ? payload.values : {};
  const sources = isPlainRecord(payload.sources) ? payload.sources : {};

  for (const rawField of payload.fields) {
    if (!isPlainRecord(rawField)) continue;
    const field = rawField as WalkableSettingField;
    if (typeof field.key !== 'string' || field.key.length === 0) continue;
    if (field.type !== 'int' || field.locked === true || field.adminOnly === true || field.secret === true) {
      continue;
    }

    const min = typeof field.min === 'number' && Number.isFinite(field.min) ? Math.ceil(field.min) : undefined;
    const max = typeof field.max === 'number' && Number.isFinite(field.max) ? Math.floor(field.max) : undefined;
    if (min !== undefined && max !== undefined && min > max) continue;

    const current = values[field.key];
    let nextValue: number | undefined;
    if (typeof current === 'number' && Number.isSafeInteger(current)) {
      const up = current + 1;
      const down = current - 1;
      if ((min === undefined || up >= min) && (max === undefined || up <= max)) {
        nextValue = up;
      } else if ((min === undefined || down >= min) && (max === undefined || down <= max)) {
        nextValue = down;
      }
    } else {
      nextValue = min !== undefined ? min : max !== undefined ? Math.min(1, max) : 1;
    }

    if (nextValue === undefined) continue;
    const restoreValue = sources[field.key] === 'default' || current === undefined || current === null ? null : current;
    return { key: field.key, nextValue, restoreValue };
  }

  return null;
}

export const API_WALK_STEPS: readonly WalkApiStep[] = [
  {
    id: 'ui-disabled',
    title: 'Web interface is switched off (UI_ENABLED=false)',
    run: async (ctx) => {
      const res = await ctx.request('GET', '/');
      assertStatus(res.status, 404, 'GET /', res.body);
      if (!res.body || typeof res.body !== 'object' || (res.body as { error?: string }).error !== 'ui_disabled') {
        throw new Error(`GET /: expected { error: "ui_disabled" }, got ${JSON.stringify(res.body)}`);
      }
    },
  },
  {
    id: 'public-endpoints',
    title: 'Health, readiness, capabilities, and OpenAPI description respond',
    run: async (ctx) => {
      assertStatus((await ctx.request('GET', '/api/health')).status, 200, 'GET /api/health');
      assertStatus((await ctx.request('GET', '/api/ready')).status, 200, 'GET /api/ready');
      const caps = await ctx.request('GET', '/api/capabilities');
      assertStatus(caps.status, 200, 'GET /api/capabilities');
      const rawScopes = (caps.body as { scopes?: Array<string | { name?: string }> } | undefined)?.scopes;
      if (Array.isArray(rawScopes)) {
        const names = rawScopes
          .map((entry) => (typeof entry === 'string' ? entry : entry?.name))
          .filter((name): name is string => typeof name === 'string' && name.length > 0);
        if (names.length > 0) ctx.scopes = names;
      }
      const spec = await ctx.request('GET', '/api/openapi.json');
      assertStatus(spec.status, 200, 'GET /api/openapi.json', spec.body);
    },
  },
  {
    id: 'mint-key',
    title: 'Sign in at /api/auth/login, mint API key via POST /api/keys, and sign out',
    run: async (ctx) => {
      const login = await ctx.request('POST', '/api/auth/login', {
        body: { username: ctx.username, password: ctx.password },
        headers: { origin: new URL(ctx.baseUrl).origin },
      });
      assertStatus(login.status, 200, 'POST /api/auth/login', login.body);
      const setCookie = login.headers.get('set-cookie');
      if (!setCookie) throw new Error('POST /api/auth/login did not return a session cookie');
      const cookie = setCookie.split(';')[0]!;

      const created = await ctx.request('POST', '/api/keys', {
        body: { name: 'walk-api', scopes: ctx.scopes },
        cookie,
        headers: { origin: new URL(ctx.baseUrl).origin },
      });
      assertStatus(created.status, [200, 201], 'POST /api/keys', created.body);
      const payload = created.body as { key?: string; token?: string; apiKey?: string };
      const apiKey = payload.key ?? payload.token ?? payload.apiKey;
      if (!apiKey) throw new Error(`POST /api/keys did not return a key: ${JSON.stringify(created.body)}`);
      ctx.apiKey = apiKey;

      const logout = await ctx.request('POST', '/api/auth/logout', {
        cookie,
        headers: { origin: new URL(ctx.baseUrl).origin },
      });
      assertStatus(logout.status, [200, 204], 'POST /api/auth/logout', logout.body);
    },
  },
  {
    id: 'session-and-keys',
    title: 'Read session and API keys with the API key',
    run: async (ctx) => {
      const session = await ctx.request('GET', '/api/auth/session', { useKey: true });
      assertStatus(session.status, 200, 'GET /api/auth/session', session.body);
      const keys = await ctx.request('GET', '/api/keys', { useKey: true });
      assertStatus(keys.status, 200, 'GET /api/keys', keys.body);
    },
  },
  {
    id: 'settings-and-preferences',
    title: 'Read and update settings and user preferences via API key',
    run: async (ctx) => {
      const settingsRes = await ctx.request('GET', '/api/settings', { useKey: true });
      assertStatus(settingsRes.status, 200, 'GET /api/settings', settingsRes.body);
      const candidate = pickWritableIntSetting(settingsRes.body);
      if (candidate) {
        const patchSettings = await ctx.request('PATCH', '/api/settings', {
          useKey: true,
          body: { [candidate.key]: candidate.nextValue },
        });
        assertStatus(patchSettings.status, 200, 'PATCH /api/settings', patchSettings.body);
        const restoreSettings = await ctx.request('PATCH', '/api/settings', {
          useKey: true,
          body: { [candidate.key]: candidate.restoreValue },
        });
        assertStatus(restoreSettings.status, 200, 'PATCH /api/settings (restore)', restoreSettings.body);
      }

      assertStatus((await ctx.request('GET', '/api/user/preferences', { useKey: true })).status, 200, 'GET /api/user/preferences');
      const patchPrefs = await ctx.request('PATCH', '/api/user/preferences', {
        useKey: true,
        body: { theme: 'dark' },
      });
      assertStatus(patchPrefs.status, 200, 'PATCH /api/user/preferences', patchPrefs.body);
    },
  },
  {
    id: 'providers-and-roles',
    title: 'Create provider, add model, bind and test model role via API key',
    run: async (ctx) => {
      assertStatus((await ctx.request('GET', '/api/providers', { useKey: true })).status, 200, 'GET /api/providers');
      const created = await ctx.request('POST', '/api/providers', {
        useKey: true,
        body: { type: 'openai', name: 'Fake Walk', config: { baseURL: ctx.fakeUrl, apiKey: 'fake-key' } },
      });
      assertStatus(created.status, [200, 201], 'POST /api/providers', created.body);
      const providerId = (created.body as { id?: string }).id;
      if (!providerId) throw new Error('POST /api/providers did not return id');
      ctx.providerId = providerId;

      const addedModel = await ctx.request('POST', `/api/providers/${providerId}/models`, {
        useKey: true,
        body: { type: 'chat', key: 'fake-chat', name: 'Fake chat' },
      });
      assertStatus(addedModel.status, [200, 201], `POST /api/providers/${providerId}/models`, addedModel.body);

      const targets = [{ providerId, modelKey: 'fake-chat' }];
      assertStatus((await ctx.request('GET', '/api/model-roles', { useKey: true })).status, 200, 'GET /api/model-roles');
      const putRoles = await ctx.request('PUT', '/api/model-roles', {
        useKey: true,
        body: { roles: { agent: { targets }, reranker: { targets } } },
      });
      assertStatus(putRoles.status, 200, 'PUT /api/model-roles', putRoles.body);

      const tested = await ctx.request('POST', '/api/model-roles/test', {
        useKey: true,
        body: { role: 'agent' },
      });
      assertStatus(tested.status, 200, 'POST /api/model-roles/test', tested.body);
    },
  },
  {
    id: 'mcp-servers-and-agents',
    title: 'Manage MCP servers and agents via API key',
    run: async (ctx) => {
      assertStatus((await ctx.request('GET', '/api/mcp-servers', { useKey: true })).status, 200, 'GET /api/mcp-servers');
      const created = await ctx.request('POST', '/api/mcp-servers', {
        useKey: true,
        body: { name: 'Docs', url: 'https://93.184.215.14/mcp', scope: 'global_optional' },
      });
      assertStatus(created.status, [200, 201], 'POST /api/mcp-servers', created.body);
      assertStatus((await ctx.request('GET', '/api/agents', { useKey: true })).status, 200, 'GET /api/agents');
    },
  },
  {
    id: 'assistant-and-mcp',
    title: 'Call assistant chat and MCP endpoint via API key',
    run: async (ctx) => {
      const chat = await ctx.request('POST', '/api/assistant/chat', {
        useKey: true,
        body: { input: 'hello' },
      });
      assertStatus(chat.status, 200, 'POST /api/assistant/chat', chat.body);

      const mcp = await ctx.request('POST', '/api/mcp', {
        useKey: true,
        headers: { accept: 'application/json, text/event-stream' },
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'walk-api', version: '1.0.0' } },
        },
      });
      assertStatus(mcp.status, 200, 'POST /api/mcp', mcp.body);
    },
  },
  {
    id: 'audit-and-users',
    title: 'Read audit log and local users via API key',
    run: async (ctx) => {
      assertStatus((await ctx.request('GET', '/api/audit', { useKey: true })).status, 200, 'GET /api/audit');
      assertStatus((await ctx.request('GET', '/api/auth/local-users', { useKey: true })).status, 200, 'GET /api/auth/local-users');
    },
  },
  {
    id: 'api-coverage',
    title: 'Every exercised /api/ route is in /api/openapi.json and accepts the API key',
    run: async (ctx) => {
      const items = await checkApiRequestsCoverage({
        baseUrl: ctx.baseUrl,
        apiKey: ctx.apiKey,
        requests: ctx.observedApiRequests,
        timeoutMs: ctx.timeoutMs,
      });
      const failures = items.filter((item) => item.message);
      if (failures.length > 0) {
        throw new Error(failures.map((f) => f.message).join('; '));
      }
    },
  },
];

function getFreePort(attempts = 20): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.on('error', (error) => {
      if (attempts <= 1) reject(error);
      else resolve(getFreePort(attempts - 1));
    });
    server.listen(randomInt(20_000, 28_000), '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        server.close(() => reject(new Error('Failed to obtain free port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve();
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitForHealth(baseUrl: string, child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not started';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`service exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.status === 200) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health: ${lastError}`);
}

export async function runWalkApi(options: WalkApiOptions): Promise<WalkApiResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const fake = await startFakeApiWalkServer();
  const observedApiRequests: ApiRequestRecord[] = [];
  const steps: WalkApiStepResult[] = [];

  let child: ChildProcess | undefined;
  let dataDir: string | undefined;
  let baseUrl = options.baseUrl?.replace(/\/+$/, '');
  const username = options.username ?? 'walk-admin';
  const password = options.password ?? `walk-${randomBytes(8).toString('hex')}`;

  try {
    if (!baseUrl) {
      if (!options.dir) throw new Error('runWalkApi requires either dir or baseUrl');
      // Loaded here, so that the other commands of the built CLI need no core.
      const { DEFAULT_SCRYPT_PARAMS, hashPassword } = await import('@agent-fabric/core/auth');
      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      dataDir = mkdtempSync(join(tmpdir(), 'af-walk-api-'));
      const args = startArgs(options.dir, port);
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'production',
        // A walk is a test: SQLite and local blobs in its temporary DATA_DIR.
        AF_TEST_ALLOW_LOCAL_STATE: 'true',
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
        PUBLIC_URL: baseUrl,
        DATA_DIR: dataDir,
        UI_ENABLED: 'false',
        LOCAL_LOGIN_ENABLED: 'true',
        LOCAL_ADMIN_ENABLED: 'true',
        LOCAL_ADMIN_USERNAME: username,
        LOCAL_ADMIN_PASSWORD_HASH: await hashPassword(password, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 }),
        AF_TEMPLATE_AUTH_COOKIE_SECURE: 'false',
        AUTH_SESSION_SECRET: randomBytes(32).toString('hex'),
        APP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        ...(options.databaseUrl ? { DB_BACKEND: 'postgres', DATABASE_URL: options.databaseUrl } : {}),
      };
      child = spawn(process.execPath, args, {
        cwd: options.dir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const notReady = watchOutput(child);
      try {
        await waitForHealth(baseUrl, child, timeoutMs);
      } catch (error) {
        throw await notReady(error instanceof Error ? error.message : String(error));
      }
    }

    const ctx: WalkApiStepContext = {
      baseUrl,
      fakeUrl: fake.url,
      username,
      password,
      scopes: ['*'],
      timeoutMs,
      observedApiRequests,
      request: async (method, path, init = {}) => {
        const headers: Record<string, string> = { ...init.headers };
        if (init.body !== undefined) headers['content-type'] ??= 'application/json';
        if (init.cookie) headers.cookie = init.cookie;
        if (init.useKey) {
          if (!ctx.apiKey) throw new Error('API key not minted yet');
          headers.authorization = `Bearer ${ctx.apiKey}`;
        }
        if (path.startsWith('/api/')) {
          observedApiRequests.push({ method: method.toUpperCase(), path });
        }
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        let body: unknown = text;
        try {
          body = text ? JSON.parse(text) : undefined;
        } catch {
          /* keep raw text */
        }
        return { status: res.status, headers: res.headers, body };
      },
    };

    for (const step of API_WALK_STEPS) {
      try {
        await step.run(ctx);
        steps.push({ id: step.id, title: step.title, status: 'passed' });
      } catch (error) {
        steps.push({
          id: step.id,
          title: step.title,
          status: 'failed',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const ok = steps.every((s) => s.status === 'passed');
    const output = steps
      .map((s) => `${s.status === 'passed' ? '✓' : '✗'} ${s.id} ${s.title}${s.detail ? `: ${s.detail}` : ''}`)
      .join('\n');
    return { ok, steps, observedApiRequests, output };
  } finally {
    if (child) await stopChild(child);
    await fake.close();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  }
}
