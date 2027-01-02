# Adoption Guide: Settings, Secrets, Database, Migrations, and Audit

This guide shows how to replace per-service copies of configuration, secret storage, database wiring, schema migrations, and audit logging with `@agent-fabric/core`.

---

## 1. Settings

### Old code pattern in our services

Services previously read `process.env[NAME]` directly (often with `parseInt(..., 10) || fallback` or `=== 'true'`), maintained custom `app_config` queries without tenant scoping, wrote `'********'` back over encrypted secrets, or subscribed to Redis invalidation manually.

### Core call that replaces it

Use `defineSettings`, `createDbConfigStore`, `ConfigManager`, `createConfigInvalidation`, and the strict env parsers from `@agent-fabric/core/config` and `@agent-fabric/core/cache`:

```ts
import type { Redis } from 'ioredis';
import { createConfigInvalidation } from '@agent-fabric/core/cache';
import {
  ConfigManager,
  createDbConfigStore,
  defineSettings,
  getEnvBoolStrict,
  getEnvIntStrict,
  getEnvOrFile,
} from '@agent-fabric/core/config';
import type { DbClient } from '@agent-fabric/core/db';

export const settingsSchema = defineSettings({
  'app.name': { type: 'string', default: 'af-example', env: 'APP_NAME' },
  'app.mode': { type: 'choice', options: ['standard', 'strict'], default: 'standard' },
  'provider.apiKey': { type: 'string', secret: true, env: 'PROVIDER_API_KEY' },
  'provider.config': {
    type: 'document',
    secretPaths: ['apiKey', 'auth.token'],
    default: { endpoint: 'https://api.example.com', apiKey: '' },
  },
});

export async function createSettings(
  client: DbClient,
  redis: Redis | null,
  subscriber: Redis | null,
  tenantId = 'default',
) {
  const port = getEnvIntStrict('PORT', { fallback: 3000, min: 1, max: 65535 });
  const strictTls = getEnvBoolStrict('STRICT_TLS', { fallback: true });
  const appEnv = getEnvOrFile('APP_ENV') ?? 'development';

  const manager = new ConfigManager({
    schema: settingsSchema,
    store: createDbConfigStore(client, { tenantId }),
    redis: createConfigInvalidation(redis, subscriber),
    invalidationChannel: 'config:invalidate',
  });

  await manager.load();
  const currentName = await manager.getFresh('app.name');
  const currentMode = await manager.getFresh('app.mode');
  const providerConfig = await manager.getFreshDocument<{ endpoint: string; apiKey: string }>(
    'provider.config',
  );

  return { manager, port, strictTls, appEnv, currentName, currentMode, providerConfig };
}

export interface SettingsUpdateInput {
  expectedName: string;
  name: string;
  mode: 'standard' | 'strict';
  endpoint?: string;
  apiKey: string;
}

// Called from an admin settings route (never at startup)
export async function updateSettingsFromRoute(manager: ConfigManager, input: SettingsUpdateInput) {
  await manager.setIfUnchanged('app.name', input.expectedName, input.name);
  await manager.set('app.mode', input.mode);

  const doc = await manager.getFreshDocument<{ endpoint: string; apiKey: string }>('provider.config');
  await manager.setDocument('provider.config', {
    endpoint: input.endpoint ?? doc?.endpoint ?? 'https://api.example.com',
    apiKey: input.apiKey,
  });
}
```

### Settings on the page and over the API

Declare the service's own settings once, in a module the browser may import, and let core serve both sides:

```ts
import type { Actor, AuditStore } from '@agent-fabric/core/auth';
import { createSettingsRoutes, type ConfigManager, type SettingsSchema } from '@agent-fabric/core/config';
import { standardSettingsSections, type StandardSettingsSectionsInput } from '@agent-fabric/core/ui';

// app/api/settings/route.ts
export function settingsRoute(
  settingsSchema: SettingsSchema,
  manager: ConfigManager,
  authorize: (request: Request) => Promise<Actor | null>,
  audit: AuditStore,
) {
  const settings = createSettingsRoutes({ schema: settingsSchema, manager, authorize, audit });
  return { GET: settings, PATCH: settings };
}

// the settings page
// `parts`: every other standard part, see interface.md
export function sections(settingsSchema: SettingsSchema, parts: Omit<StandardSettingsSectionsInput, 'general'>) {
  return standardSettingsSections({ ...parts, general: { schema: settingsSchema } });
}
```

