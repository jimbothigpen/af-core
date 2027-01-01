import { afterEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => {
  const state: { resolve?: () => void; reject?: (error: Error) => void } = {};
  return {
    state,
    migrate: () =>
      new Promise<void>((resolve, reject) => {
        state.resolve = resolve;
        state.reject = reject;
      }),
    log: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
    getDb: async () => ({
      backend: 'sqlite' as const,
      sqlite: { prepare: () => ({ get: () => ({ 1: 1 }) }) },
    }),
  };
});

vi.mock('@agent-fabric/core/config', () => ({
  assertCoreEnv: () => {},
  configManagerOutboundSettings: () => ({}),
  setOutboundSettingsProvider: () => {},
}));

vi.mock('../src/lib/admin', () => ({
  getSettingsManager: async () => ({ load: async () => {} }),
}));

vi.mock('../src/lib/server', () => ({
  config: { service: 'test', version: '0.0.0', dbBackend: 'sqlite' },
  log: server.log,
  migrate: server.migrate,
  getDb: server.getDb,
}));

const MIGRATION_STATE_KEY = Symbol.for('af-template.migrationState');

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[MIGRATION_STATE_KEY];
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('boot does not block liveness during a long migration', () => {
  it('answers /api/health while /api/ready stays 503 until the migration finishes', async () => {
    vi.resetModules();
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('AUTH_SESSION_SECRET', 'test-session-secret-0123456789abcdef');
    server.state.resolve = undefined;

    const boot = await import('../src/lib/boot');
    const { register } = await import('../src/instrumentation');
    const { GET: getHealth } = await import('../src/app/api/health/route');
    const { GET: getReady } = await import('../src/app/api/ready/route');

    await register();
    expect(boot.migrationState()).toBe('pending');

    const health = getHealth();
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok' });

    const pending = await getReady();
    expect(pending.status).toBe(503);
    expect((await pending.json()) as { checks: Record<string, { status: string }> }).toMatchObject({
      status: 'not_ready',
      checks: { migrations: { status: 'error' } },
    });

    server.state.resolve?.();
    await vi.waitFor(() => expect(boot.migrationState()).toBe('done'));
    expect((await getReady()).status).toBe(200);
  }, 5000);
});
