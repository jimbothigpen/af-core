/**
 * Data this process keeps on its own disk: SQLite and local blobs. Production
 * may use both for a single replica; it is warned that they need a volume.
 */

export type LocalStateKind = 'database' | 'blobs';

const WARNINGS: Record<LocalStateKind, string> = {
  database:
    'The database is SQLite on local disk. Its data is lost with the container unless a volume is mounted on the data directory. ' +
    'Set DATABASE_URL to use PostgreSQL.',
  blobs:
    'Files are stored on local disk. They are lost with the container unless a volume is mounted on the data directory. ' +
    'Set S3_ENABLED=true, S3_ENDPOINT and S3_BUCKET to use object storage.',
};

// Next.js bundles `instrumentation.ts` and route handlers separately, so the state is on `globalThis`.
const STATE_KEY = Symbol.for('af-core.localState');
const inUse = (): Set<LocalStateKind> => {
  const shared = globalThis as typeof globalThis & { [STATE_KEY]?: Set<LocalStateKind> };
  return (shared[STATE_KEY] ??= new Set());
};

/** Notes that production keeps `kind` on local disk, and warns once per process. */
export function noteLocalState(env: NodeJS.ProcessEnv, kind: LocalStateKind): void {
  if (env.NODE_ENV !== 'production' || inUse().has(kind)) return;
  inUse().add(kind);
  console.warn(`[af-core] WARNING: NODE_ENV=production. ${WARNINGS[kind]}`);
}

/** The warnings for what this process keeps on local disk in production. */
export function localStateWarnings(): string[] {
  return [...inUse()].map((kind) => WARNINGS[kind]);
}