- `authorize(request)` returns the `Actor` for a session or an API key; only the role `admin` (or the scope `*`, or `<service>:config:write` when `service` is passed) gets through. For API keys, derive the role with `deriveKeyRole`.
- Add `buildSettingsOpenApiRoutes()` to the OpenAPI description.
- `PATCH` takes `{ key: value }`. `null` removes the saved value; `********` keeps a secret. A key set by its environment variable is locked, unless a value was saved earlier: the saved value then applies, as in `ConfigManager`.
- A change reaches other replicas through `createConfigInvalidation` and `manager.subscribe()`. Server code must read the value where it uses it, not copy it at startup; a setting that cannot work that way gets `restart: true`.
- All or none: if the store fails halfway, the earlier values are written back. This is not a database transaction; a process that dies between two writes leaves the first ones saved.

### Settings and options with defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `defineSettings(def)` | `type` | — | `'string' \| 'boolean' \| 'number' \| 'int' \| 'json' \| 'document' \| 'choice'` |
| `defineSettings(def)` | `secret`, `secretPaths`, `options`, `default`, `env`, `description` | `secret: false` | Unknown keys throw `UnknownSettingError` (`400`) |
| `createDbConfigStore` | `tenantId` | `'default'` | Scopes `app_config` primary key `(tenant_id, key)` |
| `ConfigManager` | `store`, `redis`, `env`, `encryption`, `schema` | `env: process.env` | `encryption.env` defaults to `options.env` |
| `ConfigManager` | `invalidationChannel` | `'config:invalidate'` | Constant `CONFIG_INVALIDATE_CHANNEL` |
| `ConfigManager.set` | `secret`, `declassify` | preserves existing `isSecret` | Passing `REDACTED` (`'********'`) leaves value unchanged; clearing `secret` on a secret row requires `declassify: true` |
| `ConfigManager.setDocument` | `secret`, `secretPaths`, `declassify` | `secret: false` | Encrypts leaf strings at `secretPaths` (or all leaves if `secret: true`) |
| `ConfigManager.getDocument(key)` | `key` | — | Reads a loaded `type: 'document'` setting synchronously from cache (use `getFreshDocument(key)` to reload across instances) |
| `ConfigManager.setIfUnchanged` | `expectedBefore` | — | Uses `updatedAt` mark for secret rows; throws `ConfigConflictError` (`409`) on mismatch |
| `INFRA_CONFIG_LOCKED` | Env boolean | `false` | When truthy, `set`, `setDocument`, and `setIfUnchanged` throw `ConfigLockedError` (`409`) |
| `createConfigInvalidation` | `log`, `onHandlerError` | `console.warn` | Adapts `(redis, subscriber)` to `RedisInvalidationHook` |
| `getEnvOrFile` / `requireEnvOrFile` | `<NAME>_FILE` | `undefined` | `<NAME>_FILE` wins over `<NAME>`; strips trailing `\r`/`\n` |
| `getEnvIntStrict` | `fallback`, `min`, `max` | — | Digits only, safe integer, inclusive bounds; throws naming `<NAME>` on invalid |
| `getEnvBoolStrict` | `fallback` | — | Accepts `1`/`0`, `true`/`false`, `yes`/`no`, `on`/`off`; throws naming `<NAME>` on invalid |

### What changes for users

- Mistyped integers or booleans (e.g. `PORT=12abc`, `STRICT_TLS=maybe`, or empty strings) now fail startup immediately instead of silently falling back.
- Multi-tenant deployments isolate `app_config` rows by `(tenant_id, key)`; pre-existing rows belong to `'default'`.
- Submitting `'********'` (`REDACTED`) in a settings update no longer overwrites the stored secret.
- Setting `INFRA_CONFIG_LOCKED=true` blocks all runtime config writes (`409 config_locked`).

### How to go back

- Keep `getEnvInt` / `getEnvBool` where lenient fallback on invalid env strings is still needed for one release.
- Omit `schema` on `ConfigManager` if a service still writes ad-hoc keys before migrating to `defineSettings`.
- Run `ConfigManager` without `redis` to disable cross-replica invalidation while troubleshooting Redis.

---

## 2. Secrets

### Old code pattern in our services

Services previously initialized `LocalSecretStore` as a silent fallback when OpenBao was absent (losing secrets on restart), used custom AES-GCM column layouts (`msgs-v1`, `task-columns`), or skipped validating `APP_ENCRYPTION_KEY` / session secrets at startup.

### Core call that replaces it

Use `createSecretStore` (from `@agent-fabric/core/secrets`), `encryptSecret` / `decryptSecret`, and `assertSecrets` (from `@agent-fabric/core/config`):

