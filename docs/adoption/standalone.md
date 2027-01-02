# Run a service alone

A service with one replica needs nothing beside `@agent-fabric/core`:

| Setting | Not set | Set |
|---|---|---|
| `DATABASE_URL` (or `DB_HOST` and the other `DB_*` parts) | SQLite in `${DATA_DIR}/data/db.sqlite` | PostgreSQL |
| `REDIS_URL` (or `REDIS_SENTINELS`) | memory of the process | Redis |

HA (`HA_MODE`, or `REPLICAS` above 1) needs PostgreSQL and Redis.

**With `NODE_ENV=production`, SQLite and local blob storage are still refused**, as the container has no persistent disk. See [no persistent disk](upgrade-no-persistent-disk.md). A production deployment therefore still needs PostgreSQL.

## Check your service

```sh
npm run build
npx af-verify --only standalone .
```

The check starts the built service as `--only walk --local` does (`next start`, or `walk.start` of `af-verify.json`), with `NODE_ENV=production`, the test switch `AF_TEST_ALLOW_LOCAL_STATE`, a temporary `DATA_DIR` and no PostgreSQL, Redis or peer setting. It inherits none from your shell. It passes when `GET /api/ready` answers HTTP 200 with `"status": "ready"` within 60 seconds.

## When it fails

The result shows the last answer of `/api/ready`, or the last lines the service printed.

1. A setting is required at start: make it optional. What depends on it answers "not configured" until it is set.
2. A readiness check calls a peer, PostgreSQL or Redis that is not configured: leave the check out then, or mark it `critical: false` and have it pass while unconfigured. A `degraded` answer does not pass.
3. A query runs only on PostgreSQL: add the SQLite branch (`client.backend`) and test both.
4. A Redis client is required: use `createRateLimiter`, `createLock` and `createGuardedCache` of `@agent-fabric/core/cache`, which work in memory or do without a cache.

For HA, `createDbClient` checks both stores at boot: with `HA_MODE` or `REPLICAS` above 1, it refuses SQLite and refuses a missing Redis (`REDIS_URL`, `REDIS_SENTINELS`, or `REDIS_BACKEND`), naming both in one error. A single replica is not checked and starts with either store, or neither. To check a service that opens the database itself, pass both backends to `assertHaTopology`:

```ts
import { assertHaTopology } from '@agent-fabric/core/db';
import { resolveRedisConfig } from '@agent-fabric/core/cache';

assertHaTopology({ backend: 'postgres', cache: resolveRedisConfig().backend });
```
