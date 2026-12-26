import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_VERSION,
  createHealthHandler,
  createReadyHandler,
  resolveVersion,
} from '../../src/ops/index.js';

const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'af-core-health-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveVersion', () => {
  it('prefers SERVICE_VERSION, BUILD_ID, and GIT_COMMIT from env over package.json', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ version: '9.9.9', build: 'pkg-build', commit: 'pkg-commit' }),
    );
    expect(
      resolveVersion({
        cwd: dir,
        env: {
          SERVICE_VERSION: '2.0.0',
          BUILD_ID: 'build-42',
          GIT_COMMIT: 'abc1234',
        },
      }),
    ).toEqual({
      version: '2.0.0',
      build: 'build-42',
      commit: 'abc1234',
    });
  });

  it('falls back to package.json when env vars are unset or blank', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ version: '1.4.0', build: 'b-14', commit: 'deadbeef' }),
    );
    expect(
      resolveVersion({
        cwd: dir,
        env: { SERVICE_VERSION: '  ', BUILD_ID: '', GIT_COMMIT: undefined },
      }),
    ).toEqual({
      version: '1.4.0',
      build: 'b-14',
      commit: 'deadbeef',
    });
  });

  it('falls back to unknown when neither env nor package.json provides values', () => {
    const dir = makeTempDir();
    expect(resolveVersion({ cwd: dir, env: {} })).toEqual({
      version: 'unknown',
      build: 'unknown',
      commit: 'unknown',
    });

    writeFileSync(path.join(dir, 'package.json'), '{not valid json');
    expect(resolveVersion({ cwd: dir, env: {} })).toEqual({
      version: 'unknown',
      build: 'unknown',
      commit: 'unknown',
    });
  });

  it('exposes CORE_VERSION from @agent-fabric/core package.json', () => {
    expect(CORE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('createHealthHandler', () => {
  it('returns 200 with the documented payload including build, commit, and coreVersion', async () => {
    const handler = createHealthHandler({
      service: 'af-rsch',
      version: '1.2.3',
      build: 'build-7',
      commit: 'cafe123',
      now: fixedNow,
      uptimeSeconds: () => 42.9,
    });
    const response = handler();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      status: 'ok',
      service: 'af-rsch',
      version: '1.2.3',
      build: 'build-7',
      commit: 'cafe123',
      coreVersion: CORE_VERSION,
      uptimeSeconds: 42,
      timestamp: '2026-01-02T03:04:05.000Z',
    });
  });

  it('keeps service version separate from coreVersion and defaults missing fields via resolveVersion', async () => {
    const handler = createHealthHandler({
      service: 'af-wiki',
      version: '9.8.7',
      now: fixedNow,
      uptimeSeconds: () => 1,
    });
    const body = (await handler().json()) as Record<string, unknown>;
    expect(body.version).toBe('9.8.7');
    expect(body.coreVersion).toBe(CORE_VERSION);
    expect(body.coreVersion).not.toBe(body.version);
    expect(typeof body.build).toBe('string');
    expect(typeof body.commit).toBe('string');
  });

  it('defaults uptime to process.uptime', () => {
    const handler = createHealthHandler({ service: 'af-wiki', version: '0.0.1' });
    const response = handler();
    expect(response.status).toBe(200);
  });
});

describe('createReadyHandler', () => {
  it('returns 200 ready when every check passes', async () => {
    const handler = createReadyHandler({
      service: 'af-mmry',
      now: fixedNow,
      checks: [
        { name: 'db', check: () => true },
        { name: 'redis', check: async () => Promise.resolve() },
      ],
    });
    const response = await handler();
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe('ready');
    expect(body.service).toBe('af-mmry');
    expect(body.timestamp).toBe('2026-01-02T03:04:05.000Z');
    const checks = body.checks as Record<string, { status: string; durationMs: number }>;
    expect(checks.db?.status).toBe('ok');
    expect(checks.redis?.status).toBe('ok');
    expect(typeof checks.db?.durationMs).toBe('number');
  });

  it('redacts the error message by default', async () => {
    const handler = createReadyHandler({
      service: 'af-task',
      checks: {
        db: () => true,
        objectStore: () => {
          throw new Error('bucket unavailable: postgres://admin@db.example.test:5432');
        },
      },
    });
    const response = await handler();
    expect(response.status).toBe(503);
    const body = (await response.json()) as { status: string; checks: Record<string, { status: string; error?: string }> };
    expect(body.status).toBe('not_ready');
    expect(body.checks.objectStore?.status).toBe('error');
    expect(body.checks.objectStore?.error).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('db.example.test');
    expect(body.checks.db?.status).toBe('ok');
  });

  it('includes the error message when errorDetail is full', async () => {
    const handler = createReadyHandler({
      service: 'af-task',
      errorDetail: 'full',
      checks: {
        objectStore: () => {
          throw new Error('bucket unavailable');
        },
      },
    });
    const response = await handler();
    const body = (await response.json()) as { checks: Record<string, { error?: string }> };
    expect(body.checks.objectStore?.error).toContain('bucket unavailable');
  });

  it('includes the error message only when the predicate allows the request', async () => {
    const handler = createReadyHandler({
      service: 'af-task',
      errorDetail: (request) => request?.headers.get('x-internal-probe') === '1',
      checks: {
        db: () => {
          throw new Error('connection refused');
        },
      },
    });
    const open = (await (await handler(new Request('https://af-task.test/api/ready'))).json()) as {
      checks: Record<string, { error?: string }>;
    };
    expect(open.checks.db?.error).toBeUndefined();
    const internal = (await (
      await handler(new Request('https://af-task.test/api/ready', { headers: { 'x-internal-probe': '1' } }))
    ).json()) as { checks: Record<string, { error?: string }> };
    expect(internal.checks.db?.error).toContain('connection refused');
  });

  it('treats a timed-out or hanging check as a failure and aborts its signal', async () => {
    let receivedSignal: AbortSignal | undefined;
    const handler = createReadyHandler({
      service: 'af-msgs',
      timeoutMs: 15,
      errorDetail: 'full',
      checks: [
        {
          name: 'hangs',
          check: (signal) => {
            receivedSignal = signal;
            return new Promise(() => {
              // intentionally never settles
            });
          },
        },
      ],
    });
    const response = await handler();
    expect(response.status).toBe(503);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal?.aborted).toBe(true);
    const body = (await response.json()) as {
      status: string;
      checks: Record<string, { status: string; critical?: boolean; error?: string }>;
    };
    expect(body.status).toBe('not_ready');
    expect(body.checks.hangs?.status).toBe('error');
    expect(body.checks.hangs?.critical).toBe(true);
    expect(body.checks.hangs?.error).toMatch(/timed out/);
  });

  it('returns 200 with status degraded when an optional check fails', async () => {
    const handler = createReadyHandler({
      service: 'af-rsch',
      errorDetail: 'full',
      checks: [
        { name: 'db', check: () => true },
        {
          name: 'cache',
          critical: false,
          check: () => {
            throw new Error('redis unreachable');
          },
        },
      ],
    });
    const response = await handler();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      checks: Record<string, { status: string; critical?: boolean; error?: string }>;
    };
    expect(body.status).toBe('degraded');
    expect(body.checks.db?.status).toBe('ok');
    expect(body.checks.db?.critical).toBe(true);
    expect(body.checks.cache?.status).toBe('error');
    expect(body.checks.cache?.critical).toBe(false);
    expect(body.checks.cache?.error).toContain('redis unreachable');
  });

  it('returns 503 not_ready when a critical check fails even if optional checks pass or fail', async () => {
    const handler = createReadyHandler({
      service: 'af-rsch',
      checks: [
        { name: 'db', critical: true, check: () => { throw new Error('db down'); } },
        { name: 'cache', critical: false, check: () => true },
      ],
    });
    const response = await handler();
    expect(response.status).toBe(503);
    const body = (await response.json()) as { status: string };
    expect(body.status).toBe('not_ready');
  });

  it('supports no checks (always ready)', async () => {
    const handler = createReadyHandler({ service: 'af-fntn', checks: [] });
    const response = await handler();
    expect(response.status).toBe(200);
  });
});