```ts
import {
  assertSecrets,
  decryptSecret,
  encryptSecret,
  getEnvOrFile,
  requireEnvOrFile,
} from '@agent-fabric/core/config';
import type { DbClient } from '@agent-fabric/core/db';
import {
  OpenBaoSecretStore,
  createSecretStore,
  createSqlSecretStore,
  type SecretStore,
} from '@agent-fabric/core/secrets';

export async function initSecrets(client: DbClient, env: NodeJS.ProcessEnv = process.env) {
  assertSecrets(
    [
      { name: 'APP_ENCRYPTION_KEY', value: getEnvOrFile('APP_ENCRYPTION_KEY', env), minLength: 32 },
      { name: 'WEBHOOK_SECRET', value: getEnvOrFile('WEBHOOK_SECRET', env), optional: true },
    ],
    {
      env,
      extraPlaceholders: { prefixes: ['dev-'], contains: ['changeme'] },
    },
  );

  // Selects OpenBao if OPENBAO_ADDR is set, otherwise SQL via client
  const store = createSecretStore({ env, client });
  return { store };
}

export async function seedBootstrapSecret(
  store: SecretStore,
  key: string,
  initialValue: string,
) {
  if (store.init) {
    await store.init({ [key]: initialValue });
  }
}

export function rotateSecretCipher(
  plaintext: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  // Direct encryption with key ring (enc:v2); read both keys from env/files
  const keyRing = [
    { id: 'k2', key: requireEnvOrFile('APP_ENCRYPTION_KEY', env) },
    { id: 'k1', key: requireEnvOrFile('APP_ENCRYPTION_KEY_PREVIOUS', env) },
  ];
  const cipher = encryptSecret(plaintext, { writeFormat: 'enc:v2', keys: keyRing });
  const plain = decryptSecret(cipher, { keys: keyRing });

  return { cipher, plain };
}

export async function updateOpenBaoField(bao: OpenBaoSecretStore, sqlClient: DbClient) {
  const current = await bao.getRecordWithVersion('app/oauth');
  await bao.set('app/oauth#client_secret', 'new-secret'); // CAS merge keeps sibling fields
  await bao.setRecord('app/oauth', { client_secret: 'only-this' }, { replace: true });
  if (current) {
    await bao.deleteVersions('app/oauth', [current.version]);
  }
  const sqlBackup = createSqlSecretStore(sqlClient, { tenantId: 'default' });
  return sqlBackup.list('app/');
}
```

### Settings and options with defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `createSecretStore` | `backend` / `SECRETS_BACKEND` | `'auto'` | `'auto' \| 'openbao' \| 'sql' \| 'memory'`; `'memory'` is only used when requested explicitly |
| `createSqlSecretStore` | `tenantId`, `lockKey`, `keepVersions` | `'default'`, `'af_core_secrets_migrations'`, `10` | Uses `app_secrets` (`secretStoreMigrations`) with versioning (bounded by `keepVersions`, `0` keeps all), soft delete (`deleted_at`), and permanent `destroy(name)` |
| `OpenBaoSecretStore` | `OPENBAO_ADDR`, `OPENBAO_TOKEN`, `OPENBAO_ROLE_ID`, `OPENBAO_SECRET_ID` | — | Non-loopback `http://` rejected unless `OPENBAO_ALLOW_INSECURE_HTTP=true` |
| `OpenBaoSecretStore` | `OPENBAO_MOUNT`, `OPENBAO_APPROLE_MOUNT` | `'secret'`, `'approle'` | `timeoutMs` default `10_000`, `renewMarginSeconds` default `60`, `defaultField` default `'value'`, `maxResponseBytes` default `1_048_576` |
| `OpenBaoSecretStore` | `setRecord(..., { replace })`, `delete`, `destroy` | `replace: false` | `set` merges fields via CAS; `setRecord` requires `replace: true`; `delete` soft-deletes; malformed 200 throws `SecretStoreProtocolError` |
| `SecretStore.list` | `prefix` | `''` | Returns sorted, full recursive keys across memory, SQL, and OpenBao |
| `encryptSecret` / `decryptSecret` | `APP_ENCRYPTION_KEY`, `requireKey`, `allowInsecureDevKey` | `requireKey: true`, `allowInsecureDevKey: false` | `64` hex chars = raw 32-byte key; otherwise SHA-256 of passphrase |
| `encryptSecret` / `decryptSecret` | `writeFormat`, `codec`, `keys`, `key` | `writeFormat: 'enc:v1'`, `codec: 'enc:v1'` | `codec` supports `'enc:v1'`, `'enc:v2'`, `'msgs-v1'`, `'task-columns'`; `keys[0]` writes `enc:v2` |
| `assertSecrets` | `minLength`, `optional`, `mode`, `extraPlaceholders` | `minLength: 32`, `mode: 'enforce'` in prod / `'warn'` else | Env `SECRET_CHECK_MODE` (`'enforce' \| 'warn'`) overrides `mode`; throws `SecretValidationError` |

### What changes for users

