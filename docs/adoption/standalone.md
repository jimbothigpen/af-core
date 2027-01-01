# Run a service alone

From 0.4.28 a service with one replica needs nothing beside `@agent-fabric/core`, also with `NODE_ENV=production`:

| Setting | Not set | Set |
|---|---|---|
| `DATABASE_URL` (or `DB_HOST` and the other `DB_*` parts) | SQLite in `${DATA_DIR}/data/db.sqlite` | PostgreSQL |
| `REDIS_URL` (or `REDIS_SENTINELS`) | memory of the process | Redis |
| `S3_ENABLED` and the other `S3_*` | blobs in `${DATA_DIR}/data/blobs` | S3 |

PostgreSQL and Redis may each be a single server: Patroni and Sentinel are not needed. Without TLS, set `DB_SSL=disable` (or `sslmode=disable` in `DATABASE_URL`) and leave `REDIS_TLS` unset with a `redis://` address.

HA (`HA_MODE`, or `REPLICAS` above 1) needs PostgreSQL and Redis: `createDbClient` and `assertProductionDatabase` throw `HaTopologyError` without both, and local blob storage is refused. Give Redis in the environment; an address saved on the settings page is not counted.

## Keep the data

SQLite and local blobs are in the container. **Without a volume they are lost with it.** No image requires one; mount one on the data directory, which in an image of the template is `/app/data`:

```sh
docker run -v my-service-data:/app/data my-service
```

In production, core warns once in the log and shows the warning on the settings page (infrastructure section).

## Change your service

1. **Remove your own production guard against SQLite or local blobs**: a check that stops the start without `DATABASE_URL` or S3, a readiness check that fails on SQLite, and tests of either. Keep the call of `assertProductionDatabase()`: it no longer refuses SQLite.
2. Remove `AF_TEST_ALLOW_LOCAL_STATE` from tests and scripts; core does not read it. `/api/ready` no longer has `testLocalStateAllowed`.
3. In your Dockerfile, as the template does, make the data directory writable for the user `node` and set `DATA_DIR`:

   ```dockerfile
   ENV DATA_DIR=/app
   RUN mkdir -p /app/data && chown node:node /app/data
   ```

   Do not add `VOLUME`; `af-verify` fails on it.
4. A deployment with several replicas that had no Redis must set `REDIS_URL`.

## Check your service

```sh
npm run build
npx af-verify --only standalone .
```

The check starts the built service as `--only walk --local` does (`next start`, or `walk.start` of `af-verify.json`), with `NODE_ENV=production`, a temporary `DATA_DIR` and no PostgreSQL, Redis or peer setting. It inherits none from your shell. It passes when `GET /api/ready` answers HTTP 200 with `"status": "ready"` within 60 seconds.

## When it fails

The result shows the last answer of `/api/ready`, or the last lines the service printed.

1. A setting is required at start: make it optional. What depends on it answers "not configured" until it is set.
2. A readiness check calls a peer, PostgreSQL or Redis that is not configured: leave the check out then. A `degraded` answer does not pass.
3. A query runs only on PostgreSQL: add the SQLite branch (`client.backend`) and test both.
4. A Redis client is required: use `createRateLimiter`, `createLock` and `createGuardedCache` of `@agent-fabric/core/cache`, which work in memory or do without a cache.
