import { getEnvBool } from './env.js';

/**
 * The one place that decides whether this process may keep data on its own disk.
 * Production may not: a service must not need a persistent volume.
 */

/** Tests only: lets a test run with `NODE_ENV=production` use SQLite and local blobs. */
export const LOCAL_STATE_TEST_ENV = 'AF_TEST_ALLOW_LOCAL_STATE';

/** Whether the test switch is set. A value that is no boolean reads as unset; `assertCoreEnv` names it. */
export function isLocalStateTestSwitchSet(env: NodeJS.ProcessEnv): boolean {
  try {
    return getEnvBool(LOCAL_STATE_TEST_ENV, false, env);
  } catch {
    return false;
  }
}

let warned = false;

/** Warns once per process while the test switch is set in production. */
export function warnLocalStateTestSwitch(env: NodeJS.ProcessEnv): void {
  if (warned || env.NODE_ENV !== 'production' || !isLocalStateTestSwitchSet(env)) return;
  warned = true;
  console.warn(
    `[af-core] ${LOCAL_STATE_TEST_ENV} is set: SQLite and local blob storage are allowed with NODE_ENV=production. ` +
      'This is for tests only; data on local disk is lost with the container. Unset it in a deployment.',
  );
}

/** Throws in production, naming the missing setting in `problem`, unless the test switch is set. */
export function assertLocalStateAllowed(env: NodeJS.ProcessEnv, problem: string): void {
  if (env.NODE_ENV !== 'production') return;
  if (isLocalStateTestSwitchSet(env)) {
    warnLocalStateTestSwitch(env);
    return;
  }
  throw new Error(`NODE_ENV=production keeps no data on local disk. ${problem}`);
}