- Services without OpenBao and without a `DbClient` fail startup instead of silently storing secrets in ephemeral memory.
- Production deployments refuse to start if `APP_ENCRYPTION_KEY` or other required secrets are missing, shorter than `minLength` (`32`), or match placeholder values.
- `OpenBaoSecretStore.delete(key)` is a soft delete; permanent removal requires `destroy(path)` (`destroyAll` remains as an alias).
- `OpenBaoSecretStore.resolveRef` decrypts `enc:v1:` and `enc:v2:` values (failing closed on malformed prefixes); `OpenBaoSecretStore.list` reads records in batches of at most 8 and skips malformed record envelopes with a name-only warning.

### How to go back

- Set `SECRET_CHECK_MODE=warn` temporarily while rotating weak secrets in an existing environment.
- Pass `codec: 'msgs-v1'` or `codec: 'task-columns'` to `decryptSecret` to read legacy encrypted rows without a bulk rewrite.
- Set `SECRETS_BACKEND=memory` in local-only test harnesses that intentionally run without SQL or OpenBao.

---

## 3. Database

### Old code pattern in our services

Services previously instantiated `pg.Pool` or `better-sqlite3` directly without idle error handlers, ignored contradictory `DATABASE_URL` + `DB_BACKEND=sqlite` settings, or rolled custom transaction wrappers and offset/cursor pagination.

### Core call that replaces it

Use `createDbClient`, `resolveBackend`, `assertHaTopology`, `withTransaction`, `encodeCursor`, and `decodeCursor` from `@agent-fabric/core/db`:

```ts
import {
  assertHaTopology,
  createDbClient,
  decodeCursor,
  encodeCursor,
  resolveBackend,
  withTransaction,
  withWriteLock,
} from '@agent-fabric/core/db';

export async function openDatabase(env: NodeJS.ProcessEnv = process.env) {
  const backend = resolveBackend(env);
  assertHaTopology({ backend, env });

  const client = await createDbClient({
    env,
    pool: {
      max: 10,
      connectTimeoutMs: 10_000,
      idleTimeoutMs: 30_000,
      statementTimeoutMs: 0,
      ssl: 'require',
    },
    onPoolError: (err, role) => {
      console.warn(`Pool error (${role}): ${err.message}`);
    },
  });

  const rows = await withTransaction(
    client,
    async (tx) => {
      // Nested withTransaction(tx, ...) uses SAVEPOINT automatically
      return { backend: tx.backend };
    },
    { isolation: 'read committed' },
  );

  // Route standalone writes outside withTransaction through withWriteLock:
  // await withWriteLock(client, () => ...);

  const cursor = encodeCursor({ createdAt: new Date(), id: 'row-1' });
  const decoded = decodeCursor(cursor);

  return { client, rows, decoded };
}
```

