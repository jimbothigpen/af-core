import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpHandler, type McpToolDefinition } from '@agent-fabric/core/mcp';
import { httpContract } from '@agent-fabric/core/contract';
import { z } from 'zod';
import { main } from '../src/cli.js';
import { parseArgs } from '../src/args.js';
import {
  contractCheck,
  formatContractComparison,
  loadCoreContract,
  parseContractReports,
  type ContractCheckOptions,
} from '../src/contract.js';
import { contractProbes } from '../src/http.js';
import type { RunCommandOptions } from '../src/exec.js';

const runOptions: RunCommandOptions = { cwd: process.cwd(), timeoutMs: 20_000, verbose: false };
const corePackage = fileURLToPath(new URL('../../core', import.meta.url));
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A service directory that has this repository's core installed. */
function service(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-fx-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'node_modules/@agent-fabric'), { recursive: true });
  symlinkSync(corePackage, join(dir, 'node_modules/@agent-fabric/core'), 'dir');
  for (const [file, content] of Object.entries({ 'package.json': JSON.stringify({ name: 'af-xyz' }), ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

async function run(dir: string, options: ContractCheckOptions = {}) {
  return contractCheck(dir, { report: true, ...options })(runOptions);
}

/** `[kept, broken, excepted]` of one rule. */
function row(output: string | undefined, rule: string): Array<number | null> {
  const found = parseContractReports(output ?? '')[0]!.rows.find((entry) => entry.rule === rule)!;
  return [found.kept, found.broken, found.excepted];
}

const exceptions = (...list: object[]): string => JSON.stringify({ contract: { exceptions: list } });
const approved = { reason: 'needed by the worker', approvedBy: 'operator 2026-12-27' };

describe('rule env-read', () => {
  it('keeps names of coreEnv, defineServiceEnv, NODE_ENV and Next', async () => {
    const dir = service({
      'src/env.ts': `
        import { defineServiceEnv, defineSettings, getEnvOrFile } from 'core';
        const shared = { AF_XYZ_SHARED: { type: 'string' } };
        export const settings = defineServiceEnv('af-xyz', { ...shared, AF_XYZ_LIMIT: { type: 'int' } }, { alsoKnown: ['AF_XYZ_MODE'] });
        export const schema = defineSettings({ url: { type: 'string', env: 'PUBLIC_URL' } });
        export function read(env: NodeJS.ProcessEnv = process.env) {
          const { DATA_DIR } = env;
          env.AF_XYZ_WRITTEN = 'writing is not reading';
          return [env.PUBLIC_URL, process.env['AF_XYZ_LIMIT'], process.env.NODE_ENV, process.env.NEXT_RUNTIME,
            process.env.PORT, getEnvOrFile('DATABASE_URL'), env.AF_XYZ_MODE, env.AF_XYZ_ROLE_CHAT, DATA_DIR];
        }`,
    });
    const result = await run(dir);
    expect(result.output).not.toContain('FAIL');
    expect(result.ok).toBe(true);
    expect(row(result.output, 'env-read')[1]).toBe(0);
  });

  it('finds unknown names, old names, names it cannot see and own schemas', async () => {
    const dir = service({
      'src/env.ts': `
        const KEY = 'MY_KEY_NAME';
        export function read(env: NodeJS.ProcessEnv, name: string) {
          const { SOME_FLAG } = process.env;
          getEnvBool('HELPER_FLAG');
          defineSettings({ url: { type: 'string', env: 'SETTING_URL' } });
          schema.parse(process.env);
          return [env.CUSTOM_LOG_LEVEL, process.env.DATABASE_HOST, process.env[KEY], process.env[name], SOME_FLAG];
        }`,
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    for (const name of ['SOME_FLAG', 'HELPER_FLAG', 'SETTING_URL', 'CUSTOM_LOG_LEVEL', 'MY_KEY_NAME']) {
      expect(result.output).toContain(`${name} is neither in coreEnv`);
    }
    expect(result.output).toContain('DATABASE_HOST is an old name; use DB_HOST');
    expect(result.output).toContain('reads a name the source does not show');
    expect(result.output).toContain('parsed by an own schema');
    expect(result.output).toContain('FAIL env-read src/env.ts:');
  });

  it('does not count names of the operating system', async () => {
    const dir = service({
      'src/env.ts': `
        const { HOME, PATH } = process.env;
        getEnvOrFile('SHELL');
        export const all = [process.env.USER, process.env.LANG, process.env.LC_ALL, process.env['LC_CTYPE'],
          process.env.TZ, process.env.TMPDIR, process.env.TMP, process.env.TEMP, process.env.PWD];`,
    });
    const result = await run(dir);
    expect(result.output).not.toContain('FAIL');
    expect(row(result.output, 'env-read')).toEqual([0, 0, 0]);
  });

  it('counts names that only look like them', async () => {
    const dir = service({ 'src/env.ts': 'export const all = [process.env.HOME_DIR, process.env.MY_PATH, process.env.HOME];' });
    const result = await run(dir);
    expect(row(result.output, 'env-read')).toEqual([0, 2, 0]);
  });

  it('leaves tests and tooling alone', async () => {
    const dir = service({
      'test/a.ts': 'process.env.ONLY_IN_TEST;',
      'src/a.test.ts': 'process.env.ONLY_IN_TEST;',
      'scripts/build.mjs': 'process.env.ONLY_IN_SCRIPT;',
      'vitest.config.ts': 'process.env.ONLY_IN_CONFIG;',
      'docker/agent/image-test/run.mjs': 'process.env.ONLY_IN_TEST;',
      'e2e-tests/run.mjs': 'process.env.ONLY_IN_TEST;',
    });
    expect((await run(dir)).ok).toBe(true);
  });
});

describe('rule env-docs', () => {
  it('keeps known names in .env.example, compose files and README', async () => {
    const dir = service({
      '.env.example': '# PUBLIC_URL=\nDATA_DIR=/data\nAF_XYZ_ROLE_CHAT=\nPORT=3000\n# AUTH_SESSION_SECRET_FILE=\n',
      'README.md': 'Set `PUBLIC_URL` or `AUTH_SESSION_SECRET_FILE`; `AF_<SVC>_ROLE_<ROLE>` and `LOCAL_ADMIN_*` too.\n```sh\nDATA_DIR=./d NODE_ENV=production\n```\n',
      'docker-compose.yml': [
        'services:',
        '  app:',
        '    build: .',
        '    environment:',
        '    - PUBLIC_URL=https://xyz.example.test',
        '    - DATABASE_URL=postgres://db/x?password=${POSTGRES_PASSWORD}',
        '  db:',
        '    image: docker.io/library/postgres:18',
        '    environment:',
        '      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}',
      ].join('\n'),
    });
    const result = await run(dir);
    expect(result.output).not.toContain('FAIL');
    expect(row(result.output, 'env-docs')[0]).toBeGreaterThan(5);
  });

  it('names the present name for every old name', async () => {
    const renamed: [string, string][] = [
      ['AUTH_SESSION_TTL_SECONDS', 'AUTH_SESSION_MAX_AGE_SECONDS'],
      ['DATABASE_SSL_MODE', 'DB_SSL'],
      ['OIDC_ISSUER_URL', 'OIDC_ISSUER'],
      ['NEXTAUTH_URL', 'PUBLIC_URL'],
      ['APP_VERSION', 'BUILD_VERSION'],
      ['NEXT_PUBLIC_VERSION', 'BUILD_VERSION'],
      ['COMMIT_SHA', 'GIT_COMMIT'],
      ['GIT_SHA', 'GIT_COMMIT'],
      ['APP_REVISION', 'GIT_COMMIT'],
      ['REDIS_SENTINEL_HOSTS', 'REDIS_SENTINELS'],
      ['REDIS_SENTINEL_NODES', 'REDIS_SENTINELS'],
      ['DATABASE_HOST', 'DB_HOST'],
      ['DATABASE_PORT', 'DB_PORT'],
      ['DATABASE_NAME', 'DB_NAME'],
      ['DATABASE_USER', 'DB_USER'],
      ['DATABASE_PASSWORD', 'DB_PASSWORD'],
      ['DATABASE_POOL_MAX', 'DB_POOL_MAX'],
    ];
    const output = (await run(service({ '.env.example': renamed.map(([old]) => `# ${old}=\n`).join('') }))).output!;
    for (const [old, name] of renamed) expect(output).toContain(`${old} is an old name; use ${name}`);
  });

  it('finds unknown and old names in .env.example and compose, and only old names in README', async () => {
    const dir = service({
      '.env.example': '# NEXTAUTH_URL=\nCUSTOM_LOG_LEVEL=info\n',
      'README.md': 'Set `HTTP_PROXY`, `ANTHROPIC_AUTH_TOKEN`, `DOCKER_HOST` or `CUSTOM_LOG_LEVEL`. Formerly DATABASE_HOST.\n',
      'deploy/compose.prod.yaml': 'x-env: &env\n  SHARED_NAME: 1\nservices:\n  app:\n    image: af-xyz:latest\n    environment:\n      <<: *env\n      APP_SECRET: "${OTHER_SECRET}"\n',
    });
    const output = (await run(dir)).output!;
    expect(output).toContain('FAIL env-docs .env.example:1: NEXTAUTH_URL is an old name; use PUBLIC_URL');
    expect(output).toContain('FAIL env-docs .env.example:2: CUSTOM_LOG_LEVEL is neither');
    for (const name of ['HTTP_PROXY', 'ANTHROPIC_AUTH_TOKEN', 'DOCKER_HOST', 'CUSTOM_LOG_LEVEL']) {
      expect(output).not.toContain(`README.md:1: ${name}`);
    }
    expect(output).toContain('FAIL env-docs README.md:1: DATABASE_HOST is an old name');
    for (const name of ['SHARED_NAME', 'APP_SECRET', 'OTHER_SECRET']) expect(output).toContain(`${name} is neither`);
  });

  it('detects non-standard compose YAML, non-README markdown, and unlisted third-party images', async () => {
    const dir = service({
      'deploy/stack.yaml': [
        'services:',
        '  app:',
        '    image: af-xyz:latest',
        '    environment:',
        '      STACK_SECRET: "1"',
        '  metrics:',
        '    image: prom/prometheus:latest',
        '    environment:',
        '      PROM_RETENTION: 15d',
      ].join('\n'),
      'docs/setup.md': 'Set `CUSTOM_DOC_VAR` or formerly `DATABASE_HOST`.\n',
    });
    const output = (await run(dir)).output!;
    expect(output).toContain('FAIL env-docs deploy/stack.yaml:5: STACK_SECRET is neither');
    expect(output).not.toContain('PROM_RETENTION');
    expect(output).toContain('FAIL env-docs docs/setup.md:1: DATABASE_HOST is an old name; use DB_HOST');
    expect(output).not.toContain('CUSTOM_DOC_VAR');
  });
});

describe('rule error-response', () => {
  it('keeps successes, redirects and core helpers', async () => {
    const dir = service({
      'src/route.ts': `
        const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
        export const a = () => [new Response(null, { status: 204 }), Response.json({}), Response.json({}, { status: 201 }),
          apiError(404, 'not_found', 'Not found'), reply({}, 201), new Response(upstream.body, { status: upstream.status })];`,
    });
    const result = await run(dir);
    expect(result.ok).toBe(true);
    expect(row(result.output, 'error-response')[1]).toBe(0);
  });

  it('finds own error answers, also through a constant or an own helper', async () => {
    const dir = service({
      'src/route.ts': `
        const DENIED = { status: 401 };
        export const a = () => new Response('no', { status: 404 });
        export const b = () => Response.json({ error: 'x' }, DENIED);
        export const c = (ok: boolean) => NextResponse.json({}, { status: ok ? 200 : 503 });
        function fail(message: string, status: number) { return Response.json({ message }, { status }); }
        export const d = () => fail('no', 403);`,
    });
    const result = await run(dir);
    expect(row(result.output, 'error-response')).toEqual([0, 4, 0]);
    for (const status of [401, 403, 404, 503]) expect(result.output).toContain(`answers ${status} by itself`);
  });
});

describe('exceptions', () => {
  const source = { 'src/a.ts': 'process.env.CUSTOM_LOG_LEVEL;', 'src/b.ts': 'process.env.CUSTOM_LOG_LEVEL;' };

  it('excepts by file, by rule and by rule with its name', async () => {
    for (const entry of [{ rule: 'env-read' }, { rule: 'env-read:CUSTOM_LOG_LEVEL' }]) {
      const result = await run(service({ ...source, 'af-verify.json': exceptions({ ...entry, ...approved }) }));
      expect(result.ok).toBe(true);
      expect(row(result.output, 'env-read')).toEqual([0, 0, 2]);
    }
    const byFile = await run(service({ ...source, 'af-verify.json': exceptions({ file: './src/a.ts', ...approved }) }));
    expect(row(byFile.output, 'env-read')).toEqual([0, 1, 1]);
    expect(byFile.output).toContain('excepted env-read src/a.ts:1');
  });

  it('needs a reason, approvedBy, a known rule and a use', async () => {
    const cases: Array<[object, string]> = [
      [{ rule: 'env-read', approvedBy: 'x' }, 'requires a non-empty reason'],
      [{ rule: 'env-read', reason: 'x' }, 'requires approvedBy'],
      [approved, 'needs a file or a rule'],
      [{ rule: 'env', ...approved }, 'unknown contract rule'],
      [{ file: 'src/gone.ts', ...approved }, 'unused contract.exceptions entry for "src/gone.ts"'],
      [{ rule: 'error-response', ...approved }, 'unused contract.exceptions entry'],
    ];
    for (const [entry, message] of cases) {
      const result = await run(service({ 'af-verify.json': exceptions(entry) }));
      expect(result.ok).toBe(false);
      expect(result.output).toContain(message);
    }
  });

  it('does not judge an exception for a probe that did not run', async () => {
    const result = await run(service({ 'af-verify.json': exceptions({ rule: 'http-addresses:audit', ...approved }) }));
    expect(result.ok).toBe(true);
  });

  it('fails with a clear message without core', async () => {
    const dir = service();
    rmSync(join(dir, 'node_modules'), { recursive: true });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('@agent-fabric/core');
  });
});

interface Faults {
  sessionStatus?: number;
  unauthorized?: string;
  noAudit?: boolean;
  /** `GET /api/audit` has no handler. */
  auditWithoutGet?: boolean;
  unknown?: () => Response;
  wrongMethod?: () => Response;
  badBody?: () => Response;
  errorForm?: 'message' | 'contract';
  tool?: Partial<McpToolDefinition>;
  /** Complete tool list; replaces the default `xyz_echo` tool. */
  tools?: McpToolDefinition[];
}

const TOKEN = 'token-for-tests';
const SESSION = 'xyz_session=signed-in';

const fail = (status: number, error: string): Response => Response.json({ error, message: error }, { status });

/** A service that answers as `httpContract` describes, unless a fault says otherwise. */
function fakeService(faults: Faults = {}): { handle: (request: Request) => Promise<Response>; seen: string[] } {
  const seen: string[] = [];
  const mcp = createMcpHandler({
    name: 'af-xyz',
    version: '1.0.0',
    errorForm: faults.errorForm ?? 'contract',
    authenticate: async (request) =>
      request.headers.get('authorization') === `Bearer ${TOKEN}` ? { subject: 'u', scopes: [], authMethod: 'api_key' } : null,
    tools: faults.tools ?? [{
      name: 'xyz_echo',
      description: 'Returns the message.',
      inputSchema: z.object({ message: z.string() }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      handler: (args) => args,
      ...faults.tool,
    } as McpToolDefinition],
  });

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const session = request.headers.get('cookie') === SESSION;
    seen.push(`${request.method} ${url.pathname}${session ? ' session' : ''}`);
    const found = Object.entries(httpContract).find(([, route]) =>
      new RegExp(`^${route.path.replace('{id}', '[^/]+')}$`).test(url.pathname) &&
      (route.path.includes('{id}') || route.path === url.pathname));
    // The literal path wins over `{id}`.
    const literal = Object.entries(httpContract).find(([, route]) => route.path === url.pathname);
    const [name, route] = literal ?? found ?? [];
    if (!name || !route || (faults.noAudit && name === 'audit')) return faults.unknown?.() ?? fail(404, 'not_found');
    const method = route.methods[request.method];
    if (!method) return faults.wrongMethod?.() ?? new Response(null, { status: 405 });
    if (name === 'mcp') {
      if (faults.badBody && (await request.clone().text()).startsWith('{"af-verify"')) return faults.badBody();
      return mcp(request);
    }
    if (faults.auditWithoutGet && name === 'audit') return fail(405, 'method_not_allowed');
    if (method.right !== 'public' && !session) return fail(401, faults.unauthorized ?? 'unauthorized');

    const body = method.right === 'public' && name !== 'login' ? '' : await request.text();
    if (body.length > 1024 * 1024) return fail(413, 'payload_too_large');
    if (name === 'login') return faults.badBody?.() ?? fail(400, 'invalid_request');
    if (request.method !== 'GET' && name !== 'logout' && name !== 'oidcLogout') {
      return /\{id\}/.test(route.path) ? fail(404, 'not_found') : (faults.badBody?.() ?? fail(400, 'validation_error'));
    }
    if (name === 'logout') return new Response(null, { status: 204 });
    if (name === 'session') {
      return Response.json({ authenticated: session, user: null }, { status: faults.sessionStatus ?? 200 });
    }
    if (name === 'authCapabilities') return Response.json({ local: true, oidc: false, bootstrap: false });
    if (name === 'openapi') return Response.json({ openapi: '3.1.0', info: { version: '1.0.0' }, paths: {} });
    const answer = Object.fromEntries(method.fields.map((field) => [field, field === 'service' ? 'af-xyz' : null]));
    return Response.json(answer);
  };
  return { handle, seen };
}

async function listen(handle: (request: Request) => Promise<Response>): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', async () => {
      const response = await handle(new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      }));
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function probe(faults: Faults = {}, files: Record<string, string> = {}) {
  const fake = fakeService(faults);
  const dir = service({ 'cookies.txt': SESSION, ...files });
  const result = await run(dir, {
    baseUrl: await listen(fake.handle),
    cookieFile: join(dir, 'cookies.txt'),
    mcpToken: TOKEN,
  });
  return { result, seen: fake.seen };
}

describe('OpenAPI list contract', () => {
  async function checkList(properties: object, query: string[], complete = false, referenced = false) {
    const fake = fakeService();
    const schema = { type: 'object', properties: { items: { type: 'array', items: { type: 'object' } }, ...properties } };
    const spec = {
      openapi: '3.1.0', info: { version: '1.0.0' },
      components: { schemas: { List: schema }, parameters: { Limit: { in: 'query', name: 'limit', schema: { type: 'integer' } } } },
      paths: { '/api/jobs': {
        parameters: query.filter((name) => name === 'limit').map(() => ({ $ref: '#/components/parameters/Limit' })),
        get: {
          ...(complete ? { 'x-complete-list': true } : {}),
          parameters: query.filter((name) => name !== 'limit').map((name) => ({ in: 'query', name, schema: { type: 'string' } })),
          responses: { '200': { description: 'Jobs', content: { 'application/json': { schema: referenced ? { $ref: '#/components/schemas/List' } : schema } } } },
        },
      } },
    };
    return run(service(), { baseUrl: await listen(async (request) =>
      request.method === 'GET' && new URL(request.url).pathname === '/api/openapi.json' ? Response.json(spec) : fake.handle(request)) });
  }

  it.each(['next', 'next_cursor', 'hasMore'])('finds legacy answer field %s', async (field) => {
    const result = await checkList({ nextCursor: { type: 'string' }, [field]: {} }, ['limit', 'cursor']);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('FAIL lists');
    expect(result.output).toContain(field);
  });

  it.each(['offset', 'page'])('finds legacy query %s', async (name) => {
    const result = await checkList({ nextCursor: {} }, ['limit', 'cursor', name]);
    expect(result.output).toContain(`FAIL lists`);
    expect(result.output).toContain(name);
  });

  it.each(['nextCursor', 'limit', 'cursor'])('finds missing %s', async (name) => {
    const result = await checkList(name === 'nextCursor' ? {} : { nextCursor: {} }, ['limit', 'cursor'].filter((value) => value !== name));
    expect(result.output).toContain('FAIL lists');
    expect(result.output).toContain(name);
  });

  it('keeps cursor lists, including local schema and parameter references', async () => {
    const result = await checkList({ nextCursor: {} }, ['limit', 'cursor'], false, true);
    expect(result.ok).toBe(true);
    expect(row(result.output, 'lists')).toEqual([1, 0, 0]);
  });

  it.each(['search', 'query', 'searchQuery', 'search_query', 'text'])('finds the search word named %s', async (name) => {
    const result = await checkList({ nextCursor: {} }, ['limit', 'cursor', name]);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('FAIL lists GET /api/jobs');
    expect(result.output).toContain(`query ${name} is not allowed: the search word is q`);
  });

  it('finds another name for the search word in an always-complete list', async () => {
    const result = await checkList({}, ['search'], true);
    expect(result.output).toContain('query search is not allowed: the search word is q');
  });

  it('keeps a list that searches with q', async () => {
    const result = await checkList({ nextCursor: {} }, ['limit', 'cursor', 'q']);
    expect(result.ok).toBe(true);
    expect(row(result.output, 'lists')).toEqual([1, 0, 0]);
  });

  it('keeps another parameter of these names beside q', async () => {
    const result = await checkList({ nextCursor: {} }, ['limit', 'cursor', 'q', 'text']);
    expect(row(result.output, 'lists')).toEqual([1, 0, 0]);
  });

  it('keeps the OpenAPI document of the template', async () => {
    // A computed path keeps the template's sources out of this package's typecheck.
    const route = fileURLToPath(new URL('../../../template/src/app/api/openapi.json/route.ts', import.meta.url));
    const { GET } = (await import(route)) as { GET(): Response };
    const spec: unknown = await GET().json();
    const fake = fakeService();
    const result = await run(service(), { baseUrl: await listen(async (request) =>
      request.method === 'GET' && new URL(request.url).pathname === '/api/openapi.json' ? Response.json(spec) : fake.handle(request)) });
    const [kept, broken] = row(result.output, 'lists');
    expect(kept).toBeGreaterThan(0);
    expect(broken).toBe(0);
  });

  it('keeps explicitly complete lists', async () => {
    const result = await checkList({}, [], true);
    expect(result.ok).toBe(true);
    expect(row(result.output, 'lists')).toEqual([1, 0, 0]);
  });

  it('does not claim to check lists without a running service', async () => {
    const result = await run(service());
    expect(row(result.output, 'lists')).toEqual([null, null, null]);
  });
});

const PROBE_RULES = ['http-addresses', 'http-unknown-address', 'http-wrong-method', 'http-bad-body', 'mcp-tools', 'mcp-refusal'];

describe('probes of a running service', () => {
  it('keeps a service that answers as described', async () => {
    const { result, seen } = await probe();
    expect(result.output).not.toContain('FAIL');
    expect(result.ok).toBe(true);
    for (const rule of PROBE_RULES) {
      const [kept, broken] = row(result.output, rule);
      expect(kept, rule).toBeGreaterThan(0);
      expect(broken, rule).toBe(0);
    }
    // Nobody is signed out and nothing is deleted or changed by a signed-in request.
    expect(seen).not.toContain('POST /api/auth/logout session');
    expect(seen.filter((line) => /^(DELETE|PATCH) .* session$/.test(line) && !line.includes('af-verify-no-such-id'))).toEqual([]);
  });

  it('finds wrong answers of an address, with and without a session', async () => {
    const session = await probe({ sessionStatus: 401 });
    expect(session.result.output).toContain('GET /api/auth/session: answered 401');
    const code = await probe({ unauthorized: 'authentication_required' });
    expect(code.result.output).toContain('GET /api/audit without a session: answered 401 with the code "authentication_required", expected unauthorized');
    const missing = await probe({ noAudit: true });
    expect(missing.result.output).toContain('GET /api/audit with a session: answered 404 not_found');
  });

  it('does not take 405 for a method the address must have', async () => {
    const { result } = await probe({ auditWithoutGet: true });
    expect(result.output).toContain('GET /api/audit with a session: answered 405 method_not_allowed');
  });

  it('reads the session from a curl cookie jar and sends it to its host only', async () => {
    const [name, value] = SESSION.split('=');
    const jar = (domain: string): string =>
      `# Netscape HTTP Cookie File\n#HttpOnly_${domain}\tFALSE\t/\tFALSE\t0\t${name}\t${value}\n`;
    const dir = service({ 'own.txt': jar('127.0.0.1'), 'other.txt': jar('other.example.test') });
    const baseUrl = await listen(fakeService().handle);
    expect((await run(dir, { baseUrl, cookieFile: join(dir, 'own.txt') })).ok).toBe(true);
    const other = await run(dir, { baseUrl, cookieFile: join(dir, 'other.txt') });
    expect(other.output).toContain('the cookie file holds no cookie for this host');
  });

  it('excepts one address and no other', async () => {
    const { result } = await probe({ noAudit: true }, {
      'af-verify.json': exceptions({ rule: 'http-addresses:audit', ...approved }, { rule: 'http-wrong-method:audit', ...approved }),
    });
    expect(result.output).not.toContain('FAIL');
    expect(row(result.output, 'http-addresses')[2]).toBe(2);
  });

  it('finds an HTML answer for an unknown address and a wrong method', async () => {
    const { result } = await probe({
      unknown: () => new Response('<html></html>', { status: 404 }),
      wrongMethod: () => fail(404, 'not_found'),
    });
    expect(result.output).toContain('GET /api/af-verify-no-such-address: answered 404 without { error: <code> }');
    expect(result.output).toContain('PUT /api/health: answered 404 not_found, expected 405');
    expect(row(result.output, 'http-unknown-address')[1]).toBe(2);
  });

  it('finds bad bodies that are not refused', async () => {
    const { result } = await probe({ badBody: () => fail(500, 'internal_error') });
    expect(result.output).toContain('POST /api/auth/login with a malformed body: answered 500 internal_error, expected 400');
    expect(result.output).toContain('POST /api/mcp with a malformed body');
  });

  it('finds tools and refusals that break the MCP contract', async () => {
    const { result } = await probe({ errorForm: 'message', tool: { annotations: { readOnlyHint: true, destructiveHint: false } } });
    expect(result.output).toContain('xyz_echo: annotations: set idempotentHint');
    expect(result.output).toContain("the refusal is not { error, message }");
    expect(row(result.output, 'mcp-tools')).toEqual([0, 1, 0]);
    expect(row(result.output, 'mcp-refusal')).toEqual([0, 1, 0]);
  });

  it('says what it did not check without a cookie file and a token', async () => {
    const result = await run(service(), { baseUrl: await listen(fakeService().handle) });
    expect(result.ok).toBe(true);
    expect(result.output).toContain('not checked: the addresses with a session');
    expect(result.output).toContain('AF_VERIFY_MCP_TOKEN');
    expect(row(result.output, 'mcp-tools')).toEqual([null, null, null]);
  });

  it('reports a service that does not answer', async () => {
    const result = await run(service(), { baseUrl: 'http://127.0.0.1:1' });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('GET /api/health: no answer');
  });
});

describe('federated MCP tools', () => {
  const ownTool: McpToolDefinition = {
    name: 'xyz_echo',
    description: 'Returns the message.',
    inputSchema: z.object({ message: z.string() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    handler: (args) => args,
  } as McpToolDefinition;
  // Both would fail lintTools, and the first is read-only and listed first.
  const relayed = (calls: string[] = []): McpToolDefinition[] => [
    {
      name: 'wiki_get_page',
      description: '',
      inputSchema: z.object({ slug: z.string() }).strict(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      handler: (args) => (calls.push('wiki_get_page'), args),
    } as McpToolDefinition,
    {
      name: 'msgs_send',
      description: '',
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      handler: (args) => args,
    } as McpToolDefinition,
  ];
  const federatedConfig = (federatedTools: unknown): string => JSON.stringify({ contract: { federatedTools } });
  const prefixes = [
    { prefix: 'wiki_', reason: 'relays the wiki service tools' },
    { prefix: 'msgs_', reason: 'relays the msgs service tools' },
  ];

  it('skips listed prefixes, counts them as not checked and probes refusal on an own tool', async () => {
    const { result } = await probe(
      { tools: [...relayed(), ownTool] },
      { 'af-verify.json': federatedConfig(prefixes) },
    );
    expect(result.output, result.output).not.toContain('FAIL');
    expect(result.ok).toBe(true);
    expect(row(result.output, 'mcp-tools')).toEqual([1, 0, 0]);
    expect(row(result.output, 'mcp-refusal')).toEqual([1, 0, 0]);
    expect(result.output).toContain('not checked: 2 federated MCP tool(s) not linted: wiki_get_page, msgs_send');

    // The refusal probe names the own tool, even though a federated read-only tool is listed first.
    const dir = service();
    const outcome = await contractProbes(await loadCoreContract(dir), {
      baseUrl: await listen(fakeService({ tools: [...relayed(), ownTool] }).handle),
      mcpToken: TOKEN,
      federatedTools: prefixes,
    });
    expect(outcome.items.find((item) => item.rule === 'mcp-refusal')).toMatchObject({ subject: 'xyz_echo' });
    expect(outcome.items.find((item) => item.rule === 'mcp-refusal')?.message).toBeUndefined();
    expect(outcome.items.filter((item) => item.rule === 'mcp-tools').map((item) => item.subject)).toEqual(['xyz_echo']);
  });

  it('still fails a misnamed tool that is not federated', async () => {
    const misnamed: McpToolDefinition = {
      name: 'wrong_echo',
      description: 'Returns the message.',
      inputSchema: z.object({ message: z.string() }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      handler: (args) => args,
    } as McpToolDefinition;
    const { result } = await probe(
      { tools: [...relayed(), ownTool, misnamed] },
      { 'af-verify.json': federatedConfig(prefixes) },
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain('FAIL mcp-tools wrong_echo: wrong_echo: name: name it "xyz_<object or verb>"');
    expect(result.output).not.toContain('FAIL mcp-tools wiki_get_page');
    expect(result.output).not.toContain('FAIL mcp-tools msgs_send');
    expect(row(result.output, 'mcp-tools')).toEqual([1, 1, 0]);
    expect(result.output).toContain('not checked: 2 federated MCP tool(s) not linted');
  });

  it('does not use a federated read-only tool for the refusal probe', async () => {
    const ownNotReadOnly: McpToolDefinition = {
      ...ownTool,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    } as McpToolDefinition;
    const { result } = await probe(
      { tools: [...relayed(), ownNotReadOnly] },
      { 'af-verify.json': federatedConfig(prefixes) },
    );
    expect(result.output, result.output).not.toContain('FAIL');
    expect(result.ok).toBe(true);
    expect(result.output).toContain('no own tool is marked read-only');
    expect(row(result.output, 'mcp-refusal')).toEqual([null, null, null]);
  });

  it('needs a prefix, a reason, and refuses the own prefix or a malformed prefix', async () => {
    const cases: Array<[unknown, string]> = [
      [{ contract: { federatedTools: { prefix: 'wiki_', reason: 'x' } } }, 'contract.federatedTools must be a list'],
      [federatedConfig([{ prefix: 'wiki_' }]), 'requires a non-empty reason'],
      [federatedConfig([{ reason: 'relays wiki' }]), 'requires a non-empty prefix'],
      [federatedConfig([{ prefix: 'xyz_', reason: 'own tools' }]), 'is the service\'s own prefix'],
      [federatedConfig([{ prefix: 'wiki', reason: 'relays wiki' }]), 'must be a lower-case tool prefix ending in "_"'],
    ];
    for (const [config, message] of cases) {
      const { result } = await probe({ tools: [ownTool] }, { 'af-verify.json': typeof config === 'string' ? config : JSON.stringify(config) });
      expect(result.ok).toBe(false);
      expect(result.output).toContain(message);
    }
  });
});

describe('command line', () => {
  async function capture(argv: string[]) {
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => (out.push(String(chunk)), true)) as typeof process.stdout.write;
    try {
      return { code: await main(argv), stdout: out.join('') };
    } finally {
      process.stdout.write = write;
    }
  }

  it('reads the new options', () => {
    const { options, errors } = parseArgs(['--strict-contract', '--report', '--report-compare', 'a.txt', 'b.txt,c.txt']);
    expect(errors).toEqual([]);
    expect(options).toMatchObject({ strictContract: true, report: true, reportCompare: ['a.txt', 'b.txt', 'c.txt'] });
    expect(parseArgs(['--report-compare']).errors).toEqual(['--report-compare requires a value']);
    expect(parseArgs(['.']).options.strictContract).toBe(true);
  });

  it('runs the contract check by default unless skipped', async () => {
    const dir = service({ 'src/a.ts': 'process.env.CUSTOM_LOG_LEVEL;' });
    expect((await capture(['--only', 'scrub', '--strict-contract', dir])).stdout).not.toContain('contract');
    expect((await capture(['--skip', 'tool-prefix,contract,ui,repo', dir])).stdout).not.toContain('contract (');
    const strict = await capture(['--skip', 'scrub,tool-prefix,ui,repo', dir]);
    expect(strict.code).toBe(1);
    expect(strict.stdout).toContain('FAIL env-read src/a.ts:1');
  });

  it('prints the table and compares saved outputs of several services', async () => {
    const files: string[] = [];
    for (const [name, source] of [['af-one', 'process.env.CUSTOM_LOG_LEVEL;'], ['af-two', 'process.env.PUBLIC_URL;']] as const) {
      const dir = service({ 'package.json': JSON.stringify({ name }), 'src/a.ts': source });
      const { stdout } = await capture(['--report', '--skip', 'scrub,tool-prefix', dir]);
      expect(stdout).toContain(`contract report: ${name}`);
      writeFileSync(join(dir, 'report.txt'), stdout);
      files.push(join(dir, 'report.txt'));
    }
    const compared = await capture(['--report-compare', ...files]);
    expect(compared.code).toBe(0);
    expect(compared.stdout).toContain('| rule | af-one | af-two |');
    expect(compared.stdout).toContain('| env-read | 0/1/0 | 1/0/0 |');
    expect(compared.stdout).toContain('| mcp-tools | - | - |');
  });

  it('shows a rule only one report has', () => {
    const table = formatContractComparison([
      { service: 'a', rows: [{ rule: 'env-read', kept: 1, broken: 0, excepted: 0 }] },
      { service: 'b', rows: [] },
    ]);
    expect(table).toContain('| env-read | 1/0/0 | - |');
  });
});

describe('rule compose-secrets', () => {
  it('keeps af_<service>_<setting>_v<n> for known contract settings and ignores third-party secrets', async () => {
    const dir = service({
      'src/env.ts': `
        import { defineServiceEnv } from '@agent-fabric/core/contract';
        defineServiceEnv('af-xyz', { XYZ_API_TOKEN: { type: 'string' } });
      `,
      'compose.yaml': [
        'services:',
        '  app:',
        '    image: node:22',
        '    secrets:',
        '      - af_xyz_auth_session_secret_v1',
        '      - source: af_xyz_xyz_api_token_v2',
        '        target: xyz_api_token',
        '  db:',
        '    image: postgres:16',
        '    secrets:',
        '      - pg_password',
        'secrets:',
        '  af_xyz_auth_session_secret_v1:',
        '    external: true',
        '  af_xyz_xyz_api_token_v2:',
        '    external: true',
        '  pg_password:',
        '    external: true',
      ].join('\n'),
    });
    const result = await run(dir);
    expect(result.ok, result.output).toBe(true);
    expect(row(result.output, 'compose-secrets')).toEqual([2, 0, 0]);
  });

  it('finds wrong secret names, old settings, and unknown settings', async () => {
    const dir = service({
      'compose.yaml': [
        'secrets:',
        '  bad_secret:',
        '    external: true',
        '  af_xyz_database_password_v1:',
        '    external: true',
        '  af_xyz_not_in_contract_v1:',
        '    external: true',
      ].join('\n'),
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(row(result.output, 'compose-secrets')).toEqual([0, 3, 0]);
    expect(result.output).toContain('FAIL compose-secrets compose.yaml:2');
    expect(result.output).toContain('DB_PASSWORD');
  });
});

describe('rule rights', () => {
  it('reads both name and id in scope entries and rejects role-like verbs', async () => {
    const result = await run(service({
      'src/capabilities.ts': `buildCapabilitiesPayload({ scopes: [
        { id: 'xyz:role:viewer' }, { id: 'xyz:driver' },
        { name: 'xyz:jobs:read', id: 'xyz:role:driver' },
        { id: 'xyz:jobs:admin' }, { id: 'xyz:admin' }
      ] });`,
    }));
    expect(row(result.output, 'rights')).toEqual([3, 3, 0]);
    for (const right of ['xyz:role:viewer', 'xyz:driver', 'xyz:role:driver']) {
      expect(result.output).toContain(`FAIL rights src/capabilities.ts:`);
      expect(result.output).toContain(right);
    }
  });
  it('keeps <service>:admin and <service>:<thing>:<verb> with allowed verbs', async () => {
    const dir = service({
      'src/caps.ts': `
        import { createCapabilitiesHandler, defineMcpEvent } from '@agent-fabric/core';
        const SCOPES = [
          { name: 'xyz:admin', description: 'admin' },
          { name: 'xyz:items:read', description: 'read' },
          { name: 'xyz:items:write', description: 'write' },
          { name: 'xyz:items:delete', description: 'delete' },
          { name: 'xyz:jobs:run', description: 'run' },
          { name: 'xyz:plans:approve', description: 'approve' },
        ];
        export const ev = defineMcpEvent({ name: 'item.created', description: 'd', scopes: ['xyz:items:read'] });
        export const handler = createCapabilitiesHandler({ service: 'af-xyz', version: '1.0.0', scopes: SCOPES });
      `,
    });
    const result = await run(dir);
    expect(result.ok, result.output).toBe(true);
    expect(row(result.output, 'rights')).toEqual([7, 0, 0]);
  });

  it('finds invalid right shapes and verbs, and hints on runtime names', async () => {
    const dir = service({
      'src/caps.ts': `
        import { createCapabilitiesHandler } from '@agent-fabric/core';
        const dyn = 'xyz:' + 'items:read';
        const SCOPES = [
          { name: 'xyz:read', description: 'two parts not admin' },
          { name: 'xyz:mcp:invoke', description: 'bad verb' },
          { name: 'other:items:read', description: 'wrong service' },
          { name: dyn, description: 'runtime' },
        ];
        export const handler = createCapabilitiesHandler({ service: 'af-xyz', version: '1.0.0', scopes: SCOPES });
      `,
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(row(result.output, 'rights')).toEqual([0, 3, 0]);
    expect(result.output).toContain('not checked:');
  });
  it('names a service that uses the default scope matcher without its service name', async () => {
    const dir = service({
      'src/route.ts': `
        import { createMcpHandler, createLazyMcpGatewayHandler, createScopeMatcher, defaultScopeMatcher } from '@agent-fabric/core/mcp';
        export const a = createScopeMatcher();
        export const b = createScopeMatcher({ aliases: {} });
        export const c = createMcpHandler({ name: 'x', tools: [] });
        export const d = createLazyMcpGatewayHandler({ name: 'x', scopeMatcher: { aliases: {} } });
      `,
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(row(result.output, 'rights')).toEqual([0, 5, 0]);
    expect(result.output).toContain("createScopeMatcher({ service: 'xyz' })");
  });

  it('keeps matchers that name the service, custom matchers and other libraries', async () => {
    const dir = service({
      'src/route.ts': `
        import { createMcpHandler, createScopeMatcher } from '@agent-fabric/core/mcp';
        import { createMcpHandler as sdk } from '@modelcontextprotocol/server';
        const matcher = createScopeMatcher({ service: 'xyz' });
        export const a = createMcpHandler({ name: 'x', scopeMatcher: matcher, tools: [] });
        export const b = createMcpHandler({ name: 'x', scopeMatcher: { service: 'xyz' }, tools: [] });
        export const c = createMcpHandler({ name: 'x', scopeMatcher: (held, asked) => held.includes(asked), tools: [] });
        export const d = sdk({ name: 'x' });
      `,
    });
    const result = await run(dir);
    expect(result.ok, result.output).toBe(true);
    expect(row(result.output, 'rights')).toEqual([2, 0, 0]);
  });

  it('accepts an approved exception for the scope matcher', async () => {
    const dir = service({
      'src/route.ts': `import { defaultScopeMatcher } from '@agent-fabric/core/mcp';`,
      'af-verify.json': exceptions({ rule: 'rights:scope-matcher', ...approved }),
    });
    const result = await run(dir);
    expect(result.ok, result.output).toBe(true);
    expect(row(result.output, 'rights')).toEqual([0, 0, 1]);
  });
});

describe('rule audit-actions', () => {
  it('keeps lower-case <thing>.<verb> and mcp.tool.call', async () => {
    const dir = service({
      'src/audit.ts': `
        import { writeAuditLog, createMutationAuditor, writeAudit } from '@agent-fabric/core';
        export async function record(db: any, store: any) {
          await writeAuditLog({ action: 'item.create' }, { store });
          await writeAudit(db, { action: 'mcp.tool.call', resourceType: 'mcp_tool', resourceId: 'xyz_echo' });
          const audit = createMutationAuditor(db);
          await audit({ action: 'item.delete' });
        }
      `,
    });
    const result = await run(dir);
    expect(result.ok, result.output).toBe(true);
    expect(row(result.output, 'audit-actions')).toEqual([3, 0, 0]);
  });

  it('finds bad formats, excluded actions, and hints on runtime names', async () => {
    const dir = service({
      'src/audit.ts': `
        import { writeAuditLog, writeMutationAudit } from '@agent-fabric/core';
        export async function record(db: any, store: any, kind: string) {
          await writeAuditLog({ action: 'Item.Create' }, { store });
          await writeMutationAudit(db, { action: 'mcp.tool.echo' });
          await writeMutationAudit(db, { action: 'health.read' });
          await writeMutationAudit(db, { action: 'worker.heartbeat' });
          await writeMutationAudit(db, { action: \`item.\${kind}\` });
        }
      `,
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(row(result.output, 'audit-actions')).toEqual([0, 4, 0]);
    expect(result.output).toContain('not checked:');
  });
});

describe('rule redis-names', () => {
  it('keeps af:<service>:<purpose>:... in cache, lock and limiter calls', async () => {
    const dir = service({
      'src/redis.ts': `
        import { createCache, createLock, createRateLimiter } from '@agent-fabric/core/cache';
        export function init(client: any) {
          createCache({ client, keyPrefix: 'af:xyz:cache:' });
          createLock({ client, keyPrefix: 'af:xyz:lock:' });
          createRateLimiter({ client, keyPrefix: 'af:xyz:rl:' });
        }
      `,
    });
    const result = await run(dir);
    expect(result.ok, result.output).toBe(true);
    expect(row(result.output, 'redis-names')).toEqual([3, 0, 0]);
  });

  it('finds missing or malformed keyPrefix and hints on runtime names', async () => {
    const dir = service({
      'src/redis.ts': `
        import { createCache, createLock, createRateLimiter } from '@agent-fabric/core/cache';
        export function init(client: any, ns: string) {
          createCache({ client });
          createLock({ client, keyPrefix: 'af:lock:' });
          createRateLimiter({ client, keyPrefix: \`af:xyz:\${ns}:\` });
        }
      `,
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(row(result.output, 'redis-names')).toEqual([0, 2, 0]);
    expect(result.output).toContain('not checked:');
  });
});

describe('rule logging', () => {
  it('keeps createLogger with version and allows console in client files', async () => {
    const dir = service({
      'src/server.ts': `
        import { createLogger } from '@agent-fabric/core/ops';
        export const log = createLogger('af-xyz', { fields: { version: '1.0.0' } });
      `,
      'src/client.tsx': `'use client';\nconsole.log('browser debug');\n`,
    });
    const result = await run(dir);
    expect(result.ok, result.output).toBe(true);
    expect(row(result.output, 'logging')).toEqual([1, 0, 0]);
  });

  it('finds console in server code and createLogger without version', async () => {
    const dir = service({
      'src/server.ts': `
        import { createLogger } from '@agent-fabric/core/ops';
        export const log = createLogger('af-xyz');
        console.error('boom');
      `,
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(row(result.output, 'logging')).toEqual([0, 2, 0]);
  });

  it('does not scan Python virtualenvs and caches', async () => {
    const call = `console.log('third party');\n`;
    const dir = service({
      'worker/.venv/lib/python3.13/site-packages/pkg/static/app.js': call,
      'worker/venv/lib/python3.13/site-packages/pkg/static/app.js': call,
      'worker/__pycache__/app.js': call,
    });
    const result = await run(dir);
    expect(result.output).not.toContain('console.log in server code');
    expect(result.ok, result.output).toBe(true);
  });

  it('allows console in client-only helpers without use client, while flagging shared helpers', async () => {
    const dir = service({
      'src/client.tsx': `'use client';\nimport { logClient } from './client-helper';\nimport { logShared } from './shared-helper';\nexport function C() { logClient(); logShared(); return null; }\n`,
      'src/client-helper.ts': `export function logClient() { console.log('client only'); }\n`,
      'src/shared-helper.ts': `export function logShared() { console.warn('shared'); }\n`,
      'src/server.ts': `import { logShared } from './shared-helper';\nexport function S() { logShared(); }\n`,
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(row(result.output, 'logging')).toEqual([0, 1, 0]);
    expect(result.output).not.toContain('src/client-helper.ts');
    expect(result.output).toContain('FAIL logging src/shared-helper.ts:1: console.warn');
  });
});

describe('rule server-actions', () => {
  it('keeps services without "use server" directives and ignores tests', async () => {
    const dir = service({
      'src/app/api/items/route.ts': 'export async function GET() { return Response.json({ items: [] }); }\n',
      'test/actions.test.ts': `'use server';\nexport async function fakeAction() {}\n`,
    });
    const result = await run(dir);
    expect(result.ok, result.output).toBe(true);
    expect(row(result.output, 'server-actions')).toEqual([1, 0, 0]);
  });

  it('finds top-level and function-level "use server" directives', async () => {
    const dir = service({
      'src/actions.ts': `'use server';\nexport async function saveItem() {}\n`,
      'src/page.tsx': `export default function Page() { async function submit() { 'use server'; } return submit.name; }\n`,
    });
    const result = await run(dir);
    expect(result.ok).toBe(false);
    expect(row(result.output, 'server-actions')).toEqual([0, 2, 0]);
    expect(result.output).toContain('FAIL server-actions src/actions.ts:1');
    expect(result.output).toContain('FAIL server-actions src/page.tsx:1');
  });
});

describe('rule api-coverage', () => {
  it('passes when observed /api/ requests are in openapi.json and accept an API key', async () => {
    const { checkApiRequestsCoverage } = await import('../src/http.js');
    const baseUrl = await listen(async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/api/openapi.json') {
        return Response.json({
          openapi: '3.1.0',
          paths: {
            '/api/auth/login': { post: {} },
            '/api/auth/logout': { post: {} },
            '/api/auth/local-users/password': { patch: {} },
            '/api/items': { get: {}, post: {} },
            '/api/items/{id}': { delete: {} },
          },
        });
      }
      if (pathname.startsWith('/api/items')) {
        if (request.headers.get('authorization') === 'Bearer test-key') {
          return Response.json({ ok: true });
        }
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    });
    const items = await checkApiRequestsCoverage({
      baseUrl,
      apiKey: 'test-key',
      requests: [
        { method: 'POST', path: '/api/auth/login' },
        { method: 'POST', path: '/api/auth/logout' },
        { method: 'PATCH', path: '/api/auth/local-users/password' },
        { method: 'GET', path: '/api/items?limit=10' },
        { method: 'POST', path: '/api/items' },
        { method: 'DELETE', path: '/api/items/item-123' },
      ],
    });
    expect(items.filter((item) => item.message)).toEqual([]);
    expect(items.length).toBeGreaterThan(0);
  });

  it('finds a route missing in openapi.json and a route that only accepts a session', async () => {
    const { checkApiRequestsCoverage } = await import('../src/http.js');
    const baseUrl = await listen(async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/api/openapi.json') {
        return Response.json({
          openapi: '3.1.0',
          paths: {
            '/api/session-only': { get: {} },
          },
        });
      }
      if (pathname === '/api/session-only') {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      if (pathname === '/api/undocumented') {
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    });
    const items = await checkApiRequestsCoverage({
      baseUrl,
      apiKey: 'test-key',
      requests: [
        { method: 'GET', path: '/api/session-only' },
        { method: 'POST', path: '/api/undocumented' },
      ],
    });
    const broken = items.filter((item) => item.message);
    expect(broken).toHaveLength(2);
    expect(broken.some((item) => item.message!.includes('GET /api/session-only') && item.message!.includes('API key'))).toBe(true);
    expect(broken.some((item) => item.message!.includes('POST /api/undocumented') && item.message!.includes('openapi.json'))).toBe(true);
  });
});

/** A second process whose image holds no node_modules, in the shape of af-agnt's socket proxy. */
const proxyFiles: Record<string, string> = {
  'af-verify.json': JSON.stringify({ processes: [{ entry: 'src/proxy/server.ts', env: 'src/proxy/env.ts' }] }),
  'src/proxy/env.ts': `
    export const envContract = {
      DOCKER_ENGINE_URL: 'Docker engine address',
      PROXY_HOST: 'listen address',
      PROXY_PORT: 'listen port',
    } as const;
    export function readProxyEnv(env: NodeJS.ProcessEnv = process.env) {
      return { engineUrl: env.DOCKER_ENGINE_URL, host: env.PROXY_HOST ?? '0.0.0.0', port: Number(process.env.PROXY_PORT ?? 2375) };
    }`,
  'src/proxy/server.ts': `
    import { createServer } from 'node:http';
    import type { Options } from 'some-types';
    import { allow } from '../lib/policy.js';
    import { engine } from './engine.js';
    import { readProxyEnv } from './env.js';
    const { host, port } = readProxyEnv();
    createServer((req, res) => res.end(String(allow(engine, req.url)))).listen(port, host);`,
  'src/proxy/engine.ts': `import { request } from 'node:http';\nexport const engine = request;`,
  'src/lib/policy.ts': `import { timingSafeEqual } from 'node:crypto';\nexport const allow = (..._: unknown[]) => Boolean(timingSafeEqual);`,
  '.env.example': '# DOCKER_ENGINE_URL=unix:///var/run/docker.sock\n# PROXY_HOST=0.0.0.0\n# PROXY_PORT=2375\n',
};

describe('a package-free second process', () => {
  it('passes env-read and env-docs with its own env reader and contract', async () => {
    const result = await run(service(proxyFiles));
    expect(result.output).not.toContain('FAIL');
    expect(row(result.output, 'env-read')).toEqual([3, 0, 0]);
    expect(row(result.output, 'env-docs')).toEqual([3, 0, 0]);
  });

  it('keeps its names to its own env reader', async () => {
    const { output } = await run(service({
      ...proxyFiles,
      'src/app.ts': 'export const url = process.env.DOCKER_ENGINE_URL;',
      'src/proxy/engine.ts': `export const engine = process.env.PROXY_HOST;`,
      'src/proxy/env.ts': proxyFiles['src/proxy/env.ts']!.replace('env.DOCKER_ENGINE_URL', 'env.PROXY_TOKEN'),
    }));
    expect(output).toContain('FAIL env-read src/app.ts:1: DOCKER_ENGINE_URL is neither');
    expect(output).toContain('FAIL env-read src/proxy/engine.ts:1: PROXY_HOST is neither');
    expect(output).toContain('PROXY_TOKEN is neither in coreEnv nor in the envContract of the process');
  });

  it.each([
    ['imports a package', { 'src/lib/policy.ts': `import x from 'left-pad';\nexport const allow = x;` }, 'src/lib/policy.ts loads "left-pad"'],
    ['loads a package when running', { 'src/proxy/engine.ts': `export const engine = () => import('left-pad');` }, 'loads "left-pad"'],
    ['loads a name the source does not show', { 'src/proxy/engine.ts': 'export const engine = (name: string) => require(name);' }, 'a module the source does not name'],
    ['re-exports a package', { 'src/proxy/engine.ts': `export * from 'left-pad';` }, 'loads "left-pad"'],
    ['imports a file that is not there', { 'src/proxy/engine.ts': `export * from './gone.js';` }, 'loads "./gone.js"'],
    ['does not load its env reader', { 'src/proxy/server.ts': 'export const nothing = 1;' }, 'is not loaded by'],
    ['has no env contract', { 'src/proxy/env.ts': 'export const port = process.env.PROXY_PORT;' }, 'envContract'],
  ])('refuses a process that %s', async (_, files, message) => {
    const { ok, output } = await run(service({ ...proxyFiles, ...files }));
    expect(ok).toBe(false);
    expect(output).toContain('FAIL env-read af-verify.json:1: processes[0]');
    expect(output).toContain(message);
    expect(output).toContain('FAIL env-docs .env.example');
  });

  it.each([
    [{ processes: {} }, 'processes must be a list'],
    [{ processes: [{ env: 'src/proxy/env.ts' }] }, 'needs entry and env'],
    [{ processes: [{ entry: 'src/none.ts', env: 'src/proxy/env.ts' }] }, 'src/none.ts'],
  ])('refuses the declaration %j', async (declaration, message) => {
    const { output } = await run(service({ ...proxyFiles, 'af-verify.json': JSON.stringify(declaration) }));
    expect(output).toContain('FAIL env-read af-verify.json:1: processes');
    expect(output).toContain(message);
  });
});
