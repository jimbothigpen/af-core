# Adoption Guide: Declare a Table Once (`defineTable`)

`defineTable` from `@agent-fabric/core/db` takes one declaration and returns an ordinary drizzle table for PostgreSQL (`.pg`) and one for SQLite (`.sqlite`). This page shows how to move a hand-written pair of tables to it.

It only builds drizzle objects: it runs no DDL and converts no data. Your migrations stay as they are. Every table, column, constraint and index name is yours. For the naming and column rules see [database conventions](./database.md).

## Old pattern

The same table written twice, with `pgTable` in one file and `sqliteTable` in another (or both in one file), kept in step by hand.

## Replacement

```ts
import { col, defineTable } from '@agent-fabric/core/db';

interface NoteMeta {
  tags?: string[];
}

export const notes = defineTable('notes', {
  id: col
    .uuid('id')
    .primaryKey()
    .pg((b) => b.defaultRandom()),
  tenantId: col.text('tenant_id').notNull().default('default'),
  title: col.text('title').notNull(),
  slug: col.text('slug').unique('notes_slug_key'),
  rank: col.integer('rank').notNull().default(0),
  score: col.real('score'),
  isPublic: col.boolean('is_public').notNull().default(false),
  metadata: col.json<NoteMeta>('metadata').notNull().default({}),
  createdAt: col
    .timestamp('created_at')
    .notNull()
    .pg((b) => b.defaultNow())
    .sqlite((b) => b.$defaultFn(() => new Date())),
  updatedAt: col
    .timestamp('updated_at')
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdateFn(() => new Date()),
  status: col.text('status').notNull().default('draft'),
});

// Use these where you used the hand-written tables.
export const notesPg = notes.pg;
export const notesSqlite = notes.sqlite;
```

## Column kinds and their storage

| Kind | PostgreSQL | SQLite |
| --- | --- | --- |
| `col.uuid(name)` | `uuid` | `text` |
| `col.text(name)` | `text` | `text` |
| `col.integer(name)` | `integer` | `integer` |
| `col.real(name)` | `real` | `real` |
| `col.boolean(name)` | `boolean` | `integer`, boolean mode |
| `col.timestamp(name)` | `timestamp with time zone` | `integer`, milliseconds (both read as `Date`) |
| `col.json<T>(name)` | `jsonb` | `text`, JSON mode (both typed `T`) |
| `col.per({ pg, sqlite })` | what `pg()` builds | what `sqlite()` builds |

A column is nullable and has no default, key or constraint unless you add one. A kind adds no `CHECK`, also not for a boolean on SQLite: declare it in the third argument.

## Modifiers

Every modifier returns a new column.

| Modifier | Applies to |
| --- | --- |
| `.notNull()` | both |
| `.default(value)` | both; the value must be accepted by both sides |
| `.$type<T>()` | both (types only) |
| `.$defaultFn(fn)`, `.$onUpdateFn(fn)` | both |
| `.primaryKey()` | both |
| `.unique(name)` | both; the name is required |
| `.pg((builder) => ...)` | the PostgreSQL drizzle builder only |
| `.sqlite((builder) => ...)` | the SQLite drizzle builder only |

Use `.pg` and `.sqlite` for anything else a drizzle builder offers (`defaultNow()`, `defaultRandom()`, an SQL default) and for values that differ between the two.

## `col.per`: columns that differ between the dialects

Give one drizzle builder factory for each side. Each factory is called once for every table the column is used in.

```ts
import { integer as pgInteger, serial, text as pgText } from 'drizzle-orm/pg-core';
import { integer, text } from 'drizzle-orm/sqlite-core';
import { col, defineTable } from '@agent-fabric/core/db';

export const items = defineTable('items', {
  id: col.per({
    pg: () => serial('id').primaryKey(),
    sqlite: () => integer('id').primaryKey({ autoIncrement: true }),
  }),
  tags: col
    .per({
      pg: () => pgText('tags').array(),
      sqlite: () => text('tags', { mode: 'json' }).$type<string[]>(),
    })
    .notNull()
    .default([]),
  size: col.per({
    pg: () => pgInteger('size'),
    sqlite: () => integer('size'),
  }),
});
```

