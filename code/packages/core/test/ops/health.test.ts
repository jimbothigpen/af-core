import { describe, expect, it } from 'vitest';
import { createHealthHandler, createReadyHandler } from '../../src/ops/health.js';

const fixedNow = () => new Date('2026-01-02T03:04:05.000Z');

describe('createHealthHandler', () => {
  it('returns 200 with the documented payload', async () => {
    const handler = createHealthHandler({
      service: 'af-rsch',
      version: '1.2.3',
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
      uptimeSeconds: 42,
      timestamp: '2026-01-02T03:04:05.000Z',
    });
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
      service: 'af-ldgr',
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
      service: 'af-ldgr',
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
      service: 'af-ldgr',
      errorDetail: (request) => request?.headers.get('x-internal-probe') === '1',
      checks: {
        db: () => {
          throw new Error('connection refused');
        },
      },
    });
    const open = (await (await handler(new Request('https://af-ldgr.test/api/ready'))).json()) as {
      checks: Record<string, { error?: string }>;
    };
    expect(open.checks.db?.error).toBeUndefined();
    const internal = (await (
      await handler(new Request('https://af-ldgr.test/api/ready', { headers: { 'x-internal-probe': '1' } }))
    ).json()) as { checks: Record<string, { error?: string }> };
    expect(internal.checks.db?.error).toContain('connection refused');
  });

  it('treats a timed-out check as a failure', async () => {
    const handler = createReadyHandler({
      service: 'af-msgs',
      timeoutMs: 10,
      errorDetail: 'full',
      checks: {
        slow: () => new Promise((resolve) => setTimeout(resolve, 250)),
      },
    });
    const response = await handler();
    expect(response.status).toBe(503);
    const body = (await response.json()) as { checks: Record<string, { status: string; error?: string }> };
    expect(body.checks.slow?.status).toBe('error');
    expect(body.checks.slow?.error).toMatch(/timed out/);
  });

  it('supports no checks (always ready)', async () => {
    const handler = createReadyHandler({ service: 'af-fntn', checks: [] });
    const response = await handler();
    expect(response.status).toBe(200);
  });
});