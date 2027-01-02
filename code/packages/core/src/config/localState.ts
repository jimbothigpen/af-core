/**
 * The one place that describes local state: SQLite and local blob storage.
 *
 * Since 0.4.28 a production process may keep its data on local disk. Nothing is
 * refused; a production process warns once per store that the data is lost with
 * the container, and that a mounted volume keeps it. The settings page shows the
 * same warning.
 */

/** Deprecated since 0.4.28: SQLite and local blobs are allowed in production. Read for older deployments only. */
export const LOCAL_STATE_TEST_ENV = 'AF_TEST_ALLOW_LOCAL_STATE';

const warned = new Set<string>();

export interface LocalStateUse {
  /** The store on local disk, for example `SQLite`. */
  state: string;
  /** What replaces it, for example `set DATABASE_URL to a PostgreSQL database`. */
  instead: string;
}

/**
 * A warning for a production process that keeps `use.state` on local disk, or
 * undefined elsewhere. It is the text of both the log line and the settings page.
 */
export function localStateWarning(env: NodeJS.ProcessEnv, use: LocalStateUse): string | undefined {
  if (env.NODE_ENV !== 'production') return undefined;
  return (
    `[af-core] NODE_ENV=production uses ${use.state}. Data on local disk is lost when the container is replaced: ` +
    `${use.instead}, or mount a volume on the data directory (${env.DATA_DIR || 'the working directory'}/data).`
  );
}

/** Logs the warning once per process and store; does nothing outside production. */
export function warnLocalStateInProduction(env: NodeJS.ProcessEnv, use: LocalStateUse): void {
  const warning = localStateWarning(env, use);
  if (warning === undefined || warned.has(warning)) return;
  warned.add(warning);
  console.warn(warning);
}

/** For tests: forget which warnings were logged. */
export function resetLocalStateWarnings(): void {
  warned.clear();
}
