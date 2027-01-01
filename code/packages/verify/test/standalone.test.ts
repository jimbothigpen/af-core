import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/args.js';
import { standaloneCheck } from '../src/standalone.js';

const run = { cwd: '.', timeoutMs: 20_000, verbose: false };
const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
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
/** Needs PostgreSQL: never ready without its address. */
const NEEDS_POSTGRES = server('process.env.DATABASE_URL ? 200 : 503', "{ status: 'not_ready' }");
const DEGRADED = server('200', "{ status: 'degraded' }");
const BROKEN = `console.error('REDIS_URL is required'); process.exitCode = 1;`;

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
  'DATABASE_URL', 'DATABASE_URL_FILE', 'DATABASE_READ_URL', 'DB_BACKEND', 'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER',
  'DB_PASSWORD', 'REDIS_URL', 'REDIS_URL_FILE', 'REDIS_SENTINELS', 'REDIS_BACKEND', 'REDIS_PASSWORD', 'HA_MODE', 'REPLICAS',
];

describe('standalone check', () => {
  it('passes a service that is ready alone and gives it no inherited database, Redis or replica setting', async () => {
    for (const name of INHERITED) vi.stubEnv(name, 'inherited');
    const dir = service(ALONE);
    const result = await standaloneCheck({ dir })(run);
    expect(result).toMatchObject({ name: 'standalone', ok: true });
    const env = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8')) as Record<string, string>;
    for (const name of INHERITED) expect(env[name] ?? '', name).toBe('');
    expect(Object.values(env)).not.toContain('inherited');
    expect(env).toMatchObject({ NODE_ENV: 'production' });
    expect(env).not.toHaveProperty('AF_TEST_ALLOW_LOCAL_STATE');
    expect(env.DATA_DIR).toBeTruthy();
    expect(existsSync(env.DATA_DIR!)).toBe(false);
    await expect(fetch(`${env.PUBLIC_URL}/api/ready`)).rejects.toThrow();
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

  it('is an opt-in check of the command line', () => {
    expect(parseArgs(['--only', 'standalone', '.']).errors).toEqual([]);
    expect(parseArgs(['--checks', 'standalone', '.']).errors).toEqual([]);
  });
});
