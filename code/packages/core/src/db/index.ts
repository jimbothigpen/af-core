export {
  assertProductionDatabase,
  borrowDbClient,
  createDbClient,
  createDbSingleton,
  findSslAddressParams,
  pgSchema,
  resolveBackend,
  resolveSqlitePath,
  sqliteSchema,
  type CreateDbClientOptions,
  type CreateDbSingletonOptions,
  type DbSingleton,
  type DbBackend,
  type DbClient,
  type NoServiceSchema,
  type PgDbClient,
  type ServiceSchema,
  type SqliteDbClient,
} from './client.js';

export {
  agentDecisionsMigrations,
  apiKeysMigrations,
  auditMigrations,
  coreMigrations,
  eventMigrations,
  eventWebhookMigrations,
  localUsersMigrations,
  idempotencyMigrations,
  MigrationError,
  pendingMigrations,
  runAdvisoryMigrations,
  withMigrationLock,
  sessionMigrations,
  settingsMigrations,
  usersMigrations,
  type Migration,
  type MigrationResult,
  type RunMigrationsOptions,
} from './migrate.js';

export {
  TableShapeError,
  checkTableShape,
  type TableShapeCheckResult,
} from './tableShape.js';
export { MigrationValueError, type MigrationMisfit, type MigrationMisfitRow } from './normalize.js';
export { mcpServersMigrations } from './mcpServers.js';
export {
  col,
  defineTable,
  type DefinedTable,
  type DualColumn,
  type DualColumns,
  type DualTableExtras,
} from './defineTable.js';

export { compareTables } from './compareTables.js';

export {
  afAgentDecisions as afAgentDecisionsPg,
  afEventMarks as afEventMarksPg,
  afEvents as afEventsPg,
  apiKeysExtended as apiKeysExtendedPg,
  auditLogsExtended as auditLogsExtendedPg,
  corePgTables,
  usersExtended as usersExtendedPg,
  type CorePgTables,
} from './schema.pg.js';
export {
  afAgentDecisions as afAgentDecisionsSqlite,
  afEventMarks as afEventMarksSqlite,
  afEvents as afEventsSqlite,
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
  buildAuditRow,
  createAuditRecorder,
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
  type AuditRecorderOptions,
  type AuditExtraColumns,
  type AuditStore,
  type BuiltAuditRow,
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
  KeyedWriteLockTimeoutError,
  acquireAdvisoryLock,
  withAdvisoryLock,
  withKeyedWriteLock,
  withTransaction,
  withWriteLock,
  type IsolationLevel,
  type KeyedWriteLockOptions,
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

export {
  DEFAULT_EVENT_READ_LIMIT,
  DEFAULT_EVENT_RETENTION_DAYS,
  EVENT_PRUNE_BATCH_SIZE,
  EVENT_PRUNE_INTERVAL_MS,
  EventCursorError,
  EventDataTooLargeError,
  MAX_EVENT_DATA_BYTES,
  MAX_EVENT_READ_LIMIT,
  createEventLog,
  toCheck,
  type AppendEventInput,
  type AppendEventOptions,
  type CreateEventLogOptions,
  type EventCheckContext,
  type EventCheckEvent,
  type EventCheckResult,
  type EventLog,
  type EventLogEntry,
  type PruneEventsResult,
  type ReadEventsInput,
  type ReadEventsResult,
  type ToCheckOptions,
} from './eventLog.js';

export {
  DEFAULT_TEXT_FILTER_MAX_CHARS,
  DEFAULT_TEXT_FILTER_MAX_WORDS,
  TextFilterError,
  createTextFilter,
  foldCase,
  foldReplacements,
  type CreateTextFilterOptions,
  type TextFilterResult,
} from './textSearch.js';

export {
  FullTextError,
  fullTextMigrations,
  searchFullText,
  type FullTextExcerptPart,
  type FullTextMigrationsOptions,
  type FullTextSearchHit,
  type FullTextWhereClause,
  type SearchFullTextOptions,
} from './fullText.js';

export {
  NormalizeColumnsError,
  normalizeColumns,
  type NormalizeColumnSpec,
  type NormalizeColumnTarget,
  type NormalizeColumnsOptions,
  type NormalizeColumnsResult,
} from './normalizeColumns.js';

export { redactDbError, sanitizeDbError, type SanitizedDbError } from './errors.js';

export {
  checkDeclaredTable,
  type DeclaredTable,
  type DeclaredTableCheckResult,
} from './checkDeclaredTable.js';
