import { sql } from 'drizzle-orm';
import {
  boolean,
  customType,
  integer as pgInteger,
  jsonb,
  pgTable,
  real as pgReal,
  serial,
  text as pgText,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { col, defineTable } from '../../src/db/index.js';

export interface Meta {
  tags?: string[];
}
export type NoteId = string & { readonly brand: 'NoteId' };

const epoch = new Date(0);

export const defined = defineTable('notes', {
  id: col.uuid('id').$type<NoteId>().primaryKey(),
  body: col.text('body').notNull(),
  slug: col.text('slug').unique('notes_slug_key'),
  rank: col.integer('rank').notNull().default(7),
  score: col.real('score'),
  done: col.boolean('done').notNull().default(false),
  meta: col.json<Meta>('meta').notNull().default({}),
  extra: col.json<string[]>('extra'),
  token: col.text('token').notNull().$defaultFn(() => 'generated'),
  touched: col.integer('touched').$onUpdateFn(() => 1),
  at: col.timestamp('created_at').notNull(),
  seen: col
    .timestamp('seen_at')
    .pg((b) => b.defaultNow())
    .sqlite((b) => b.default(epoch)),
  stamp: col
    .text('stamp')
    .notNull()
    .pg((b) => b.default(sql`'pg'`)),
});

export const handPg = pgTable('notes', {
  id: uuid('id').$type<NoteId>().primaryKey(),
  body: pgText('body').notNull(),
  slug: pgText('slug').unique('notes_slug_key'),
  rank: pgInteger('rank').notNull().default(7),
  score: pgReal('score'),
  done: boolean('done').notNull().default(false),
  meta: jsonb('meta').$type<Meta>().notNull().default({}),
  extra: jsonb('extra').$type<string[]>(),
  token: pgText('token').notNull().$defaultFn(() => 'generated'),
  touched: pgInteger('touched').$onUpdateFn(() => 1),
  at: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  seen: timestamp('seen_at', { withTimezone: true, mode: 'date' }).defaultNow(),
  stamp: pgText('stamp').notNull().default(sql`'pg'`),
});

export const handSqlite = sqliteTable('notes', {
  id: text('id').$type<NoteId>().primaryKey(),
  body: text('body').notNull(),
  slug: text('slug').unique('notes_slug_key'),
  rank: integer('rank').notNull().default(7),
  score: real('score'),
  done: integer('done', { mode: 'boolean' }).notNull().default(false),
  meta: text('meta', { mode: 'json' }).$type<Meta>().notNull().default({}),
  extra: text('extra', { mode: 'json' }).$type<string[]>(),
  token: text('token').notNull().$defaultFn(() => 'generated'),
  touched: integer('touched').$onUpdateFn(() => 1),
  at: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  seen: integer('seen_at', { mode: 'timestamp_ms' }).default(epoch),
  stamp: text('stamp').notNull(),
});

/** Integer-backed primary keys are optional on SQLite insert, unlike text ones. */
export const definedKeys = {
  integer: defineTable('k_integer', { k: col.integer('k').primaryKey() }),
  boolean: defineTable('k_boolean', { k: col.boolean('k').primaryKey() }),
  timestamp: defineTable('k_timestamp', { k: col.timestamp('k').primaryKey() }),
  text: defineTable('k_text', { k: col.text('k').primaryKey() }),
};
export const handPgKeys = {
  integer: pgTable('k_integer', { k: pgInteger('k').primaryKey() }),
  boolean: pgTable('k_boolean', { k: boolean('k').primaryKey() }),
  timestamp: pgTable('k_timestamp', {
    k: timestamp('k', { withTimezone: true, mode: 'date' }).primaryKey(),
  }),
  text: pgTable('k_text', { k: pgText('k').primaryKey() }),
};
export const handSqliteKeys = {
  integer: sqliteTable('k_integer', { k: integer('k').primaryKey() }),
  boolean: sqliteTable('k_boolean', { k: integer('k', { mode: 'boolean' }).primaryKey() }),
  timestamp: sqliteTable('k_timestamp', { k: integer('k', { mode: 'timestamp_ms' }).primaryKey() }),
  text: sqliteTable('k_text', { k: text('k').primaryKey() }),
};

const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

export const perDefined = defineTable('per_items', {
  id: col.per({
    pg: () => serial('id').primaryKey(),
    sqlite: () => integer('id').primaryKey({ autoIncrement: true }),
  }),
  tsv: col.per({
    pg: () => tsvector('tsv'),
    sqlite: () => text('tsv'),
  }),
  tags: col
    .per({
      pg: () => pgText('tags').array(),
      sqlite: () => text('tags', { mode: 'json' }).$type<string[]>(),
    })
    .notNull()
    .default([]),
  isoAt: col
    .per({
      pg: () => timestamp('iso_at', { withTimezone: true, mode: 'date' }),
      sqlite: () => text('iso_at'),
    })
    .notNull(),
  status: col
    .per({
      pg: () => pgText('status', { enum: ['draft', 'live'] }),
      sqlite: () => text('status', { enum: ['draft', 'live'] }),
    })
    .notNull()
    .default('draft'),
});

export const handPerPg = pgTable('per_items', {
  id: serial('id').primaryKey(),
  tsv: tsvector('tsv'),
  tags: pgText('tags').array().notNull().default([]),
  isoAt: timestamp('iso_at', { withTimezone: true, mode: 'date' }).notNull(),
  status: pgText('status', { enum: ['draft', 'live'] })
    .notNull()
    .default('draft'),
});

export const handPerSqlite = sqliteTable('per_items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tsv: text('tsv'),
  tags: text('tags', { mode: 'json' }).$type<string[]>().notNull().default([]),
  isoAt: text('iso_at').notNull(),
  status: text('status', { enum: ['draft', 'live'] })
    .notNull()
    .default('draft'),
});