### Settings and options with defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `resolveBackend` | `backend`, `DB_BACKEND`, `DB_BACKEND_FILE` | `'postgres'` if URL/parts set, else `'sqlite'` | Accepts `'postgres' \| 'postgresql' \| 'pg' \| 'sqlite'`; URL/parts + `sqlite` throws |
| `createDbClient` | `databaseUrl`, `DATABASE_URL`, `readUrl`, `DATABASE_READ_URL` | — | PostgreSQL primary and optional read-replica URLs (supports `*_FILE`) |
| `createDbClient` | `sqlitePath`, `dataDir`, `DATA_DIR` | `${DATA_DIR}/data/db.sqlite` | Supported in production too; no required volume. Optionally mount `${DATA_DIR}/data` to retain local files (see [upgrade](upgrade-no-persistent-disk.md)). Falls back to `process.cwd()/data/db.sqlite`; `':memory:'` stays in memory |
| `createDbClient` | `host`/`DB_HOST`, `port`/`DB_PORT`, `database`/`DB_NAME`, `user`/`DB_USER`, `password`/`DB_PASSWORD` | — | Used only when no `DATABASE_URL` is set (supports `*_FILE`); combining with URL throws |
| `createDbClient` | `pool.max` / `DB_POOL_MAX` | `10` | `poolMax` kept for backwards compatibility |
| `createDbClient` | `pool.connectTimeoutMs` / `DB_CONNECT_TIMEOUT_MS` | `10_000` | PostgreSQL connection timeout in ms |
| `createDbClient` | `pool.idleTimeoutMs` / `DB_IDLE_TIMEOUT_MS` | `30_000` | PostgreSQL idle client timeout in ms |
| `createDbClient` | `pool.statementTimeoutMs` / `DB_STATEMENT_TIMEOUT_MS` | `0` | `0` = off |
| `createDbClient` | `pool.ssl` / `DB_SSL`, `DB_SSL_CA_FILE` | — | `DB_SSL`: `'disable' \| 'require' \| 'verify-full'`; `require` + `DB_SSL_CA_FILE` verifies CA without hostname check; combining `DB_SSL`/`pool.ssl` with address SSL params throws |
| `createDbClient` | `pool.allowExitOnIdle` (`PgPoolOptions`) | `false` (`pg` default) | Lets the Node.js process exit while PostgreSQL pool clients are idle |
| `createDbSingleton` | `globalKey`, `open?`, plus `CreateDbClientOptions` | — | Shares one `DbClient` per process on `globalThis` via `Symbol.for(globalKey)` (`connectDb`, `closeDbConnections`, `getCoreDbClient`, `getPgPool`, `getPgDb`, `getSqliteDb`, `withDbTransaction`, etc.) |
| `createDbClient` | `onPoolError`, `useReadReplica`, `assertHa` | `console.warn`, `true`, `true` | `assertHa: false` bypasses HA check (tests/tools only) |
| `createDbClient` | `pgSchema`, `sqliteSchema` | core schema only | Service Drizzle schemas merged with core's on `db`, `readDb`, and `withTransaction`; reusing a core schema key throws |
| `assertHaTopology` | `HA_MODE`, `REPLICAS`, `haMode`, `replicas` | `false`, `1` | Throws `HaTopologyError` if `haMode \|\| replicas > 1` with SQLite or memory cache |
| `withTransaction` | `isolation` | driver default | `'read uncommitted' \| 'read committed' \| 'repeatable read' \| 'serializable'`; nested calls use `SAVEPOINT`; SQLite uses `BEGIN IMMEDIATE` under write lock; ended `tx` throws `'The transaction has already ended'` |
| `withWriteLock` | `client`, `fn` | — | Serializes standalone SQLite writes outside transactions; runs immediately on PostgreSQL or inside an active transaction/lock; ended `tx` throws `'The transaction has already ended'` |
| `withKeyedWriteLock` | `client`, `key`, `fn`, `{ timeoutMs? }` | `timeoutMs: 30_000` | Holds a per-record PostgreSQL advisory lock across processes and replicas (`0`/`Infinity` unlimited; throws `KeyedWriteLockTimeoutError`); SQLite uses one process-local mutex and ignores `timeoutMs`. `tx` is not a transaction; call `withTransaction(client, ...)` inside `fn` (pool `max >= 2`), not `withTransaction(tx)` |
| `decodeCursor` | `cursor` | — | Base64url JSON `{ createdAt, id }`; invalid input throws `InvalidCursorError` (`400`) |

### What changes for users

- Contradictory settings (`DATABASE_URL` with `DB_BACKEND=sqlite`, unknown `DB_BACKEND`, or `DB_HOST` alongside `DATABASE_URL`) stop startup with a clear error.
- Multi-replica deployments (`HA_MODE=true` or `REPLICAS > 1`) refuse to boot on SQLite.
- Idle PostgreSQL connection drops log a warning via `onPoolError` instead of crashing the Node.js process.
- Real PostgreSQL integration tests run via `npm run test:pg` when `TEST_DATABASE_URL` is set.

### How to go back

- Pass `assertHa: false` to `createDbClient` only in single-process migration scripts or local tooling.
- Keep `poolMax` if an older caller has not yet moved to `pool: { max }`.

---

## 4. Migrations

### Old code pattern in our services

Services previously ran raw `CREATE TABLE IF NOT EXISTS` scripts at startup without advisory locks, maintained divergent `users` / `api_keys` / `audit_logs` schemas, or wrote one-off SQL scripts to reshape tables.

### Core call that replaces it

Use `runAdvisoryMigrations`, `pendingMigrations`, `checkTableShape`, `convertTable`, and `revertTable` from `@agent-fabric/core/db`:

```ts
import {
  apiKeysMigrations,
  auditMigrations,
  checkTableShape,
  convertTable,
  coreMigrations,
  isoTextToTimestamp,
  pendingMigrations,
  revertTable,
  runAdvisoryMigrations,
  toBoolean,
  toJsonText,
  usersMigrations,
  uuidToText,
  type DbClient,
  type Migration,
} from '@agent-fabric/core/db';

const customMigration: Migration = {
  id: '0100_convert_legacy_users',
  pg: [],
  sqlite: [],
  sqliteForeignKeysOff: true,
  run: (tx) => {
    return convertTable(tx, {
      table: 'users',
      extended: true,
      backupName: 'users_before_core',
      batchSize: 500,
      rewireForeignKeys: false,
      columns: {
        id: (row) => uuidToText(row.id),
        email: 'email',
        username: 'username',
        display_name: 'display_name',
        password_hash: 'password_hash',
        role: 'role',
        is_active: (row) => toBoolean(row.is_active),
        groups: (row) => toJsonText(row.groups ?? []),
        tenant_id: (row) => (typeof row.tenant_id === 'string' ? row.tenant_id : 'default'),
        created_at: (row) => isoTextToTimestamp(row.created_at),
        updated_at: (row) => isoTextToTimestamp(row.updated_at),
      },
    });
  },
};

export async function migrateService(client: DbClient) {
  // Run convertTable first so legacy tables match the core shape before usersMigrations.
  // A missing table returns matches: true, so new databases skip conversion.
  const shape = await checkTableShape(client, 'users');
  const all = [
    ...(shape.matches ? [] : [customMigration]),
    ...coreMigrations,
    ...usersMigrations,
    ...apiKeysMigrations,
    ...auditMigrations,
  ];
  const pending = await pendingMigrations(client, all);
  const result = await runAdvisoryMigrations(client, {
    migrations: all,
    dryRun: false,
  });
  return { pending, shape, result };
}

export async function rollbackUsersTable(client: DbClient) {
  await runAdvisoryMigrations(client, {
    migrations: [
      {
        id: '0101_revert_users',
        pg: [],
        sqlite: [],
        sqliteForeignKeysOff: true,
        run: (tx) => {
          return revertTable(tx, 'users');
        },
      },
    ],
  });
}
```

