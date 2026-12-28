import { isPlainObject } from '../auth/util.js';
import {
  ENCRYPTED_PREFIX,
  ENCRYPTED_V2_PREFIX,
  decryptSecret,
  encryptSecret,
  getEncryptionKey,
  isEncryptedSecret,
  type EncryptionOptions,
} from '../config/crypto.js';
import type { DbClient } from '../db/client.js';
import { appSecretsForm } from '../db/normalize.js';
import { runAdvisoryMigrations, type Migration } from '../db/migrate.js';
import { resolveTenantId } from '../db/tenant.js';
import { withTransaction, withWriteLock, type TransactionClient } from '../db/transaction.js';
import {
  SecretStoreError,
  isBaoRef,
  type SecretStore,
  type SecretStoreHealth,
} from './types.js';

const DEFAULT_SECRETS_LOCK_KEY = 'af_core_secrets_migrations';
const DEFAULT_KEEP_VERSIONS = 10;

/**
 * Migrations for the `app_secrets` table used by {@link SqlSecretStore}.
 * Supports append-only versioning and soft deletion (`deleted_at`).
 */
export const secretStoreMigrations: Migration[] = [
  {
    id: '0001_app_secrets',
    pg: [
      `CREATE TABLE IF NOT EXISTS app_secrets (
        tenant_id text NOT NULL DEFAULT 'default',
        key text NOT NULL,
        version integer NOT NULL,
        value text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        PRIMARY KEY (tenant_id, key, version)
      )`,
      `CREATE INDEX IF NOT EXISTS app_secrets_active_idx
        ON app_secrets (tenant_id, key)
        WHERE deleted_at IS NULL`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS app_secrets (
        tenant_id text NOT NULL DEFAULT 'default',
        key text NOT NULL,
        version integer NOT NULL,
        value text NOT NULL,
        created_at integer NOT NULL,
        deleted_at integer,
        PRIMARY KEY (tenant_id, key, version)
      )`,
      `CREATE INDEX IF NOT EXISTS app_secrets_active_idx
        ON app_secrets (tenant_id, key)
        WHERE deleted_at IS NULL`,
    ],
  },
  appSecretsForm,
];

export interface SqlSecretStoreOptions extends EncryptionOptions {
  /** Tenant scope for secret isolation (defaults to `'default'`). */
  tenantId?: string;
  /** Advisory lock key for PostgreSQL schema migrations. */
  lockKey?: string;
  /** Maximum number of versions to retain per secret key (defaults to `10`; `0` keeps all versions). */
  keepVersions?: number;
}

function assertValidSecretKey(key: string): void {
  if (key === '') {
    throw new SecretStoreError('invalid_ref', 'Secret key must not be empty');
  }
  if (isBaoRef(key)) {
    throw new SecretStoreError(
      'invalid_config',
      'Cannot access OpenBao secret reference without an OpenBao backend configured',
    );
  }
}

/**
 * SQL-backed {@link SecretStore} supporting PostgreSQL and SQLite via {@link DbClient}.
 *
 * Values are encrypted at rest with `@agent-fabric/core/config`, versioned on
 * every `set()`, and soft-deleted via `deleted_at` on `delete()`.
 */
export class SqlSecretStore implements SecretStore {
  readonly backend = 'sql' as const;

  private readonly client: DbClient;
  private readonly encryptionOptions: EncryptionOptions;
  private readonly tenantId: string;
  private readonly lockKey: string;
  private readonly keepVersions: number;
  private schemaReadyPromise: Promise<void> | null = null;

  constructor(client: DbClient, encryption: SqlSecretStoreOptions = {}) {
    this.client = client;
    const env = encryption.env ?? process.env;
    const allowInsecureDevKey = encryption.allowInsecureDevKey ?? false;
    const requireKey =
      encryption.requireKey ?? !(allowInsecureDevKey && env.NODE_ENV !== 'production');
    this.encryptionOptions = {
      ...encryption,
      env,
      requireKey,
      allowInsecureDevKey,
    };
    this.tenantId = resolveTenantId(encryption.tenantId);
    this.lockKey = encryption.lockKey ?? DEFAULT_SECRETS_LOCK_KEY;
    const keepVersions = encryption.keepVersions ?? DEFAULT_KEEP_VERSIONS;
    if (!Number.isInteger(keepVersions) || keepVersions < 0) {
      throw new SecretStoreError(
        'invalid_config',
        'keepVersions must be a non-negative integer',
      );
    }
    this.keepVersions = keepVersions;
  }

  private async ensureSchema(): Promise<void> {
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = runAdvisoryMigrations(this.client, {
        lockKey: this.lockKey,
        migrations: secretStoreMigrations,
        env: this.encryptionOptions.env,
      })
        .then(() => undefined)
        .catch((error) => {
          this.schemaReadyPromise = null;
          throw error;
        });
    }
    await this.schemaReadyPromise;
  }

  private encryptValue(value: string): string {
    try {
      return encryptSecret(value, this.encryptionOptions);
    } catch (error) {
      throw new SecretStoreError(
        'invalid_config',
        error instanceof Error ? error.message : 'Failed to encrypt secret value',
        { cause: error },
      );
    }
  }

  private decryptValue(raw: string): string {
    if (!raw.startsWith(ENCRYPTED_PREFIX) && !raw.startsWith(ENCRYPTED_V2_PREFIX)) {
      return raw;
    }
    try {
      return decryptSecret(raw, this.encryptionOptions);
    } catch (error) {
      throw new SecretStoreError('invalid_config', 'Failed to decrypt encrypted secret value', {
        cause: error,
      });
    }
  }

  private prepareSeedEntries(seed: Record<string, string>): Array<[string, string]> {
    const prepared: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(seed)) {
      assertValidSecretKey(key);
      const stored = isEncryptedSecret(value) ? value : this.encryptValue(value);
      prepared.push([key, stored]);
    }
    return prepared;
  }

  private async lockSecret(tx: TransactionClient, key: string): Promise<void> {
    if (tx.backend === 'postgres') {
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify(['af_core_app_secrets', this.tenantId, key]),
      ]);
    }
  }

  private async insertNextVersion(
    tx: TransactionClient,
    key: string,
    encryptedValue: string,
  ): Promise<void> {
    if (tx.backend === 'postgres') {
      const { rows } = await tx.client.query<{ max_version: number }>(
        'SELECT COALESCE(MAX(version), 0)::int AS max_version FROM app_secrets WHERE tenant_id = $1 AND key = $2',
        [this.tenantId, key],
      );
      const nextVersion = (rows[0]?.max_version ?? 0) + 1;
      await tx.client.query(
        'INSERT INTO app_secrets (tenant_id, key, version, encrypted_value, deleted_at) VALUES ($1, $2, $3, $4, NULL)',
        [this.tenantId, key, nextVersion, encryptedValue],
      );
      if (this.keepVersions > 0) {
        await tx.client.query(
          `DELETE FROM app_secrets
           WHERE tenant_id = $1 AND key = $2
             AND version NOT IN (
               SELECT version FROM app_secrets
               WHERE tenant_id = $1 AND key = $2
               ORDER BY version DESC
               LIMIT $3
             )`,
          [this.tenantId, key, this.keepVersions],
        );
      }
      return;
    }

    const row = tx.sqlite
      .prepare<[string, string], { max_version: number }>(
        'SELECT COALESCE(MAX(version), 0) AS max_version FROM app_secrets WHERE tenant_id = ? AND key = ?',
      )
      .get(this.tenantId, key);
    const nextVersion = (row?.max_version ?? 0) + 1;
    tx.sqlite
      .prepare(
        'INSERT INTO app_secrets (tenant_id, key, version, encrypted_value, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, NULL)',
      )
      .run(this.tenantId, key, nextVersion, encryptedValue, Date.now());
    if (this.keepVersions > 0) {
      tx.sqlite
        .prepare(
          `DELETE FROM app_secrets
           WHERE tenant_id = ? AND key = ?
             AND version NOT IN (
               SELECT version FROM app_secrets
               WHERE tenant_id = ? AND key = ?
               ORDER BY version DESC
               LIMIT ?
             )`,
        )
        .run(this.tenantId, key, this.tenantId, key, this.keepVersions);
    }
  }

  async init(seed?: Record<string, string>): Promise<void> {
    const prepared = seed ? this.prepareSeedEntries(seed) : [];
    await this.ensureSchema();
    if (prepared.length === 0) return;

    await withTransaction(this.client, async (tx) => {
      for (const [key] of [...prepared].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        await this.lockSecret(tx, key);
      }
      for (const [key, stored] of prepared) {
        if (tx.backend === 'postgres') {
          const existing = await tx.client.query<{ version: number }>(
            'SELECT version FROM app_secrets WHERE tenant_id = $1 AND key = $2 AND deleted_at IS NULL LIMIT 1',
            [this.tenantId, key],
          );
          if (existing.rows.length > 0) continue;
        } else {
          const existing = tx.sqlite
            .prepare<[string, string], { version: number }>(
              'SELECT version FROM app_secrets WHERE tenant_id = ? AND key = ? AND deleted_at IS NULL LIMIT 1',
            )
            .get(this.tenantId, key);
          if (existing !== undefined) continue;
        }
        await this.insertNextVersion(tx, key, stored);
      }
    });
  }

  async get(key: string): Promise<string | null> {
    assertValidSecretKey(key);
    await this.ensureSchema();

    if (this.client.backend === 'postgres') {
      const { rows } = await this.client.pool.query<{ encrypted_value: string; deleted_at: Date | null }>(
        'SELECT encrypted_value, deleted_at FROM app_secrets WHERE tenant_id = $1 AND key = $2 ORDER BY version DESC LIMIT 1',
        [this.tenantId, key],
      );
      const row = rows[0];
      if (!row || row.deleted_at !== null) return null;
      return this.decryptValue(row.encrypted_value);
    }

    const row = this.client.sqlite
      .prepare<[string, string], { encrypted_value: string; deleted_at: number | null }>(
        'SELECT encrypted_value, deleted_at FROM app_secrets WHERE tenant_id = ? AND key = ? ORDER BY version DESC LIMIT 1',
      )
      .get(this.tenantId, key);
    if (!row || row.deleted_at !== null) return null;
    return this.decryptValue(row.encrypted_value);
  }

  async getJson(path: string): Promise<Record<string, unknown> | null> {
    const raw = await this.get(path);
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new SecretStoreError('request_failed', 'Secret value is not valid JSON', {
        cause: error,
      });
    }
    if (!isPlainObject(parsed)) {
      throw new SecretStoreError('request_failed', 'Secret JSON value must be an object');
    }
    return parsed;
  }

  async set(key: string, value: string): Promise<void> {
    assertValidSecretKey(key);
    const stored = this.encryptValue(value);
    await this.ensureSchema();

    await withTransaction(this.client, async (tx) => {
      await this.lockSecret(tx, key);
      await this.insertNextVersion(tx, key, stored);
    });
  }

  async delete(key: string): Promise<void> {
    assertValidSecretKey(key);
    await this.ensureSchema();

    if (this.client.backend === 'postgres') {
      await this.client.pool.query(
        'UPDATE app_secrets SET deleted_at = now(), updated_at = now() WHERE tenant_id = $1 AND key = $2 AND deleted_at IS NULL',
        [this.tenantId, key],
      );
      return;
    }

    const sqliteClient = this.client;
    await withWriteLock(sqliteClient, () => {
      sqliteClient.sqlite
        .prepare(
          'UPDATE app_secrets SET deleted_at = ?, updated_at = ? WHERE tenant_id = ? AND key = ? AND deleted_at IS NULL',
        )
        .run(Date.now(), Date.now(), this.tenantId, key);
    });
  }

  /**
   * Permanently removes a secret and all of its versions for the current tenant.
   */
  async destroy(name: string): Promise<void> {
    assertValidSecretKey(name);
    await this.ensureSchema();

    if (this.client.backend === 'postgres') {
      await this.client.pool.query(
        'DELETE FROM app_secrets WHERE tenant_id = $1 AND key = $2',
        [this.tenantId, name],
      );
      return;
    }

    const sqliteClient = this.client;
    await withWriteLock(sqliteClient, () => {
      sqliteClient.sqlite
        .prepare('DELETE FROM app_secrets WHERE tenant_id = ? AND key = ?')
        .run(this.tenantId, name);
    });
  }

  async list(prefix?: string): Promise<string[]> {
    await this.ensureSchema();

    let keys: string[];
    if (this.client.backend === 'postgres') {
      const { rows } = await this.client.pool.query<{ key: string }>(
        'SELECT DISTINCT key FROM app_secrets WHERE tenant_id = $1 AND deleted_at IS NULL',
        [this.tenantId],
      );
      keys = rows.map((row) => row.key);
    } else {
      keys = this.client.sqlite
        .prepare<[string], { key: string }>(
          'SELECT DISTINCT key FROM app_secrets WHERE tenant_id = ? AND deleted_at IS NULL',
        )
        .all(this.tenantId)
        .map((row) => row.key);
    }

    const filtered = prefix ? keys.filter((key) => key.startsWith(prefix)) : keys;
    return filtered.sort();
  }

  async resolveRef(value: string): Promise<string> {
    if (isBaoRef(value)) {
      throw new SecretStoreError(
        'invalid_config',
        'Cannot resolve OpenBao secret reference: OpenBao backend is not configured',
      );
    }
    if (value.startsWith(ENCRYPTED_PREFIX) || value.startsWith(ENCRYPTED_V2_PREFIX)) {
      return this.decryptValue(value);
    }
    return value;
  }

  async healthCheck(): Promise<SecretStoreHealth> {
    const started = Date.now();
    try {
      if (!this.encryptionOptions.keys?.length && this.encryptionOptions.key === undefined) {
        getEncryptionKey(this.encryptionOptions);
      }
      if (this.client.backend === 'postgres') {
        await this.client.pool.query('SELECT 1');
      } else {
        this.client.sqlite.prepare('SELECT 1').get();
      }
      return {
        ok: true,
        backend: this.backend,
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return {
        ok: false,
        backend: this.backend,
        latencyMs: Date.now() - started,
        detail: error instanceof Error ? error.message : 'SQL secret store health check failed',
      };
    }
  }
}

/**
 * Creates a {@link SqlSecretStore} backed by PostgreSQL or SQLite via `client`.
 */
export function createSqlSecretStore(
  client: DbClient,
  encryption: SqlSecretStoreOptions = {},
): SqlSecretStore {
  return new SqlSecretStore(client, encryption);
}
