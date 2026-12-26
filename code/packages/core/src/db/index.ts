export {
  createDbClient,
  pgSchema,
  resolveBackend,
  resolveSqlitePath,
  sqliteSchema,
  type CreateDbClientOptions,
  type DbBackend,
  type DbClient,
  type PgDbClient,
  type SqliteDbClient,
} from './client.js';

export {
  coreMigrations,
  pendingMigrations,
  runAdvisoryMigrations,
  type Migration,
  type MigrationResult,
  type RunMigrationsOptions,
} from './migrate.js';

export { corePgTables, type CorePgTables } from './schema.pg.js';
export { coreSqliteTables, type CoreSqliteTables } from './schema.sqlite.js';

export {
  HaTopologyError,
  assertHaTopology,
  resolveHaTopology,
  type AssertHaTopologyInput,
  type CacheBackend,
  type HaTopology,
} from './topology.js';

export {
  DEFAULT_TENANT_ID,
  resolveTenantId,
  setLocalTenant,
  withTenant,
  type PgQueryExecutor,
  type TenantActor,
  type TenantScope,
} from './tenant.js';

export {
  buildAuditLogRow,
  createAuditWriter,
  createDbAuditStore,
  createInMemoryAuditStore,
  createMutationAuditor,
  writeAuditLog,
  writeMutationAudit,
  type AuditEntryInput,
  type AuditLogRow,
  type AuditStore,
  type DbAuditStoreOptions,
  type DbAuditTarget,
  type DrizzleAuditDb,
  type MutationAuditActor,
  type MutationAuditInput,
  type MutationAuditOptions,
  type MutationAuditTarget,
  type WriteAuditLogOptions,
} from './audit.js';

export {
  withTransaction,
  type IsolationLevel,
  type PgTransactionClient,
  type SqliteTransactionClient,
  type TransactionClient,
  type TransactionClientFor,
  type WithTransactionOptions,
} from './transaction.js';

export {
  InvalidCursorError,
  decodeCursor,
  encodeCursor,
  type CursorInput,
  type PageCursor,
} from './cursor.js';

export {
  booleanToInt,
  convertTable,
  intToBoolean,
  isoTextToTimestamp,
  revertTable,
  toBoolean,
  toJsonText,
  uuidToText,
  type ColumnMapper,
  type ConvertTableOptions,
  type ConvertTableResult,
  type CoreTableName,
  type RevertTableOptions,
  type RevertTableResult,
} from './convertTable.js';