Always return the result: on PostgreSQL it is a Promise that the runner waits for.

### Settings and options with defaults

| Symbol | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `runAdvisoryMigrations` | `lockKey`, `migrations`, `env`, `dryRun` | `'af_core_migrations'`, `coreMigrations`, `false` | `dryRun: true` reports pending IDs without writing; on SQLite, `run(tx, ctx)` must be synchronous |
| `withMigrationLock` | `client`, `lockKey`, `fn` | — | Holds a named PostgreSQL advisory lock across caller schema-upgrade steps, including nested `runAdvisoryMigrations` on the same pool and `lockKey` without deadlock (`tx` is not an open transaction). Replace direct `pg_advisory_lock` calls with `await withMigrationLock(client, lockKey, async (tx) => { await runAdvisoryMigrations(client, { lockKey, migrations }); ... })` |
| `Migration` | `sqliteForeignKeysOff` | `false` | Disables SQLite `PRAGMA foreign_keys` around a migration and runs `PRAGMA foreign_key_check` before commit |
| `pendingMigrations` | `client`, `migrations` | — | Read-only check returning unapplied migration IDs |
| Per-part migration lists | `settingsMigrations`, `sessionMigrations`, `idempotencyMigrations`, `eventMigrations`, `eventWebhookMigrations` | opt-in | Independent subsets for services with their own `users` table; safe to combine with `coreMigrations` in any order |
| Opt-in migration lists | `usersMigrations`, `apiKeysMigrations`, `auditMigrations` | opt-in | Extends core tables; runs `checkTableShape` first and throws `TableShapeError` on mismatch |
| `convertTable` | `backupName`, `batchSize`, `rewireForeignKeys`, `extended` | `'<table>_before_core'`, `500`, `false`, `false` | Verifies row counts; throws naming referencing tables unless `rewireForeignKeys: true` |
| `revertTable` | `backupName`, `coreBackupName` | `'<table>_before_core'`, `'<table>_core'` | Restores the pre-conversion table and keeps the core table under `coreBackupName` |
| Converters | `uuidToText`, `isoTextToTimestamp`, `toJsonText`, `toBoolean`, `booleanToInt`, `intToBoolean` | — | Ready-made column mappers for `convertTable` |

#### Tables touched by each migration list

| Migration list | Tables touched |
| --- | --- |
| `coreMigrations` | `app_config`, `users`, `user_sessions`, `api_keys`, `audit_logs`, `local_users`, `af_idempotency`, `af_events`, `af_event_marks`, `af_event_webhooks`, `af_event_webhook_deliveries`, `af_event_cursors` |
| `settingsMigrations` | `app_config` |
| `sessionMigrations` | `user_sessions` |
| `idempotencyMigrations` | `af_idempotency` |
| `eventMigrations` | `af_events`, `af_event_marks`, `af_event_cursors` |
| `eventWebhookMigrations` | `af_event_webhooks`, `af_event_webhook_deliveries` |
| `usersMigrations` | `users` |
| `localUsersMigrations` | `local_users` (needed by `createDbApiKeyStore`) |
| `apiKeysMigrations` | `api_keys` |
| `auditMigrations` | `audit_logs` |

`convertTable` makes core's one form of each table, so `extended` has no effect. A mapped `user_sessions.user_id` is taken as `subject` unless `subject` is mapped. See [database conventions](database.md#cores-tables).

### What changes for users

- Concurrent replica boots serialize behind `pg_advisory_lock` (PostgreSQL) or immediate transactions (SQLite).
- Applying `usersMigrations`, `apiKeysMigrations`, or `auditMigrations` against a non-core table shape stops cleanly with `TableShapeError` listing column/type differences instead of failing mid-migration.

### How to go back

