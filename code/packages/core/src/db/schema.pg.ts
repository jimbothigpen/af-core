import { bigint, boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/**
 * PostgreSQL flavour of the shared core tables. Kept intentionally close to the
 * SQLite schema so services can switch backends without changing queries.
 */

export const appConfig = pgTable('app_config', {
  key: text('key').notNull(),
  value: text('value').notNull(),
  isSecret: boolean('is_secret').notNull().default(false),
  tenantId: text('tenant_id').notNull().default('default'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.tenantId, table.key] })]);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email'),
    username: text('username'),
    displayName: text('display_name'),
    passwordHash: text('password_hash'),
    issuer: text('issuer'),
    oidcSubject: text('oidc_subject'),
    groups: jsonb('groups').$type<string[]>().notNull().default([]),
    sessionVersion: integer('session_version').notNull().default(1),
    preferences: jsonb('preferences').$type<Record<string, unknown>>().notNull().default({}),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    role: text('role').notNull().default('user'),
    isActive: boolean('is_active').notNull().default(true),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('users_tenant_id_email_key').on(table.tenantId, table.email),
    // NULLs are distinct on both backends: rows without a full identity are not compared.
    uniqueIndex('users_issuer_oidc_subject_key').on(table.issuer, table.oidcSubject),
  ],
);

/** Same table: core has one form of it. */
export const usersExtended = users;

export const userSessions = pgTable(
  'user_sessions',
  {
    id: text('id').primaryKey(),
    subject: text('subject').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    data: jsonb('data').$type<unknown>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('user_sessions_user_id_idx').on(table.userId), index('user_sessions_subject_tenant_id_idx').on(table.subject, table.tenantId)],
);

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    keyHash: text('key_hash').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    rateLimitRpm: integer('rate_limit_rpm'),
    scopes: jsonb('scopes').$type<string[]>().notNull().default([]),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdBy: text('created_by'),
    hashKind: text('hash_kind'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('api_keys_key_hash_key').on(table.keyHash), index('api_keys_key_prefix_idx').on(table.keyPrefix)],
);

/** Same table: core has one form of it. */
export const apiKeysExtended = apiKeys;

/** Without the shared columns, for a table that does not have them yet. */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actor: text('actor'),
    authMethod: text('auth_method'),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    action: text('action').notNull(),
    summary: text('summary'),
    detail: text('detail'),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('audit_logs_created_at_idx').on(table.createdAt)],
);

export const auditLogsExtended = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actor: text('actor'),
    authMethod: text('auth_method'),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    action: text('action').notNull(),
    summary: text('summary'),
    detail: text('detail'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    detailData: jsonb('detail_data').$type<unknown>(),
    tenantId: text('tenant_id').notNull().default('default'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('audit_logs_created_at_idx').on(table.createdAt)],
);

export const localUsers = pgTable(
  'local_users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: text('tenant_id').notNull().default('default'),
    username: text('username').notNull(),
    email: text('email'),
    displayName: text('display_name'),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull().default('user'),
    isActive: boolean('is_active').notNull().default(true),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
    sessionVersion: integer('session_version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('local_users_tenant_id_username_key').on(table.tenantId, table.username),
    index('local_users_tenant_id_idx').on(table.tenantId),
  ],
);

export const afEvents = pgTable(
  'af_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    eventId: uuid('event_id').notNull(),
    tenantId: text('tenant_id').notNull().default('default'),
    name: text('name').notNull(),
    subject: text('subject'),
    data: jsonb('data').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('af_events_event_id_key').on(table.eventId),
    index('af_events_tenant_id_name_id_idx').on(table.tenantId, table.name, table.id),
  ],
);

export const afEventMarks = pgTable(
  'af_event_marks',
  {
    tenantId: text('tenant_id').notNull().default('default'),
    name: text('name').notNull(),
    prunedThroughId: bigint('pruned_through_id', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.name] })],
);

export const afEventWebhooks = pgTable(
  'af_event_webhooks',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull().default('default'),
    subject: text('subject'),
    keyId: text('key_id'),
    principal: text('principal').notNull(),
    name: text('name').notNull(),
    arguments: jsonb('arguments').notNull(),
    url: text('url').notNull(),
    secretKey: text('secret_key').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('af_event_webhooks_name_idx').on(table.name),
    index('af_event_webhooks_expires_at_idx').on(table.expiresAt),
  ],
);

export const afEventCursors = pgTable(
  'af_event_cursors',
  {
    tenantId: text('tenant_id').notNull().default('default'),
    name: text('name').notNull(),
    cursor: text('cursor'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.name] })],
);

export const afAgentDecisions = pgTable(
  'af_agent_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: text('tenant_id').notNull().default('default'),
    agent: text('agent').notNull(),
    version: integer('version').notNull(),
    subject: text('subject').notNull(),
    input: text('input').notNull(),
    proposal: jsonb('proposal').$type<unknown>(),
    status: text('status').notNull().default('pending'),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('af_agent_decisions_tenant_id_created_at_idx').on(table.tenantId, table.createdAt),
    index('af_agent_decisions_agent_created_at_idx').on(table.agent, table.createdAt),
    index('af_agent_decisions_expires_at_idx').on(table.expiresAt),
  ],
);

export const corePgTables = {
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
  afAgentDecisions,
} as const;

export type CorePgTables = typeof corePgTables;
