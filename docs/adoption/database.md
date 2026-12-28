# Adoption Guide: Run Database Verification

## Prepare a safe database

Never point verification at a live database. Use an empty database after applying the service's migrations, or a separate database copy. For SQLite, use a consistent copy, not the running service's file. Verification reads schema metadata only, never application rows; it does not run migrations.

## Build and run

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

## Read the results

- Core's published `tableShape` is authoritative for core-owned tables. A core table without a published shape is reported as not compared; this does not mean its structure passed validation.
- Missing `updated_at` produces a hint, not a failure. Add it where rows change.
- Natural and composite primary keys are allowed; do not add a surrogate `id` just to satisfy verification.
- A PostgreSQL `text` column named `id` fails. Use a UUID for an internal `id`, or keep an external identifier in a separate, explicitly named external-ID column.

## Record operator-approved exceptions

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