## Constraints and indexes (the third argument)

| Key | Entry |
| --- | --- |
| `indexes` | `{ name, on, unique?, where? }`; `where` makes the index partial |
| `uniques` | `{ name, columns }` |
| `primaryKey` | `{ name, columns }` (one object, for a combined key) |
| `foreignKeys` | `{ name, columns, references: { pg, sqlite }, onDelete?, onUpdate? }` |
| `checks` | `{ name, sql }` |
| `pg` | `(t) => [...]`: more drizzle `pg-core` extras, PostgreSQL only |
| `sqlite` | `(t) => [...]`: more drizzle `sqlite-core` extras, SQLite only |

`on` and `columns` take the **property keys** of the columns (`tenantId`), not the database names (`tenant_id`), and at least one. `where` and `sql` receive the columns under the same keys. `onDelete` and `onUpdate` are `'cascade'`, `'restrict'`, `'no action'`, `'set null'` or `'set default'`. Sort order, index method and the like go in `pg` and `sqlite`.

A table that refers to itself needs an annotated return type on both `references` functions, as with drizzle:

```ts
import { desc, sql } from 'drizzle-orm';
import { index as pgIndex, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { index, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { col, defineTable } from '@agent-fabric/core/db';

export const folders = defineTable(
  'folders',
  {
    id: col.text('id').notNull(),
    tenantId: col.text('tenant_id').notNull(),
    parentId: col.text('parent_id'),
    name: col.text('name').notNull(),
    rank: col.integer('rank').notNull().default(0),
  },
  {
    primaryKey: { name: 'folders_pk', columns: ['tenantId', 'id'] },
    uniques: [{ name: 'folders_tenant_id_name_key', columns: ['tenantId', 'name'] }],
    indexes: [
      {
        name: 'folders_tenant_id_parent_id_idx',
        on: ['tenantId', 'parentId'],
        where: (t) => sql`${t.parentId} IS NOT NULL`,
      },
    ],
    foreignKeys: [
      {
        name: 'folders_parent_fk',
        columns: ['tenantId', 'parentId'],
        references: {
          pg: (): [AnyPgColumn, AnyPgColumn] => [folders.pg.tenantId, folders.pg.id],
          sqlite: (): [AnySQLiteColumn, AnySQLiteColumn] => [
            folders.sqlite.tenantId,
            folders.sqlite.id,
          ],
        },
        onDelete: 'cascade',
      },
    ],
    checks: [{ name: 'folders_rank_check', sql: (t) => sql`${t.rank} >= 0` }],
    pg: (t) => [pgIndex('folders_rank_idx').on(t.rank.desc())],
    sqlite: (t) => [index('folders_rank_idx').on(desc(t.rank))],
  },
);
```

The kinds have no `.references()` modifier, and `.unique` needs a name. Where a hand-written column uses `.references()` or `.unique()`, declare the key in `foreignKeys` or call `.unique(name)`, with the name drizzle gave it (by default `<table>_<column>_<target table>_<target column>_fk` and `<table>_<column>_unique`).

## Move a hand-written pair

Do the steps in this order.

### 1. Declare next to the old files

Add the `defineTable` declaration in a new file. Keep the hand-written files, and keep the service using them for now.

### 2. Compare with the hand-written tables (required, as a test)

`compareTables(declared, handWritten)` must return `[]`. It returns one line for each difference between the drizzle definitions of both dialects: table, columns and their property keys, indexes, constraints and policies. Declaration order is no difference; column order inside a key or index is. It reads no database.

```ts
import { pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, it } from 'vitest';
import { col, compareTables, defineTable } from '@agent-fabric/core/db';

// In your service, import the declaration from the new file and the
// hand-written tables from the old files.
const labels = defineTable('labels', {
  id: col.text('id').primaryKey(),
  name: col.text('name').notNull(),
});
const labelsPg = pgTable('labels', {
  id: pgText('id').primaryKey(),
  name: pgText('name').notNull(),
});
const labelsSqlite = sqliteTable('labels', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
});

it('declares labels as the hand-written tables do', () => {
  expect(compareTables(labels, { pg: labelsPg, sqlite: labelsSqlite })).toEqual([]);
});
```

