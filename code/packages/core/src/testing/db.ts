import { randomUUID } from 'node:crypto';
import { createDbClient, type DbBackend, type DbClient } from '../db/client.js';
import { runAdvisoryMigrations, type Migration } from '../db/migrate.js';

export interface TemporaryDb {
  client: DbClient;
  cleanup(): Promise<void>;
}

export interface TemporaryDbOptions {
  databaseUrl?: string;
  migrations?: readonly Migration[];
}

export async function temporaryDb(backend: DbBackend, options: TemporaryDbOptions = {}): Promise<TemporaryDb> {
  const migrationOpts = options.migrations ? { env: {}, migrations: [...options.migrations] } : { env: {} };
  if (backend !== 'sqlite' && backend !== 'postgres') throw new Error('Unknown temporary database backend');
  if (backend === 'sqlite') {
    const client = await createDbClient({ backend, sqlitePath: ':memory:', env: {} });
    try {
      await runAdvisoryMigrations(client, migrationOpts);
    } catch (error) {
      await client.close();
      throw error;
    }
    let closed = false;
    return {
      client,
      async cleanup() {
        if (closed) return;
        await client.close();
        closed = true;
      },
    };
  }

  const baseUrl = options.databaseUrl ?? process.env.TEST_DATABASE_URL;
  if (!baseUrl?.trim()) throw new Error('temporaryDb(postgres) requires a dedicated test server via TEST_DATABASE_URL or databaseUrl');
  const { default: pg } = await import('pg');
  const admin = new pg.Pool({ connectionString: baseUrl });
  const schema = `af_test_${randomUUID().replaceAll('-', '')}`;
  let client: DbClient | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const url = new URL(baseUrl);
    url.searchParams.set('options', `-csearch_path=${schema}`);
    client = await createDbClient({ backend, databaseUrl: url.toString(), env: {}, useReadReplica: false });
    await runAdvisoryMigrations(client, migrationOpts);
  } catch (error) {
    try {
      await client?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
    throw error;
  }
  const database = client;
  let cleanup: Promise<void> | undefined;
  return {
    client: database,
    cleanup() {
      cleanup ??= (async () => {
        try {
          await database.close();
          await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        } finally {
          await admin.end();
        }
      })();
      return cleanup;
    },
  };
}
