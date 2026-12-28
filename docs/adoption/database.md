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
5. **Tenancy**: Include `tenant_id text NOT NULL DEFAULT 'default'` in every table, including child tables.
6. **Structured and encrypted values**:
   - Structured values: PostgreSQL `jsonb`, SQLite `text` (JSON-encoded). Never include `_json` in the column name (use e.g. `metadata`, `settings`, `payload`).
   - Encrypted values: `text` in both PostgreSQL and SQLite, with column names starting with `encrypted_` (for example, `encrypted_token`, `encrypted_api_key`).
7. **Booleans and state**:
   - Yes/no flags: PostgreSQL `boolean`, SQLite `integer` (`0` or `1`, enforced with `CHECK (<col> IN (0, 1))`). Column names must start with `is_` or `has_` (for example, `is_active`, `has_webhooks`).
   - State: `text` column named `status` with a `CHECK` constraint listing the allowed values (for example, `CHECK (status IN ('draft', 'active', 'archived'))`).
8. **Core-owned tables**: Users (`users`), local users (`local_users`), sessions (`user_sessions`), API keys (`api_keys`), audit rows (`audit_logs`), settings (`app_config`, `app_secrets`), idempotency (`af_idempotency`), events (`af_events`, `af_event_marks`, `af_event_webhooks`, `af_event_webhook_deliveries`, `af_event_cursors`), and applied migrations (`ran_migrations`) must use only core's tables in core's form.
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

Awaiting operator approval:

| File or table | Rule | Reason |
|---------------|------|--------|
| `af_event_webhook_deliveries.subscription_id` | 3, no foreign key | A claim may name a subscription that has no row in `af_event_webhooks`. |
| `af_event_webhook_deliveries.event_id` | 3, `text`, no foreign key | The event may come from a service's own event log, and delivered rows outlive pruned events. |
| `af_event_webhooks.key_id` | 3, `text`, no foreign key | The key may be a central key of another database. |
| `af_idempotency.reply` | 6, `text` | The store takes and returns it as an opaque string. |
| `_af_convert_meta` (made by `convertTable`) | 4, 5, 6 | A working table of `convertTable`: no `created_at` or `tenant_id`, and `meta_json`. |

---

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
