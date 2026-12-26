import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createDbClient, type CreateDbClientOptions, type PgDbClient } from '../../src/db/index.js';

export interface PgTestSchema {
  readonly schemaName: string;
  readonly databaseUrl: string;
  createClient(options?: Omit<CreateDbClientOptions, 'backend' | 'databaseUrl'>): Promise<PgDbClient>;
  reset(): Promise<void>;
  drop(): Promise<void>;
}

/**
 * Returns `TEST_DATABASE_URL` when set to a non-empty string, else `undefined`.
 */
export function getTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.TEST_DATABASE_URL?.trim();
  return raw ? raw : undefined;
}

/**
 * Emits a consistent skip notice when `TEST_DATABASE_URL` is not configured.
 */
export function logPgSkip(suiteName: string): void {
  console.info(`[pg] Skipping ${suiteName}: TEST_DATABASE_URL is not set.`);
}

function sanitizeIdentifierPrefix(prefix: string): string {
  const cleaned = prefix
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'pg_test';
  return /^[a-z]/.test(cleaned) ? cleaned : `t_${cleaned}`;
}

export function createSchemaName(prefix = 'pg_test'): string {
  const safePrefix = sanitizeIdentifierPrefix(prefix).slice(0, 32);
  const suffix = randomBytes(4).toString('hex');
  return `${safePrefix}_${Date.now()}_${suffix}`;
}

/**
 * Builds a PostgreSQL connection string scoped to `schemaName` via `search_path`.
 */
export function buildSchemaDatabaseUrl(baseUrl: string, schemaName: string): string {
  const url = new URL(baseUrl);
  const existingOptions = url.searchParams.get('options')?.trim();
  const searchPathOption = `-csearch_path=${schemaName}`;
  url.searchParams.set('options', existingOptions ? `${existingOptions} ${searchPathOption}` : searchPathOption);
  return url.toString();
}

/**
 * Creates an isolated PostgreSQL schema for a test file and provides helpers to
 * open `PgDbClient` instances bound to that schema, reset it, and drop it.
 */
export async function createPgTestSchema(baseUrl: string, prefix = 'pg_test'): Promise<PgTestSchema> {
  const schemaName = createSchemaName(prefix);
  const databaseUrl = buildSchemaDatabaseUrl(baseUrl, schemaName);
  const adminPool = new pg.Pool({ connectionString: baseUrl, max: 2 });
  const openClients: PgDbClient[] = [];

  await adminPool.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);

  const closeOpenClients = async (): Promise<void> => {
    const clients = openClients.splice(0);
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  };

  return {
    schemaName,
    databaseUrl,
    async createClient(options = {}) {
      const client = await createDbClient({
        assertHa: false,
        ...options,
        backend: 'postgres',
        databaseUrl,
      });
      if (client.backend !== 'postgres') {
        throw new Error(`Expected postgres client, got ${client.backend}`);
      }
      openClients.push(client);
      return client;
    },
    async reset() {
      await closeOpenClients();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    },
    async drop() {
      try {
        await closeOpenClients();
        await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      } finally {
        await adminPool.end();
      }
    },
  };
}
