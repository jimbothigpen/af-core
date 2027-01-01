# Upgrade: no persistent disk

**From 0.4.28 production supports SQLite and local blob storage.** 0.4.27 refused both with `NODE_ENV=production`; core no longer does. What remains:

- No image requires a volume. `af-verify` fails on a `VOLUME` line in a service Dockerfile (check `local-state`, runs by default).
- SQLite and local blobs in production are warned about in the log and on the settings page: without a mounted volume their data is lost with the container.
- HA (`HA_MODE`, or `REPLICAS` above 1) needs PostgreSQL, Redis and S3 for blobs.
- `AF_TEST_ALLOW_LOCAL_STATE` is removed.

See [run a service alone](standalone.md) for what to change, including the removal of a service's own guard against SQLite.

## Moving to PostgreSQL and S3

Only for a deployment that should not keep data in the container:

1. Set `DATABASE_URL` (or `DATABASE_URL_FILE`, or the `DB_HOST` settings) to PostgreSQL. Remove `DB_BACKEND=sqlite`.
2. Move the rows of an existing SQLite database to PostgreSQL first. Core has no tool that copies them.
3. Where the service stores blobs, set `S3_ENABLED=true`, `S3_ENDPOINT`, `S3_BUCKET` and the credentials. Copy the files under `${DATA_DIR}/data/blobs` to the bucket, with the same keys.
4. Import a `bootstrap.json` from an earlier release before its volume goes away. See [infra-settings](infra-settings.md).
5. Remove the old volume only after steps 2 to 4 are checked.
