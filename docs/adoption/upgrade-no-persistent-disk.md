# Upgrade: optional persistent disk in 0.4.28

Production supports SQLite and local blob storage, including with `NODE_ENV=production`. A service needs no required volume: without an external database or object store, local files live in the container and are lost when it is replaced unless the deployment mounts persistent storage.

- SQLite uses `${DATA_DIR}/data/db.sqlite`; local blobs use `${DATA_DIR}/data/blobs`. Without `DATA_DIR`, these paths are under `process.cwd()/data`.
- To keep local files across container replacement, optionally mount persistent storage at `${DATA_DIR}/data` (or `data` under the working directory when `DATA_DIR` is unset). Ensure the mount covers the `data` subdirectory.
- PostgreSQL and Redis are optional for a single replica. HA (`HA_MODE`, or `REPLICAS` above 1) requires both PostgreSQL and Redis. S3 is optional; configure shared blob storage when replicas need the same blobs.
- `af-verify` runs `local-state` by default and rejects Dockerfile `VOLUME` declarations only. Deployment-level optional mounts are allowed; the old test flag is not checked.

## Checklist, for each service upgrading to 0.4.28

1. Keep `NODE_ENV=production` and the required production authentication and encryption secrets. Local storage does not disable those checks.
2. Remove service-owned production SQLite/local-blob guards, including startup checks that require `DATABASE_URL` solely because `NODE_ENV=production`. Updating core alone cannot remove those guards from a service.
3. `assertProductionDatabase()` is deprecated: it no longer throws, it only logs the local-storage warning. From `@agent-fabric/core/db`, remove the call, and any test that expects it to throw. Keep `assertHaTopology` for HA checks, passing both database and cache backends.
4. Choose local or external storage. For SQLite, leave PostgreSQL settings unset or use `DB_BACKEND=sqlite` without conflicting PostgreSQL settings. Keep existing PostgreSQL and S3 settings if using those backends; no data migration is required merely to upgrade.
5. For persistent local data, set `DATA_DIR` if needed and add an optional deployment mount at `${DATA_DIR}/data`. Without a mount, accept ephemeral data. Do not add a Dockerfile `VOLUME` declaration.
6. Before removing or changing an existing mount, back up the database and blobs and import any legacy `bootstrap.json` that is still needed; see [infra-settings](infra-settings.md). Moving between backends requires migrating existing rows and blob keys; core has no tool to copy SQLite rows to PostgreSQL.
7. Remove `AF_TEST_ALLOW_LOCAL_STATE` and its `_FILE` form from deployment and test settings: the old flag is ignored and no longer enables anything. Remove readiness assertions for `testLocalStateAllowed`; `/api/ready` no longer reports it.
8. Build and run `af-verify --only standalone .` and `af-verify --only local-state .`. See [standalone](standalone.md) for services that still require an unconfigured backend at startup.

## Tests that run with `NODE_ENV=production`

SQLite and local blobs work without a test-only switch. `af-verify --only walk --local` and the `standalone` check use a temporary `DATA_DIR`; neither needs `AF_TEST_ALLOW_LOCAL_STATE`. Readiness reports configured checks, not a local-state allowance.
