import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDbClient, resolveSqlitePath, type DbBackend, type DbClient } from '../db/client.js';
import { runAdvisoryMigrations, type Migration } from '../db/migrate.js';

export interface TemporaryDb {
  client: DbClient;
  /** The SQLite database file; set with the `file` option. */
  path?: string;
  /** The `DATA_DIR` that holds the database file; set with the `dataDir` option. */
  dataDir?: string;
  cleanup(): Promise<void>;
}

export interface TemporaryDbOptions {
  databaseUrl?: string;
  migrations?: readonly Migration[];
  /** SQLite only: use a file in a new temporary directory, which `cleanup()` removes, instead of `:memory:`. */
  file?: boolean;
  /** With `file`: put the file where a service with `DATA_DIR=<dataDir>` opens it by default. */
  dataDir?: boolean;
}

export async function temporaryDb(backend: DbBackend, options: TemporaryDbOptions = {}): Promise<TemporaryDb> {
  const migrationOpts = options.migrations ? { env: {}, migrations: [...options.migrations] } : { env: {} };
  if (backend !== 'sqlite' && backend !== 'postgres') throw new Error('Unknown temporary database backend');
  if (options.dataDir && !options.file) throw new Error('temporaryDb: dataDir requires file: true');
  if (options.file && backend !== 'sqlite') throw new Error('temporaryDb: file is only for the sqlite backend');
  if (backend === 'sqlite') {
    const directory = options.file ? await mkdtemp(join(tmpdir(), 'af-test-db-')) : undefined;
    const removeDirectory = async () => {
      if (directory) await rm(directory, { recursive: true, force: true });
    };
    const dataDir = options.dataDir ? directory : undefined;
    let path: string | undefined;
    let client: DbClient;
    try {
      if (dataDir) path = resolveSqlitePath({ DATA_DIR: dataDir });
      else if (directory) path = join(directory, 'db.sqlite');
      client = await createDbClient({ backend, sqlitePath: path ?? ':memory:', env: {} });
      try {
        await runAdvisoryMigrations(client, migrationOpts);
      } catch (error) {
        await client.close();
        throw error;
      }
    } catch (error) {
      await removeDirectory();
      throw error;
    }
    let closed = false;
    return {
      client,
      ...(path !== undefined && { path }),
      ...(dataDir !== undefined && { dataDir }),
      async cleanup() {
        if (closed) return;
        await client.close();
        await removeDirectory();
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
