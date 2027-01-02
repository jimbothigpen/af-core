import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/args.js';
import { standaloneCheck } from '../src/standalone.js';

const run = { cwd: '.', timeoutMs: 20_000, verbose: false };
const made: string[] = [];
const grandchildren: number[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  for (const pid of grandchildren.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
});

/** Notes its settings in env.json; `/api/ready` answers `status` and `body`. */
const server = (status: string, body: string) => `
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
writeFileSync('env.json', JSON.stringify(process.env));
createServer((req, res) => {
  res.statusCode = req.url === '/api/ready' ? ${status} : 404;
  res.end(JSON.stringify(${body}));
}).listen(Number(process.env.PORT), process.env.HOSTNAME);
`;

/** Runs alone: ready with no database and no Redis. */
const ALONE = server('200', "{ status: 'ready' }");
/** Loads `.env` for names the check did not set, as Next does, then runs alone. */
const LOADS_DOTENV = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split(/\\r?\\n/)) {
    const match = /^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(.*)$/.exec(line);
    if (match && !Object.hasOwn(process.env, match[1])) process.env[match[1]] = match[2];
  }
}
writeFileSync('env.json', JSON.stringify(process.env));
createServer((req, res) => {
  res.statusCode = req.url === '/api/ready' ? 200 : 404;
  res.end(JSON.stringify({ status: 'ready' }));
}).listen(Number(process.env.PORT), process.env.HOSTNAME);
`;
/** Needs PostgreSQL: never ready without its address. */
const NEEDS_POSTGRES = server('process.env.DATABASE_URL ? 200 : 503', "{ status: 'not_ready' }");
const DEGRADED = server('200', "{ status: 'degraded' }");
const BROKEN = `console.error('REDIS_URL is required'); process.exitCode = 1;`;

/** Spawns a child that stays alive and does not forward signals, and records its pid. */
const SPAWNS_GRANDCHILD = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync('grandchild.pid', String(child.pid));
createServer((req, res) => {
  res.statusCode = req.url === '/api/ready' ? 200 : 404;
  res.end(JSON.stringify({ status: 'ready' }));
}).listen(Number(process.env.PORT), process.env.HOSTNAME);
`;