- Call `revertTable(tx, table)` inside a migration `run` hook to restore `<table>_before_core` to `<table>` while preserving the converted table as `<table>_core`.

---

## 5. Audit

### Old code pattern in our services

Services previously wrote raw `INSERT INTO audit_logs` statements that threw on database errors, leaked connection strings or tokens in `detail`, or implemented separate pagination/filtering endpoints.

### Core call that replaces it

Use `writeAudit`, `listAudit`, `auditAppendOnly` (from `@agent-fabric/core/db`), `redactText` (from `@agent-fabric/core/ops`), and `createAuditRoutes` (from `@agent-fabric/core/auth`):

```ts
import { createAuditRoutes, type Actor } from '@agent-fabric/core/auth';
import {
  auditAppendOnly,
  listAudit,
  runAdvisoryMigrations,
  writeAudit,
  type DbClient,
} from '@agent-fabric/core/db';
import { redactText } from '@agent-fabric/core/ops';

export async function setupAudit(
  client: DbClient,
  authenticate: (request: Request) => Promise<Actor | null>,
) {
  await runAdvisoryMigrations(client, { migrations: [auditAppendOnly] });

  await writeAudit(
    client,
    {
      actor: 'user-1',
      authMethod: 'session',
      resourceType: 'setting',
      resourceId: 'app.mode',
      action: 'setting.update',
      summary: 'Updated app.mode',
      detail: redactText('postgres://db.example.test:5432/app?sslmode=require'),
      ip: '203.0.113.10',
      userAgent: 'af-admin/1.0',
      tenantId: 'default',
    },
    {
      onAuditError: (err) => console.warn('Audit write failed:', err),
    },
  );

  const page = await listAudit(
    client,
    {
      tenantId: 'default',
      filter: { action: 'setting.update' },
      limit: 50,
    },
    { maxLimit: 200 },
  );

  const auditHandler = createAuditRoutes({
    client,
    authenticate,
    canRead: (actor) => actor.roles?.includes('admin') ?? false,
    basePath: '/api/audit',
    maxLimit: 200,
  });

  return { page, auditHandler };
}
```

Inside a transaction, use `createMutationAuditor`, not `writeAudit`. `writeAudit` never throws, so a failed audit insert is swallowed while PostgreSQL has already aborted the transaction, and the caller silently loses it. `createMutationAuditor` throws, so the transaction rolls back visibly.

`af-verify --strict-adapters` only applies to the adapters check: always combine it with `--checks adapters` (for example `af-verify --checks adapters --strict-adapters`).

### Settings and options with defaults

| Symbol | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `createDbAuditStore` | `target`, `backend`, `idFactory` | `idFactory: randomUUID` | Returns an `AuditStore` for `DbClient`, `TransactionClient`, or Drizzle handle; uses `withWriteLock` on SQLite and writes `ip`/`user_agent`/`detail_json` when `auditMigrations` is applied |
| `writeAudit` | `onAuditError`, `backend`, `idFactory`, `now` | `idFactory: randomUUID` | Best-effort wrapper over `writeMutationAudit`: redacts fields via `redactText` and never throws (`writeMutationAudit` / `createMutationAuditor` throw on error) |
| `listAudit` | `tenantId`, `filter` (`actor` (a string or a list of strings; an empty list matches nothing), `authMethod`, `resourceType`, `resourceId`, `action`, `ip`, `from`, `to`, `q`), `search`, `cursor`, `limit` | `tenantId: 'default'`, `limit: 50`, `maxLimit: 200` | Keyset pagination using `encodeCursor` / `decodeCursor`; `filter.ip` requires `auditMigrations`; `filter.q` is a text filter over `action`, `actor`, `resource_type`, `resource_id`, `summary` and `detail` (throws `TextFilterError` when too long or with too many words); `search` is ranked full-text search and cannot be combined with `filter.q` or `cursor` |
| `auditAppendOnly` | Migration | opt-in | Installs `BEFORE UPDATE` and `BEFORE DELETE` triggers on `audit_logs` |
| `redactText` | `text` | — | Strips credentials in URLs, labelled/JSON/header secrets, PEM blocks, bearer credentials, prefixed keys, and provider tokens (GitHub, Slack, GitLab, AWS, Google, npm, Hugging Face, Vault, OpenBao, JWT, `whsec_`, `af_live_`, `enc:v1`/`enc:v2`) (`redactSensitiveText` is an alias) |
| `createAuditRoutes` | `client`, `authenticate`, `canRead`, `basePath`, `maxLimit`, `backend`, `onError`, `service`, `actorIds` | `canRead`: `'admin'` role, `basePath: '/api/audit'`, `maxLimit: 200` | Returns `{ items, nextCursor }` with `Cache-Control: no-store`. Query: `actor` (one value; `actorIds(actor, tenantId)` may add more actor ids of the same tenant), `action`, `from`, `to`, `q`, `search`, `cursor`, `limit`. A bad `q` answers `400` `invalid_query`; `q` with `search`, or `search` with `cursor`, answers `400` `invalid_search`. When `service` is set, `<service>:admin` or `*` in `scopes`/`grants` may read the audit log |

