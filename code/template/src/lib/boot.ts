/**
 * Node-only boot sequence invoked from `src/instrumentation.ts`.
 *
 * Kept in its own module (loaded via dynamic import after the runtime guard)
 * so Next.js never analyses DB code for the Edge runtime.
 */

import { configManagerOutboundSettings, setOutboundSettingsProvider } from '@agent-fabric/core/config';
import { getSettingsManager } from './admin';
import { config, log, migrate } from './server';

export type MigrationState = 'pending' | 'done' | 'failed';

const RETRY_INTERVAL_MS = 30_000;

// Next.js bundles `instrumentation.ts` and route handlers separately, so
// module-level variables are not shared; store state on `globalThis` instead.
const STATE_KEY = Symbol.for('af-template.migrationState');
const shared = globalThis as typeof globalThis & { [STATE_KEY]?: MigrationState };

function setState(next: MigrationState): void {
  shared[STATE_KEY] = next;
}

let bootPromise: Promise<void> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

function clearRetryTimer(): void {
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
}

function scheduleRetry(): void {
  clearRetryTimer();
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (migrationState() === 'done') return;
    bootPromise = attemptBoot();
  }, RETRY_INTERVAL_MS);
  retryTimer.unref?.();
}

async function attemptBoot(): Promise<void> {
  try {
    await migrate();
    setState('done');
    clearRetryTimer();
    log.info('service ready', { service: config.service, version: config.version, backend: config.dbBackend });
  } catch (error) {
    setState('failed');
    log.error('boot migrations failed', { error: error instanceof Error ? error.message : String(error) });
    scheduleRetry();
  }
}

/** Returns the current boot migration state. */
export function migrationState(): MigrationState {
  return shared[STATE_KEY] ?? 'pending';
}

/** Runs migrations once per process; records (but does not throw) failures and retries every 30 s until done. */
export function runBoot(): Promise<void> {
  // Outgoing calls follow the saved `outbound.*` settings, including those saved by another process.
  setOutboundSettingsProvider(async () => {
    const manager = await getSettingsManager(process.env);
    await manager.load();
    return configManagerOutboundSettings(manager);
  });
  bootPromise ??= attemptBoot();
  return bootPromise;
}
