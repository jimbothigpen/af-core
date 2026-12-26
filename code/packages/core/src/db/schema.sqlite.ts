import { primaryKey, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * SQLite flavour of the shared core tables (standalone self-host fallback).
 * Timestamps are stored as Unix epoch milliseconds.
 */

const nowMs = () => new Date();

export const appConfig = sqliteTable('app_config', {
  key: text('key').notNull(),
  value: text('value').notNull(),
  isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
  tenantId: text('tenant_id').notNull().default('default'),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
}, (table) => [primaryKey({ columns: [table.tenantId, table.key] })]);

export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    username: text('username'),
    displayName: text('display_name'),
    passwordHash: text('password_hash'),
    role: text('role').notNull().default('user'),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [uniqueIndex('users_email_key').on(table.email)],
);

export const usersExtended = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    email: text('email'),
    username: text('username'),
    displayName: text('display_name'),
    passwordHash: text('password_hash'),
    issuer: text('issuer'),
    oidcSubject: text('oidc_subject'),
    groups: text('groups').notNull().default('[]'),
    sessionVersion: integer('session_version').notNull().default(1),
    preferences: text('preferences').notNull().default('{}'),
    lastLoginAt: integer('last_login_at', { mode: 'timestamp_ms' }),
    role: text('role').notNull().default('user'),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [uniqueIndex('users_tenant_email_key').on(table.tenantId, table.email)],
);

export const userSessions = sqliteTable(
  'user_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    data: text('data'),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [index('user_sessions_user_id_idx').on(table.userId)],
);

export const apiKeys = sqliteTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    keyHash: text('key_hash').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    rateLimitRpm: integer('rate_limit_rpm'),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [uniqueIndex('api_keys_key_hash_key').on(table.keyHash), index('api_keys_prefix_idx').on(table.keyPrefix)],
);

export const apiKeysExtended = sqliteTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    keyHash: text('key_hash').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    rateLimitRpm: integer('rate_limit_rpm'),
    scopes: text('scopes').notNull().default('[]'),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    createdBy: text('created_by'),
    hashKind: text('hash_kind'),
    lastUsedAt: integer('last_used_at', { mode: 'timestamp_ms' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [uniqueIndex('api_keys_key_hash_key').on(table.keyHash), index('api_keys_prefix_idx').on(table.keyPrefix)],
);

export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    actor: text('actor'),
    authMethod: text('auth_method'),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    action: text('action').notNull(),
    summary: text('summary'),
    detail: text('detail'),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [index('audit_logs_created_at_idx').on(table.createdAt)],
);

export const auditLogsExtended = sqliteTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    actor: text('actor'),
    authMethod: text('auth_method'),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    action: text('action').notNull(),
    summary: text('summary'),
    detail: text('detail'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    detailJson: text('detail_json'),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [index('audit_logs_created_at_idx').on(table.createdAt)],
);

export const localUsers = sqliteTable(
  'local_users',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull().default('default'),
    username: text('username').notNull(),
    email: text('email'),
    displayName: text('display_name'),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull().default('user'),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    passwordChangedAt: integer('password_changed_at', { mode: 'timestamp_ms' }),
    sessionVersion: integer('session_version').notNull().default(1),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [
    uniqueIndex('local_users_tenant_username_key').on(table.tenantId, table.username),
    index('local_users_tenant_idx').on(table.tenantId),
  ],
);

export const afEvents = sqliteTable(
  'af_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    eventId: text('event_id').notNull(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    subject: text('subject'),
    data: text('data').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [
    uniqueIndex('af_events_event_id_key').on(table.eventId),
    index('af_events_tenant_name_id_idx').on(table.tenantId, table.name, table.id),
  ],
);

export const afEventMarks = sqliteTable(
  'af_event_marks',
  {
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    prunedThroughId: integer('pruned_through_id').notNull(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.name] })],
);

export const afEventWebhooks = sqliteTable(
  'af_event_webhooks',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull().default('default'),
    subject: text('subject'),
    keyId: text('key_id'),
    principal: text('principal').notNull(),
    name: text('name').notNull(),
    arguments: text('arguments').notNull(),
    url: text('url').notNull(),
    secretKey: text('secret_key').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [
    index('af_event_webhooks_name_idx').on(table.name),
    index('af_event_webhooks_expires_at_idx').on(table.expiresAt),
  ],
);

export const afEventCursors = sqliteTable(
  'af_event_cursors',
  {
    tenantId: text('tenant_id').notNull().default('default'),
    name: text('name').notNull(),
    cursor: text('cursor'),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(nowMs),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.name] })],
);

export const coreSqliteTables = {
  appConfig,
  users,
  usersExtended,
  localUsers,
  userSessions,
  apiKeys,
  apiKeysExtended,
  auditLogs,
  auditLogsExtended,
  afEvents,
  afEventMarks,
  afEventWebhooks,
  afEventCursors,
} as const;

export type CoreSqliteTables = typeof coreSqliteTables;
