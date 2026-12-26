/**
 * Node-only boot sequence invoked from `src/instrumentation.ts`.
 *
 * Kept in its own module (loaded via dynamic import after the runtime guard)
 * so Next.js never analyses DB code for the Edge runtime.
 */

import { config, log, migrate } from './server';

export type MigrationState = 'pending' | 'done' | 'failed';

const RETRY_INTERVAL_MS = 30_000;

let state: MigrationState = 'pending';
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
    if (state === 'done') return;
    bootPromise = attemptBoot();
  }, RETRY_INTERVAL_MS);
  retryTimer.unref?.();
}

async function attemptBoot(): Promise<void> {
  try {
    await migrate();
    state = 'done';
    clearRetryTimer();
    log.info('service ready', { service: config.service, version: config.version, backend: config.dbBackend });
  } catch (error) {
    state = 'failed';
    log.error('boot migrations failed', { error: error instanceof Error ? error.message : String(error) });
    scheduleRetry();
  }
}

/** Returns the current boot migration state. */
export function migrationState(): MigrationState {
  return state;
}

/** Runs migrations once per process; records (but does not throw) failures and retries every 30 s until done. */
export function runBoot(): Promise<void> {
  bootPromise ??= attemptBoot();
  return bootPromise;
}