### 3. Check the migrated database (required)

Run `checkDeclaredTable` for every moved table against a migrated database. One call checks the backend of the client you give it, so run it on PostgreSQL and on SQLite if the service supports both. It is read-only.

```ts
import {
  checkDeclaredTable,
  col,
  createDbClient,
  defineTable,
} from '@agent-fabric/core/db';

// In your service, import the declaration from the new file.
const labels = defineTable('labels', {
  id: col.text('id').primaryKey(),
  name: col.text('name').notNull(),
});

// The database the environment names, with the service's migrations applied.
const client = await createDbClient();
try {
  const result = await checkDeclaredTable(client, labels);
  if (!result.matches) {
    console.error(result.table, result.differences);
    process.exitCode = 1;
  }
} finally {
  client.close();
}
```

**Report every difference between the declaration and the live table to the maintainers. Do not alter the table to hide it.** A difference can be there although `compareTables` returns `[]`: the hand-written files and the migrations were already apart.

### 4. Delete the hand-written files

Only after steps 2 and 3: point the imports at the declaration (`.pg`, `.sqlite`), move anything else the old files hold (for example drizzle `relations`), and delete the files and the comparison test that imports them.

## What the checks do not compare

An empty result is not proof of the following. Check these by hand.

`compareTables`:

- Function bodies. For `$defaultFn`, `$onUpdateFn` and a `customType`'s `toDriver` and `fromDriver`, only their presence is compared.
- `.$type<T>()`, including the `T` of `col.json<T>`.
- Relations.
- The database.

`checkDeclaredTable`:

- The expression text of check constraints, partial index `WHERE` predicates, generated columns and non-literal SQL defaults: only their presence is compared. Checks are matched by name.
- Index expressions, sort order, method, operator class and included columns.
- On SQLite, check constraints without a name. (On PostgreSQL an unnamed check has a name the database gave it and is reported unless declared under that name.)
- `$defaultFn` and `$onUpdateFn`: they are not in the database.
- Column types on SQLite beyond type affinity: for example a boolean, a timestamp and an integer are all `integer`.
- On SQLite, whether a primary key column is nullable.
- The names of primary keys, foreign keys and SQLite unique constraints, and whether a uniqueness is a constraint or a unique index.
- Collations on PostgreSQL, and on SQLite those of columns and of non-unique indexes that no unique index or primary key uses.
- Identity sequence options (start, increment and the like), the values of an enum type, and the number of dimensions or size of a PostgreSQL array.
- Deferrability of constraints, SQLite `ON CONFLICT` clauses, `STRICT` and `WITHOUT ROWID`.
- Row level security policies and `FORCE ROW LEVEL SECURITY` (only whether row level security is enabled is compared: declared by `enableRLS()` or a policy), triggers, and exclusion constraints without an index.
- Tables you do not pass to it.

## Settings and options

There are none, and no environment variables of their own. Without a third argument a table has only what its columns declare. `defineTable` builds tables in the default PostgreSQL schema only (no `pgSchema`).

## `af-verify`

The alignment check (entry `db-table-shape`, "hand-written pgTable / sqliteTable copies") reports:

- a table declared with `pgTable` in one file and `sqliteTable` in another, matched by table name;
- a file that calls both `pgTable` and `sqliteTable`.

Test and script files are not read. Use `defineTable`, or an exception the operator approved. Do not invent approval. Record it in the service's `af-verify.json`:

```json
{
  "alignment": {
    "exceptions": [
      {
        "id": "db-table-shape",
        "reason": "why these tables stay hand-written",
        "coreLacks": "what defineTable cannot declare",
        "approvedBy": "operator-name",
        "files": ["src/db/schema.pg.ts", "src/db/schema.sqlite.ts"]
      }
    ]
  }
}
```

## What changes for users

Nothing: the database, its migrations and the stored data are the same.

## Roll back

Restore the hand-written files and the imports from version control. There is no database change to undo.
