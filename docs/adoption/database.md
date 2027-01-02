# Adoption Guide: Database Conventions

This page defines the normalized database schema and migration conventions across Agent Fabric services for both **PostgreSQL** and **SQLite**.

Every service database must follow these rules. Any exception (specific file or table, with a written reason) requires explicit operator approval.

---

## Rules (PostgreSQL / SQLite)

1. **Names**: Use `snake_case` for all table and column names, with plural table names (for example, `documents`, `document_chunks`). The `af_` prefix and all names of core's tables belong to `@agent-fabric/core`. Name non-unique indexes `<table>_<columns>_idx` and unique indexes `<table>_<columns>_key`.
2. **Primary keys and external identifiers**:
   - PostgreSQL: `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
   - SQLite: `id text PRIMARY KEY`
   - Append-only tables may use a `bigint` identity primary key (`bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY` in PostgreSQL; `integer PRIMARY KEY` in SQLite).
   - An external name, slug, hash, or address is never used as `id`: store it in its own column (`name`, `slug`, `hash`, etc.) with a unique index (`<table>_<columns>_key`).
   - A table whose rows are already identified by a natural or combined key (settings, marks, link tables, applied migrations) has that key as primary key and needs no `id`. An identifier that a protocol defines and that leaves the service, such as the webhook subscription id, stays `text`.
3. **References**: Name foreign-key columns `<thing>_id` with the same type as the referenced `id` (`uuid` / `text`, or `bigint` / `integer` for append-only tables), and declare a `FOREIGN KEY` (`REFERENCES <things>(id)`) whenever the target table is in the same database.
4. **Dates and timestamps**:
   - PostgreSQL: `timestamptz`
   - SQLite: `integer` (Unix epoch milliseconds)
   - Column names must end in `_at` (for example, `published_at`). Include `created_at` in every table and `updated_at` in every table whose rows change. Never store dates as `text`.
   - Precision: PostgreSQL keeps microseconds and never cuts them on write or conversion. The API, events, web interface and SQLite use milliseconds (`YYYY-MM-DDTHH:mm:ss.sssZ`). Lists sorted by time page with the exact database value (the cursor carries the full microsecond value, not the rounded one).
5. **Tenancy**: Include `tenant_id text NOT NULL DEFAULT 'default'` in every table, including child tables.
6. **Structured and encrypted values**:
   - Structured values: PostgreSQL `jsonb`, SQLite `text` (JSON-encoded). Never include `_json` in the column name (use e.g. `metadata`, `settings`, `payload`).
   - Encrypted values: `text` in both PostgreSQL and SQLite, with column names starting with `encrypted_` (for example, `encrypted_token`, `encrypted_api_key`).
7. **Booleans and state**:
   - Yes/no flags: PostgreSQL `boolean`, SQLite `integer` (`0` or `1`, enforced with `CHECK (<col> IN (0, 1))`). Column names must start with `is_` or `has_` (for example, `is_active`, `has_webhooks`).
   - State: `text` column named `status` with a `CHECK` constraint listing the allowed values (for example, `CHECK (status IN ('draft', 'active', 'archived'))`).
8. **Core-owned tables**: Users (`users`), local users (`local_users`), sessions (`user_sessions`), API keys (`api_keys`), audit rows (`audit_logs`), settings (`app_config`, `app_secrets`), idempotency (`af_idempotency`), events (`af_events`, `af_event_marks`, `af_event_webhooks`, `af_event_webhook_deliveries`, `af_event_cursors`), external MCP servers (`mcp_client_servers`, `mcp_client_server_choices`; `mcpServersMigrations`), and applied migrations (`ran_migrations`) must use only core's tables in core's form.
9. **Migrations**: Apply schema changes only through core's migration runner (`runAdvisoryMigrations` from `@agent-fabric/core/db`). Never edit a migration that has already been applied; add a new migration instead.

---

## Example Table (`documents`)

### PostgreSQL

```sql
CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL DEFAULT 'default',
  parent_document_id uuid REFERENCES documents(id) ON DELETE SET NULL,
  slug text NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  is_public boolean NOT NULL DEFAULT false,
  has_attachments boolean NOT NULL DEFAULT false,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  encrypted_signing_key text,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS documents_tenant_id_slug_key
  ON documents (tenant_id, slug);

CREATE INDEX IF NOT EXISTS documents_tenant_id_status_idx
  ON documents (tenant_id, status);
