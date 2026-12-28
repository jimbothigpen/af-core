# Adoption Guide: Normalizing Service Columns

Use `normalizeColumns` from `@agent-fabric/core/db` inside a migration `run(tx)` to move a service's own tables from legacy text dates, text IDs, `_json` text columns, and text/integer booleans to the normalized types and names.

---

## Usage in a migration

```ts
import { normalizeColumns, type Migration } from '@agent-fabric/core/db';

export const normalizeWidgetsMigration: Migration = {
  id: '0012_normalize_widgets',
  pg: [],
  sqlite: [],
  run: (tx) =>
    normalizeColumns(tx, {
      table: 'widgets',
      columns: {
        id: { to: 'uuid' },
        ownerId: { to: 'uuid', rename: 'owner_id' },
        meta_json: { to: 'jsonb', rename: 'meta' },
        isActive: { to: 'boolean', rename: 'is_active' },
        createdAt: { to: 'timestamptz', rename: 'created_at' },
        updatedAt: { to: 'timestamptz', rename: 'updated_at' },
      },
    }),
};
```

> [!NOTE]
> `normalizeColumns` is synchronous on SQLite and asynchronous on PostgreSQL, so `run: (tx) => normalizeColumns(tx, ...)` works directly in `runAdvisoryMigrations` on both backends.

---

## Behavior by backend

### PostgreSQL

1. **Validates first**: counts non-null values that do not fit the target type (`timestamptz`, `uuid`, `jsonb`, or `boolean`) and throws `NormalizeColumnsError` before altering anything if at least one invalid value exists.
2. **UTC default for zoneless dates**: sets `TIME ZONE 'UTC'` locally for the operation so text dates without a timezone offset are interpreted as UTC.
3. **Single-pass type conversion**: runs `ALTER TABLE ... ALTER COLUMN ... TYPE ... USING ...` in one statement per table, preserving indexes and compatible defaults.
4. **Foreign keys move in the same call**: referencing foreign keys pointing to converted columns are dropped, the referencing columns are converted to the same type, and the foreign key constraints are recreated with their original `ON UPDATE` / `ON DELETE` / deferrable attributes.
5. **Renames**: applies `rename` after type conversion.

### SQLite

- Converts `to: 'timestamptz'` columns from text dates to integer UTC milliseconds (rebuilding the table if the column's declared type is not `INTEGER`, while preserving indexes, triggers, and constraints). Text dates without a timezone offset are treated as UTC.
- For `uuid`, `jsonb`, and `boolean`, SQLite only applies `rename` (if provided) and leaves column values unchanged.

---

## Return value and rollback

`normalizeColumns` returns `{ table, rows, columns, renamedColumns, rewiredForeignKeys }`.

To roll back, call `normalizeColumns` with `to: 'text'` and `rename` set back to the original column names:

```ts
import { normalizeColumns, type TransactionClient } from '@agent-fabric/core/db';

export function rollbackWidgets(tx: TransactionClient) {
  return normalizeColumns(tx, {
    table: 'widgets',
    columns: {
      id: { to: 'text' },
      owner_id: { to: 'text', rename: 'ownerId' },
      meta: { to: 'text', rename: 'meta_json' },
      is_active: { to: 'text', rename: 'isActive' },
      created_at: { to: 'text', rename: 'createdAt' },
      updated_at: { to: 'text', rename: 'updatedAt' },
    },
  });
}
```

IDs keep their exact values across both forward and inverse calls.
