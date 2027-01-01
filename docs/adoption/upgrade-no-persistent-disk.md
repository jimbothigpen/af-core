# Upgrade: no persistent disk (breaking)

Services must not need a persistent disk. With `NODE_ENV=production`:

- SQLite is refused. `createDbClient` throws and names `DATABASE_URL`.
- Local blob storage is refused at first use. Every operation of `LocalStorageProvider` throws and names the S3 setting, and its `healthCheck` answers `ok: false`. A service that stores no blobs starts as before.
- `af-verify` fails on a `VOLUME` line in a service Dockerfile (check `local-state`, runs by default).

SQLite and local blobs stay for development and tests.

## Checklist, for each service

1. Set `NODE_ENV=production` in every deployment.
2. Set `DATABASE_URL` (or `DATABASE_URL_FILE`, or the `DB_HOST` settings) to PostgreSQL. Remove `DB_BACKEND=sqlite`.
3. Move the rows of an existing SQLite database to PostgreSQL first. Core has no tool that copies them.
4. Where the service stores blobs, set `S3_ENABLED=true`, `S3_ENDPOINT`, `S3_BUCKET` and the credentials. Copy the files under `${DATA_DIR}/data/blobs` to the bucket, with the same keys.
5. Import a `bootstrap.json` from an earlier release before its volume goes away. See [infra-settings](infra-settings.md).
6. Call `assertProductionDatabase()` of `@agent-fabric/core/db` at start (as the template's `src/instrumentation.ts` does), so that a service without PostgreSQL does not start. Without the call it fails when it first opens the database.
7. Remove `VOLUME` and `DATA_DIR` from the Dockerfile, and the service's data volume from the compose file or service spec. Keep the volume of the PostgreSQL container.
8. Remove the old volume only after steps 3 to 5 are checked.

## Tests that run with `NODE_ENV=production`

`AF_TEST_ALLOW_LOCAL_STATE=true` allows SQLite and local blobs. It is for tests only:

- `af-verify --only walk --local` sets it, so a walk needs no PostgreSQL.
- A test that starts the built service on SQLite sets it in that process.
- The service warns at start, and `/api/ready` answers with `testLocalStateAllowed: true` while it is set.
- `af-verify` fails when a Dockerfile, compose file, service spec (YAML, JSON, TOML, HCL) or env example sets it. Test directories and `.github` are not read.

Never set it in a deployment.
