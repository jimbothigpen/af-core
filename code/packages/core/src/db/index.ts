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
  apiKeysMigrations,
  auditMigrations,
  coreMigrations,
  pendingMigrations,
  runAdvisoryMigrations,
  usersMigrations,
  type Migration,
  type MigrationResult,
  type RunMigrationsOptions,
} from './migrate.js';

export {
  TableShapeError,
  checkTableShape,
  type CoreTableName,
  type TableShapeCheckResult,
} from './tableShape.js';

export {
  apiKeysExtended as apiKeysExtendedPg,
  auditLogsExtended as auditLogsExtendedPg,
  corePgTables,
  usersExtended as usersExtendedPg,
  type CorePgTables,
} from './schema.pg.js';
export {
  apiKeysExtended as apiKeysExtendedSqlite,
  auditLogsExtended as auditLogsExtendedSqlite,
  coreSqliteTables,
  usersExtended as usersExtendedSqlite,
  type CoreSqliteTables,
} from './schema.sqlite.js';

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
  DEFAULT_AUDIT_LIST_LIMIT,
  MAX_AUDIT_LIST_LIMIT,
  auditAppendOnly,
  buildAuditLogRow,
  createAuditWriter,
  createDbAuditStore,
  createInMemoryAuditStore,
  createMutationAuditor,
  listAudit,
  writeAudit,
  writeAuditLog,
  writeMutationAudit,
  type AuditEntryInput,
  type AuditListFilter,
  type AuditLogRecord,
  type AuditLogRow,
  type AuditStore,
  type DbAuditStoreOptions,
  type DbAuditTarget,
  type DrizzleAuditDb,
  type ListAuditOptions,
  type ListAuditParams,
  type ListAuditResult,
  type MutationAuditActor,
  type MutationAuditInput,
  type MutationAuditOptions,
  type MutationAuditTarget,
  type WriteAuditLogOptions,
  type WriteAuditOptions,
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
