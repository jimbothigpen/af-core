import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const templateDir = fileURLToPath(new URL('..', import.meta.url));
const hasNextBuild = existsSync(join(templateDir, '.next'));
const templatePkg = JSON.parse(readFileSync(join(templateDir, 'package.json'), 'utf8')) as { version: string };
const require = createRequire(import.meta.url);
const nextBin = require.resolve('next/dist/bin/next');

/** A port below the range from which the system gives ports to other tests, so that none of them takes it meanwhile. */
function getFreePort(attempts = 20): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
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
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      resolve();
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function pollReady(
  url: string,
  child: ChildProcess,
  predicate: (res: Response) => boolean,
  timeoutMs = 20_000,
): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`next start exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(url);
      if (predicate(res)) {
        return res;
      }
      lastError = new Error(`Unexpected status ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

function startNextApp(port: number, extraEnv: Record<string, string>): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    AUTH_SESSION_SECRET: randomBytes(32).toString('hex'),
    ...extraEnv,
  };
  return spawn(process.execPath, [nextBin, 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: templateDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe.skipIf(!hasNextBuild)('started Next.js app (.next missing skips)', () => {
  it('names every mistyped setting in one message and serves nothing', async () => {
    const port = await getFreePort();
    const child = startNextApp(port, { OIDC_ENABLED: 'maybe', DB_POOL_MAX: '5O' });
    let output = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No message: ${output}`)), 20_000);
        child.stderr!.on('data', (chunk: Buffer) => {
          output += String(chunk);
          if (/OIDC_ENABLED.*DB_POOL_MAX/.test(output)) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      const status = await fetch(`http://127.0.0.1:${port}/api/ready`).then((res) => res.status, () => 0);
      expect(status).not.toBe(200);
    } finally {
      await stopChild(child);
    }
  }, 30_000);

  it('does not start on SQLite in production and names DATABASE_URL', async () => {
    const port = await getFreePort();
    const tempDir = mkdtempSync(join(tmpdir(), 'af-template-started-refused-'));
    const child = startNextApp(port, { DATA_DIR: tempDir });
    let output = '';
    child.stderr!.on('data', (chunk: Buffer) => { output += String(chunk); });
    child.stdout!.on('data', (chunk: Buffer) => { output += String(chunk); });
    try {
      await vi.waitFor(() => expect(output).toContain('DATABASE_URL'), { timeout: 20_000, interval: 100 });
      const status = await fetch(`http://127.0.0.1:${port}/api/ready`).then((res) => res.status, () => 0);
      expect(status).not.toBe(200);
    } finally {
      await stopChild(child);
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  it(
    'GET /api/ready returns 200 within 20s when started with SQLite',
    async () => {
      const port = await getFreePort();
      const tempDir = mkdtempSync(join(tmpdir(), 'af-template-started-sqlite-'));
      const child = startNextApp(port, { DATA_DIR: tempDir, AF_TEST_ALLOW_LOCAL_STATE: 'true' });
      try {
        const res = await pollReady(`http://127.0.0.1:${port}/api/ready`, child, (r) => r.status === 200, 20_000);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { status: string; checks: Record<string, { status: string }> };
        expect(body.status).toBe('ready');
        expect(body.checks.migrations?.status).toBe('ok');
      } finally {
        await stopChild(child);
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    'GET /api/ready returns 503 when configured with an unreachable PostgreSQL address',
    async () => {
      const port = await getFreePort();
      const deadPgPort = await getFreePort();
      const tempDir = mkdtempSync(join(tmpdir(), 'af-template-started-pg-'));
      const child = startNextApp(port, {
        DATA_DIR: tempDir,
        DB_BACKEND: 'postgres',
        DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${deadPgPort}/af_template`,
      });
      try {
        const res = await pollReady(`http://127.0.0.1:${port}/api/ready`, child, (r) => r.status === 503, 20_000);
        expect(res.status).toBe(503);
        const body = (await res.json()) as { status: string };
        expect(body.status).toBe('not_ready');
      } finally {
        await stopChild(child);
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    'GET / without a session stays public and omits version, database kind, and mode',
    async () => {
      const port = await getFreePort();
      const tempDir = mkdtempSync(join(tmpdir(), 'af-template-started-home-'));
      const child = startNextApp(port, { DATA_DIR: tempDir, AF_TEST_ALLOW_LOCAL_STATE: 'true' });
      try {
        await pollReady(`http://127.0.0.1:${port}/api/ready`, child, (r) => r.status === 200, 20_000);
        const res = await fetch(`http://127.0.0.1:${port}/`);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('af-template');
        expect(html).not.toContain(templatePkg.version);
        expect(html).not.toContain('sqlite');
        expect(html).not.toContain('>Version<');
        expect(html).not.toContain('>Database<');
        expect(html).not.toContain('>Mode<');
      } finally {
        await stopChild(child);
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