/** Spawns a child that ignores SIGTERM, so only the kill after the timeout ends it. */
const SPAWNS_STUBBORN_GRANDCHILD = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
writeFileSync('grandchild.pid', String(child.pid));
createServer((req, res) => {
  res.statusCode = req.url === '/api/ready' ? 200 : 404;
  res.end(JSON.stringify({ status: 'ready' }));
}).listen(Number(process.env.PORT), process.env.HOSTNAME);
`;

function service(program: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-standalone-'));
  made.push(dir);
  mkdirSync(join(dir, '.next'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'server.js'), program);
  writeFileSync(join(dir, 'af-verify.json'), JSON.stringify({ walk: { start: ['node', 'server.js'] } }));
  return dir;
}

const INHERITED = [
  'DATABASE_URL', 'DATABASE_URL_FILE', 'DATABASE_READ_URL', 'DATABASE_READ_URL_FILE',
  ...['BACKEND', 'HOST', 'PORT', 'NAME', 'USER', 'PASSWORD', 'SSL', 'SSL_CA_FILE'].map((part) => `DB_${part}`),
  'REDIS_URL', 'REDIS_URL_FILE', 'REDIS_HOST', 'REDIS_HOST_FILE', 'REDIS_PORT', 'REDIS_PORT_FILE',
  'REDIS_SENTINELS', 'REDIS_SENTINELS_FILE', 'REDIS_MASTER_NAME', 'REDIS_MASTER_NAME_FILE', 'REDIS_BACKEND',
  'REDIS_USERNAME', 'REDIS_PASSWORD', 'REDIS_SENTINEL_USERNAME', 'REDIS_SENTINEL_PASSWORD', 'REDIS_CA_FILE',
  'REDIS_DB', 'REDIS_TLS',
  'HA_MODE', 'REPLICAS',
  'S3_ENABLED', 'S3_ENDPOINT', 'S3_ENDPOINT_FILE', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY',
  'S3_ACCESS_KEY_ID', 'S3_SECRET_KEY', 'S3_SECRET_ACCESS_KEY', 'S3_FORCE_PATH_STYLE',
  'OPENBAO_ADDR', 'OPENBAO_ADDR_FILE', 'OPENBAO_TOKEN', 'OPENBAO_ROLE_ID', 'OPENBAO_SECRET_ID',
  'OPENBAO_MOUNT', 'OPENBAO_APPROLE_MOUNT', 'OPENBAO_NAMESPACE', 'OPENBAO_TIMEOUT_MS',
  'OPENBAO_ALLOW_INSECURE_HTTP', 'SECRETS_BACKEND',
  'PGHOST', 'PGHOST_FILE', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE', 'PGSERVICE',
  'PGSERVICEFILE', 'PGSSLMODE', 'PGSSLROOTCERT', 'PGSSLCERT', 'PGSSLKEY', 'PGCONNECT_TIMEOUT',
  'PGOPTIONS', 'PGAPPNAME',
  'AF_KEYS_URL', 'AF_KEYS_INTROSPECT_TOKEN', 'AF_OAUTH_AUTHORIZATION_SERVER',
  'OIDC_ENABLED', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI',
  'OIDC_SCOPES', 'OIDC_ROLE_MAPPING', 'OIDC_DEFAULT_ROLE', 'OIDC_ALLOWED_GROUPS', 'OIDC_FIRST_USER_ADMIN',
  'OTEL_ENABLED', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_SERVICE_NAME',
  'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_CUSTOM_HEADERS', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY',
  'GROQ_API_KEY', 'LEMONADE_BASE_URL', 'LEMONADE_API_KEY', 'LM_STUDIO_BASE_URL', 'OLLAMA_BASE_URL',
  'TEST_DATABASE_URL',
];

const MODEL_PROVIDER_VARS = [
  'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_CUSTOM_HEADERS', 'OPENAI_TIMEOUT_MS',
  'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'LEMONADE_BASE_URL', 'LEMONADE_API_KEY',
  'LM_STUDIO_BASE_URL', 'OLLAMA_BASE_URL',
];
const PARENT_ROLE_VARS = [
  'AF_TEMPLATE_ROLE_AGENT',
  'AF_OTHER_SERVICE_ROLE_ASSISTANT',
  'AF_RESEARCH_ROLE_WRITER_BALANCED_FILE',
  'AF_CUSTOM_SERVICE_ROLE_EMBEDDING',
];
const DOTENV_ROLE_VARS = [
  'AF_TEMPLATE_ROLE_AGENT',
  'AF_ANOTHER_SERVICE_ROLE_OCR',
  'AF_ANOTHER_SERVICE_ROLE_PII_GUARD_FILE',
];
const withFileVariant = (names: readonly string[]): string[] =>
  [...new Set(names.flatMap((name) => (name.endsWith('_FILE') ? [name, name.slice(0, -'_FILE'.length)] : [name, `${name}_FILE`])))];

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function expectGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (alive(pid) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
  expect(alive(pid), `process ${pid} is still running`).toBe(false);
}

describe('standalone check', () => {
  it('passes a service that is ready alone and gives it no inherited database, Redis or replica setting', async () => {
    for (const name of INHERITED) vi.stubEnv(name, 'inherited');
    const dir = service(ALONE);
    const result = await standaloneCheck({ dir })(run);
    expect(result).toMatchObject({ name: 'standalone', ok: true });
    const env = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8')) as Record<string, string>;
    for (const name of INHERITED) {
      expect(Object.hasOwn(env, name), `${name} must be set to empty so a .env file cannot fill it`).toBe(true);
      expect(env[name], name).toBe('');
    }
    expect(Object.values(env)).not.toContain('inherited');
    expect(env).toMatchObject({ NODE_ENV: 'production' });
    expect(env.AF_TEST_ALLOW_LOCAL_STATE).toBeUndefined();
    expect(env.DATA_DIR).toBeTruthy();
    expect(existsSync(env.DATA_DIR!)).toBe(false);
    await expect(fetch(`${env.PUBLIC_URL}/api/ready`)).rejects.toThrow();
  }, 30_000);

  it('gives a service no model or provider setting from the parent environment or its .env', async () => {
    for (const name of [...MODEL_PROVIDER_VARS, ...PARENT_ROLE_VARS]) vi.stubEnv(name, 'inherited');
    const dir = service(LOADS_DOTENV);
    writeFileSync(
      join(dir, '.env'),
      [...MODEL_PROVIDER_VARS, ...DOTENV_ROLE_VARS].map((name) => `${name}=from-dotenv`).join('\n') + '\n',
    );
    const result = await standaloneCheck({ dir })(run);
    expect(result).toMatchObject({ name: 'standalone', ok: true });
    const env = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8')) as Record<string, string>;
    for (const name of withFileVariant([
      ...PARENT_ROLE_VARS,
      ...DOTENV_ROLE_VARS,
      ...MODEL_PROVIDER_VARS,
    ])) {
      expect(Object.hasOwn(env, name), `${name} must be set to empty so neither the parent nor a .env file supplies it`).toBe(true);
      expect(env[name], name).toBe('');
    }
    expect(Object.values(env)).not.toContain('inherited');
    expect(Object.values(env)).not.toContain('from-dotenv');
  }, 30_000);

  it('fails a service that needs PostgreSQL, even when the shell has its address', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://user:pass@127.0.0.1:1/db');
    const result = await standaloneCheck({ dir: service(NEEDS_POSTGRES) })({ ...run, timeoutMs: 4_000 });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('HTTP 503');
  }, 30_000);

  it('fails a service that ends at start and shows its last output', async () => {
    const result = await standaloneCheck({ dir: service(BROKEN) })(run);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('exited with code 1');
    expect(result.output).toContain('REDIS_URL is required');
  }, 30_000);

  it('fails a service that answers 200 but not ready', async () => {
    const result = await standaloneCheck({ dir: service(DEGRADED) })({ ...run, timeoutMs: 4_000 });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('degraded');
  }, 30_000);

  it('fails without a build', async () => {
    const dir = service(ALONE);
    rmSync(join(dir, '.next'), { recursive: true });
    const result = await standaloneCheck({ dir })(run);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('npm run build');
  });

  it('stops a service that spawns children of its own', async () => {
    const dir = service(SPAWNS_GRANDCHILD);
    const result = await standaloneCheck({ dir })(run);
    const pid = Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8'));
    grandchildren.push(pid);
    expect(result.ok).toBe(true);
    await expectGone(pid);
  }, 30_000);

  it('kills children that ignore SIGTERM after the timeout', async () => {
    const dir = service(SPAWNS_STUBBORN_GRANDCHILD);
    const result = await standaloneCheck({ dir })(run);
    const pid = Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8'));
    grandchildren.push(pid);
    expect(result.ok).toBe(true);
    await expectGone(pid);
  }, 30_000);

  it('is an opt-in check of the command line', () => {
    expect(parseArgs(['--only', 'standalone', '.']).errors).toEqual([]);
    expect(parseArgs(['--checks', 'standalone', '.']).errors).toEqual([]);
  });
});
