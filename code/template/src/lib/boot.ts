/**
 * Node-only boot sequence invoked from `src/instrumentation.ts`.
 *
 * Kept in its own module (loaded via dynamic import after the runtime guard)
 * so Next.js never analyses DB code for the Edge runtime.
 */

import { config, log, migrate } from './server';

let bootPromise: Promise<void> | undefined;

/** Runs migrations once per process; records (but does not throw) failures. */
export function runBoot(): Promise<void> {
  bootPromise ??= (async () => {
    try {
      await migrate();
      log.info('service ready', { service: config.service, version: config.version, backend: config.dbBackend });
    } catch (error) {
      log.error('boot migrations failed', { error: error instanceof Error ? error.message : String(error) });
    }
  })();
  return bootPromise;
}
