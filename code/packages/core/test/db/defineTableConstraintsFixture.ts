import { desc, sql } from 'drizzle-orm';
import {
  check as pgCheck,
  foreignKey as pgForeignKey,
  index as pgIndex,
  integer as pgInteger,
  pgTable,
  type AnyPgColumn,
  primaryKey as pgPrimaryKey,
  text as pgText,
  unique as pgUnique,
  uniqueIndex as pgUniqueIndex,
} from 'drizzle-orm/pg-core';
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import { col, defineTable } from '../../src/db/index.js';

export const folders = defineTable(
  'folders',
  {
    tenantId: col.text('tenant_id').notNull(),
    id: col.text('id').notNull(),
    parentId: col.text('parent_id'),
  },
  {
    primaryKey: { name: 'folders_pk', columns: ['tenantId', 'id'] },
  },
);

const noteColumns = {
  tenantId: col.text('tenant_id').notNull(),
  id: col.text('id').notNull(),
  folderId: col.text('folder_id'),
  slug: col.text('slug').notNull(),
  rank: col.integer('rank').notNull().default(0),
  at: col.integer('at').notNull(),
};

export const notes = defineTable('notes', noteColumns, {
  indexes: [
    { name: 'notes_tenant_at_idx', on: ['tenantId', 'at'] },
    { name: 'notes_slug_live_key', on: ['slug'], unique: true, where: (t) => sql`${t.rank} >= 0` },
  ],
  uniques: [{ name: 'notes_tenant_slug_key', columns: ['tenantId', 'slug'] }],
  primaryKey: { name: 'notes_pk', columns: ['tenantId', 'id'] },
  foreignKeys: [
    {
      name: 'notes_folder_fk',
      columns: ['tenantId', 'folderId'],
      references: {
        pg: () => [folders.pg.tenantId, folders.pg.id],
        sqlite: () => [folders.sqlite.tenantId, folders.sqlite.id],
      },
      onDelete: 'cascade',
      onUpdate: 'restrict',
    },
  ],
  checks: [{ name: 'notes_rank_check', sql: (t) => sql`${t.rank} < 1000` }],
  pg: (t) => [
    pgIndex('notes_slug_hash_idx').using('hash', t.slug),
    pgIndex('notes_at_desc_idx').on(t.tenantId, t.at.desc()),
    pgUnique().on(t.tenantId, t.at),
  ],
  sqlite: (t) => [index('notes_at_desc_idx').on(t.tenantId, desc(t.at)), unique().on(t.tenantId, t.at)],
});

export const handPgNotes = pgTable(
  'notes',
  {
    tenantId: pgText('tenant_id').notNull(),
    id: pgText('id').notNull(),
    folderId: pgText('folder_id'),
    slug: pgText('slug').notNull(),
    rank: pgInteger('rank').notNull().default(0),
    at: pgInteger('at').notNull(),
  },
  (t) => [
    pgIndex('notes_tenant_at_idx').on(t.tenantId, t.at),
    pgUniqueIndex('notes_slug_live_key').on(t.slug).where(sql`${t.rank} >= 0`),
    pgUnique('notes_tenant_slug_key').on(t.tenantId, t.slug),
    pgPrimaryKey({ name: 'notes_pk', columns: [t.tenantId, t.id] }),
    pgForeignKey({
      name: 'notes_folder_fk',
      columns: [t.tenantId, t.folderId],
      foreignColumns: [folders.pg.tenantId, folders.pg.id],
    })
      .onDelete('cascade')
      .onUpdate('restrict'),
    pgCheck('notes_rank_check', sql`${t.rank} < 1000`),
    pgIndex('notes_slug_hash_idx').using('hash', t.slug),
    pgIndex('notes_at_desc_idx').on(t.tenantId, t.at.desc()),
    pgUnique().on(t.tenantId, t.at),
  ],
);

export const handSqliteNotes = sqliteTable(
  'notes',
  {
    tenantId: text('tenant_id').notNull(),
    id: text('id').notNull(),
    folderId: text('folder_id'),
    slug: text('slug').notNull(),
    rank: integer('rank').notNull().default(0),
    at: integer('at').notNull(),
  },
  (t) => [
    index('notes_tenant_at_idx').on(t.tenantId, t.at),
    uniqueIndex('notes_slug_live_key').on(t.slug).where(sql`${t.rank} >= 0`),
    unique('notes_tenant_slug_key').on(t.tenantId, t.slug),
    primaryKey({ name: 'notes_pk', columns: [t.tenantId, t.id] }),
    foreignKey({
      name: 'notes_folder_fk',
      columns: [t.tenantId, t.folderId],
      foreignColumns: [folders.sqlite.tenantId, folders.sqlite.id],
    })
      .onDelete('cascade')
      .onUpdate('restrict'),
    check('notes_rank_check', sql`${t.rank} < 1000`),
    index('notes_at_desc_idx').on(t.tenantId, desc(t.at)),
    unique().on(t.tenantId, t.at),
  ],
);

/** A table referring to itself: the references are read only after it exists. */
export const tree = defineTable(
  'tree',
  { id: col.text('id').primaryKey(), parentId: col.text('parent_id') },
  {
    foreignKeys: [
      {
        name: 'tree_parent_fk',
        columns: ['parentId'],
        references: {
          pg: (): [AnyPgColumn] => [tree.pg.id],
          sqlite: (): [AnySQLiteColumn] => [tree.sqlite.id],
        },
      },
    ],
  },
);