`search` needs a full-text index on `audit_logs`, which core does not create. Add `fullTextMigrations({ table: 'audit_logs', idColumn: 'id', columns: ['action', 'actor', 'resource_type', 'resource_id', 'summary'] })` to the migrations. Without it `listAudit` throws `FullTextError`, and the route answers `503`. A search returns the best `limit` hits over the indexed columns, each with `rank`, `excerpt` and `parts`, and `nextCursor` is `null`: a search cannot be paged.

### What changes for users

- Secrets and `user:password` URLs in audit details are redacted before storage.
- Audit queries use opaque keyset cursors (`nextCursor`) instead of page offsets, preventing duplicates or gaps when new rows arrive.
- With `auditAppendOnly` applied, `UPDATE` and `DELETE` on `audit_logs` are rejected at the database level.

### How to go back

- Drop the `audit_logs_append_only_trg` (PostgreSQL) or `audit_logs_no_update` / `audit_logs_no_delete` (SQLite) triggers if a maintenance script must purge rows.

---

## 6. Text Filter, Full-text Search, and Settings Contract (`0.4.3`)

### `createTextFilter` (`core-911`)

`createTextFilter` from `@agent-fabric/core/db` turns an untrusted search string into a case-folded `WHERE` fragment with bound parameters for PostgreSQL or SQLite. It returns `null` for an empty query and throws `TextFilterError` when the query is too long (`maxChars`, default `256`) or has too many words (`maxWords`, default `20`).

```ts
import { createTextFilter } from '@agent-fabric/core/db';

const filter = createTextFilter({
  backend: 'postgres',
  columns: ['name', 'email'],
  query: 'ada lovelace',
  paramOffset: 1,
});
const where = filter ? `AND ${filter.sql}` : '';
const params = filter?.params ?? [];
```

### `fullTextMigrations` and `searchFullText` (`core-912`)

`fullTextMigrations({ table, idColumn, columns, language?, tokenizer?, replaces? })` returns migrations (add them to your `runAdvisoryMigrations` list) that index the columns: a `tsvector` index on PostgreSQL (`language`, default `'english'`) and FTS5 on SQLite (`tokenizer` is SQLite only; omitting it keeps the existing index, and changing it rebuilds the index). `replaces` (PostgreSQL only) adopts a hand-made index instead of duplicating it: `column` names an existing generated `tsvector` column whose generation expression matches what core creates for the given `columns` and `language`, renamed to `search_tsv` if needed (`FullTextError` if that column is not a generated `tsvector`, if its generation expression differs—including when it is already named `search_tsv`—or if `search_tsv` already exists beside another `column`); each name in `indexes` is renamed to the standard index name when its definition matches and dropped otherwise (`FullTextError` if any listed index is unique, primary, or backs a constraint). `searchFullText(client, { table, query, limit, where?, matchMode? })` returns `{ id, rank, excerpt, parts }` hits where `excerpt` is plain text without HTML marks and `parts` is `{ text, match }[]` cut at the matched terms; `where` takes a predicate string or `{ sql, params }`, for example for tenant isolation, and `matchMode` is `'any' | 'all'` (default `'all'`; PostgreSQL `'any'` reads plain words, and with `pg_trgm`, fuzzy matches can appear even in `'all'` mode).

```ts
import { fullTextMigrations, searchFullText } from '@agent-fabric/core/db';

export const noteSearchMigrations = fullTextMigrations({
  table: 'notes',
  idColumn: 'id',
  columns: ['title', 'body'],
});

export type NoteSearch = typeof searchFullText;
```

### `coreEnv`, `defineServiceEnv`, `envExample` (`core-921`)

`coreEnv` (from `@agent-fabric/core/contract`) lists every setting of core and models with type, default, secret flag and description; the full table is generated in [CONTRACT.md](../CONTRACT.md). `defineServiceEnv` adds a service's own settings in the same form, reads them with typed values, and warns about unknown names with the service prefix. `envExample` writes `.env.example` and the README settings table from both.

```ts
import { defineServiceEnv, envExample } from '@agent-fabric/core/contract';

const env = defineServiceEnv('af-notes', {
  AF_NOTES_PAGE_SIZE: { type: 'int', default: 20, secret: false, description: 'Notes per page' },
});

const example = envExample(env, { core: ['DATA_DIR'] });
console.log(example.dotenv, example.markdown);
```

### How to go back

- Keep your own `LIKE` filters, FTS tables and `process.env` reads; none of the three is required.