```

### SQLite

```sql
CREATE TABLE IF NOT EXISTS documents (
  id text PRIMARY KEY,
  tenant_id text NOT NULL DEFAULT 'default',
  parent_document_id text REFERENCES documents(id) ON DELETE SET NULL,
  slug text NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  is_public integer NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
  has_attachments integer NOT NULL DEFAULT 0 CHECK (has_attachments IN (0, 1)),
  metadata text NOT NULL DEFAULT '{}',
  encrypted_signing_key text,
  published_at integer,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS documents_tenant_id_slug_key
  ON documents (tenant_id, slug);

CREATE INDEX IF NOT EXISTS documents_tenant_id_status_idx
  ON documents (tenant_id, status);
```

---

## Core's Tables

Core's migrations bring core's own tables to these rules. `coreMigrations` and each per-part list carry the migrations for their tables.

- `users`, `api_keys` and `audit_logs` have one form, with the shared columns. `email` is unique per tenant.
- `user_sessions.id` is a hash of the session id, not an `id` in the sense of rule 2: it stays `text`.
- `user_sessions.subject` is the signed-in subject: a `users.id`, a `local_users.id` or an identity provider's subject. `user_id` references `users` and is null unless the subject is a `users.id`.
- `api_keys.user_id` is null for the key of a machine. The foreign key is added where every present value names a user.
- `users.groups`, `users.preferences`, `user_sessions.data`, `api_keys.scopes` and `audit_logs.detail_data` are structured values.

Before anything changes, the runner counts the values that do not fit a new type and throws `MigrationValueError` with table, column and count. It also stops on a foreign key of another table that references `api_keys.id` or `local_users.id` as text. On PostgreSQL an id fits `uuid` in the lower-case hyphenated form only.

Stop every instance of the service before the upgrade: an earlier release cannot write to the new form.

### Exceptions

Approved:

- `app_config.value` keeps its name: the one column holds plain and encrypted values, told apart by `is_secret`.

Core also owns `_af_convert_meta` and the default `<core-table>_before_core` converter backups. Strict database verification reports these as `core table, not compared`, without service exceptions. Existing backups stay untouched; custom backup names still need an approved exception.

Awaiting operator approval:

| File or table | Rule | Reason |
|---------------|------|--------|
| `af_event_webhook_deliveries.subscription_id` | 3, no foreign key | A claim may name a subscription that has no row in `af_event_webhooks`. |
| `af_event_webhook_deliveries.event_id` | 3, `text`, no foreign key | The event may come from a service's own event log, and delivered rows outlive pruned events. |
| `af_event_webhooks.key_id` | 3, `text`, no foreign key | The key may be a central key of another database. |
| `af_idempotency.reply` | 6, `text` | The store takes and returns it as an opaque string. |

---

## Moving a Service's Table to Core's (`convertTable`)

Before its first change `convertTable` checks every value it is going to copy. When one does not fit its core column it throws `MigrationValueError`, and the table stays as it is. The error names the column, the number of such values and the first ten rows by their primary key (by `ctid` or `rowid` where the key would print the value). Of a value it gives type and length only: it can be a secret.

```
Migration stopped, nothing was changed:
- audit_logs.created_at (from "createdAt"): 1 value does not fit timestamptz
    id="a2": string of length 9
```

| Core column | A value fits when |
|---|---|
| time (`timestamptz`) | it is a `Date` or ISO 8601 text of a real date; on SQLite also a number (milliseconds) |
| id (`uuid`) | PostgreSQL: a UUID in the lower-case hyphenated form. SQLite: any value but an empty one |
| structured (`jsonb`) | it is JSON |
| yes/no | it is a yes/no value (`true`, `false`, `0`, `1`, ...); SQLite takes `0` and `1` only |
| whole number | it is a whole number that fits 32 bits |
| `NOT NULL` column | it is not `NULL` |

A converter function is checked by what it returns; one that throws is reported for the row it threw on. It runs twice for every row, so it has to return the same for the same row. Unique and foreign keys are not part of this check: the database reports them during the copy, and the transaction is rolled back.

### Look for such rows before a go-live

The surest way is to run the service's migrations against a restored copy of the live database. To look in the live table without changing it, query the source columns. Here `events` is a table of the service with the text columns `created_at`, `id` and `detail`:

```sql
-- PostgreSQL 16 and later
SELECT ctid, length(created_at) FROM events
WHERE created_at IS NOT NULL
  AND (btrim(created_at) !~ '^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$'
       OR NOT pg_input_is_valid(btrim(created_at), 'timestamptz'));
SELECT ctid, length(id) FROM events
WHERE id IS NULL OR id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
SELECT ctid, length(detail) FROM events
WHERE detail IS NOT NULL AND NOT pg_input_is_valid(detail, 'jsonb');

-- SQLite
SELECT rowid, length(created_at) FROM events
WHERE typeof(created_at) = 'text' AND (created_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' OR julianday(created_at) IS NULL);
SELECT rowid FROM events WHERE id IS NULL OR id = '';
SELECT rowid, length(detail) FROM events WHERE detail IS NOT NULL AND NOT json_valid(detail);
```

The service repairs such rows, in its own migration before the `convertTable` call or by hand. Core does not: only the service knows what the value should have been.

## Running Migrations with Core

Register service migrations alongside `coreMigrations` and run them with `runAdvisoryMigrations`:

```ts
import { coreMigrations, runAdvisoryMigrations, type DbClient, type Migration } from '@agent-fabric/core/db';

const serviceMigrations: Migration[] = [
  {
    id: '0100_create_documents',
    pg: [
      `CREATE TABLE IF NOT EXISTS documents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id text NOT NULL DEFAULT 'default',
        slug text NOT NULL,
        status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
        is_public boolean NOT NULL DEFAULT false,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS documents_tenant_id_slug_key ON documents (tenant_id, slug)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS documents (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        slug text NOT NULL,
        status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
        is_public integer NOT NULL DEFAULT 0 CHECK (is_public IN (0, 1)),
        metadata text NOT NULL DEFAULT '{}',
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS documents_tenant_id_slug_key ON documents (tenant_id, slug)`,
    ],
  },
];

export async function migrateDatabase(client: DbClient) {
  return runAdvisoryMigrations(client, {
    migrations: [...coreMigrations, ...serviceMigrations],
  });
}
```

---

## Normalizing Service Columns (`normalizeColumns`)

Use `normalizeColumns` from `@agent-fabric/core/db` inside a migration `run(tx)` to move a service's own tables from legacy text dates, text IDs, `_json` text columns, and text/integer booleans to the normalized types and names.

### Usage in a migration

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

## Accepted values and defaults

- Both databases accept text dates only as `YYYY-MM-DD` or `YYYY-MM-DD[T or space]HH:MM[:SS[.ffffff]]` (one to six decimals; SQLite keeps three), with optional `Z`, `+HH`, `+HHMM`, or `+HH:MM` (negative offsets also work). Surrounding whitespace is ignored. Calendar dates and clock fields must be valid; empty text, relative words such as `tomorrow`, local forms such as `03/04/2026`, and impossible days such as `2026-02-31` stop conversion. Zoneless dates mean UTC; null stays null.
- Invalid-value errors identify the table, column, and count, never the stored values. Validation runs before changing data or schema; run within a transaction as shown above.
- PostgreSQL UUID conversion accepts only lowercase, dashed canonical text that equals its UUID round trip. Undashed hashes, uppercase letters, braces, and surrounding whitespace stop conversion rather than changing the ID. SQLite still leaves UUID values unchanged.
- PostgreSQL type changes preserve recognized defaults. Date defaults containing `now()`, `CURRENT_TIMESTAMP`, or `clock_timestamp()` (including wrapped expressions) become `now()`. Unrecognized defaults stop conversion with the column and original expression instead of being silently dropped. Supply `default` with a trusted PostgreSQL SQL expression to replace one explicitly, for example `{ to: 'timestamptz', default: 'now()' }`. This option is for PostgreSQL type changes; SQLite defaults are unchanged.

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

## Adoption Guide: Run Database Verification

### Prepare a safe database

Never point verification at a live database. Use an empty database after applying the service's migrations, or a separate database copy. For SQLite, use a consistent copy, not the running service's file. Verification reads schema metadata only, never application rows; it does not run migrations.

### Build and run

From the repository's `code/` directory, build the npm workspaces:

```sh
npm run build --workspace @agent-fabric/core
npm run build --workspace @agent-fabric/verify
```

With `af-verify` on your PATH, run against PostgreSQL using a secret file containing the copied or empty database's connection URL:

```sh
af-verify --only db --strict-db --db-url-file secret-url-file serviceDir
```

Keep the URL file out of version control and restrict its permissions. Do not put the connection URL on the command line.

For a SQLite copy:

```sh
af-verify --only db --strict-db --db-file database-copy.sqlite serviceDir
```

Replace `serviceDir` with the service directory. Relative paths supplied to `--db-url-file` and `--db-file` resolve against `serviceDir`, not the shell's working directory. Choose exactly one database source.

### Read the results

- Core's published `tableShape` is authoritative for core-owned tables. A core table without a published shape is reported as not compared; this does not mean its structure passed validation.
- Missing `updated_at` produces a hint, not a failure. Add it where rows change.
- On SQLite, the FTS5 tables that core's `fullTextMigrations` create (`<table>_fts` and its shadow tables, as recorded in `_af_fulltext_meta`) are treated as core tables: no column or name finding, no hint, and they are listed as not compared.
- Natural and composite primary keys are allowed; do not add a surrogate `id` just to satisfy verification.
- A PostgreSQL `text` column named `id` fails. Use a UUID for an internal `id`, or keep an external identifier in a separate, explicitly named external-ID column.

### Record operator-approved exceptions

Only the operator may approve exceptions. Do not invent approval or add an exception merely to clear a finding. After operator approval, record the table, reason, and approving operator in `serviceDir/af-verify.json`, preserving existing configuration:

```json
{
  "db": {
    "exceptions": [
      {
        "table": "legacy_records",
        "reason": "Legacy schema retained during the approved migration window",
        "approvedBy": "operator-name"
      }
    ]
  }
}
```

An exception skips checks for the named table; every entry requires nonempty `table`, `reason`, and `approvedBy`.

A `<thing>_id` that names no table of the same database is a hint, not a finding. PostgreSQL cuts names after 63 characters: where the full index name is longer, any shorter one with the table's name in front and the right ending passes.

Rules not checked here: 9, append-only tables, origin of ids.
