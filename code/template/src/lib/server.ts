/**
 * Shared singletons for the template service (docs/ARCHITECTURE.md §2.1).
 *
 * Created lazily so instrumentation, route handlers, and readiness checks share
 * one DB client / logger / config instance per process.
 */

import { assertSecrets } from '@agent-fabric/core/config';
import { apiKeysMigrations, coreMigrations, createDbClient, mcpServersMigrations, runAdvisoryMigrations, type DbClient } from '@agent-fabric/core/db';
import { createLogger } from '@agent-fabric/core/ops';
import { loadServiceConfig } from './config';
import pkg from '../../package.json';

export const config = loadServiceConfig('af-template', pkg.version);
export const log = createLogger(config.service, { fields: { version: config.version } });

let dbPromise: Promise<DbClient> | undefined;

/** Returns the process-wide DB client (PostgreSQL or standalone SQLite). */
export function getDb(): Promise<DbClient> {
  dbPromise ??= createDbClient({
    backend: config.dbBackend,
    databaseUrl: config.databaseUrl,
    readUrl: config.databaseReadUrl,
    dataDir: config.dataDir,
  }).catch((error) => {
    dbPromise = undefined;
    throw error;
  });
  return dbPromise;
}

let migrationsPromise: Promise<void> | undefined;

/** Runs advisory-locked boot migrations exactly once per process. */
export function migrate(): Promise<void> {
  migrationsPromise ??= (async () => {
    try {
      assertSecrets([
        { name: 'AUTH_SESSION_SECRET', value: config.sessionSecret, minLength: 32 },
        { name: 'APP_ENCRYPTION_KEY', value: config.appEncryptionKey, optional: true },
      ]);
      const db = await getDb();
      const { exampleMigrations } = await import('./examples');
      await runAdvisoryMigrations(db, {
        lockKey: `af-core:${config.service}`,
        migrations: [...coreMigrations, ...apiKeysMigrations, ...mcpServersMigrations, ...exampleMigrations],
      });
      log.info('migrations complete', { backend: db.backend });
    } catch (error) {
      migrationsPromise = undefined;
      throw error;
    }
  })();
  return migrationsPromise;
}
