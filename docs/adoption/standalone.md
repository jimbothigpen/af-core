# Run a service alone

A service with one replica needs nothing beside `@agent-fabric/core`:

| Setting | Not set | Set |
|---|---|---|
| `DATABASE_URL` (or `DB_HOST` and the other `DB_*` parts) | SQLite in `${DATA_DIR}/data/db.sqlite` | PostgreSQL |
| `REDIS_URL` (or `REDIS_SENTINELS`) | memory of the process | Redis |
| `S3_*` | local disk in `${DATA_DIR}/data/blobs` | S3 |
| model provider and role settings (`OPENAI_*`, `ANTHROPIC_API_KEY`, `AF_<SERVICE>_ROLE_<ROLE>`, and the other provider variables) | no model configured; the service starts and a feature that needs one says how to configure it | model-backed features |

HA (`HA_MODE`, or `REPLICAS` above 1) needs PostgreSQL and Redis.

SQLite and local blob storage are supported with `NODE_ENV=production`. PostgreSQL, Redis, S3 and models are optional for a single replica; no volume or model configuration is required. Local files are ephemeral unless the deployment optionally mounts persistent storage at `${DATA_DIR}/data` (or the working directory's `data` directory when `DATA_DIR` is unset). SQLite lives at `${DATA_DIR}/data/db.sqlite` and blobs at `${DATA_DIR}/data/blobs`, falling back to paths under the working directory when `DATA_DIR` is unset. Do not declare Dockerfile `VOLUME`; `af-verify --only local-state` rejects it, not optional deployment mounts or the old test flag. See the [0.4.28 upgrade checklist](upgrade-no-persistent-disk.md): services must remove their own production SQLite guards and should drop calls to `assertProductionDatabase()`, which now only warns.

## Check your service

```sh
npm run build
npx af-verify --only standalone .
```

The check starts the built service as `--only walk --local` does (`next start`, or `walk.start` of `af-verify.json`), with `NODE_ENV=production`, a temporary `DATA_DIR`, and no PostgreSQL, Redis, S3, model provider or model role setting (including `AF_<SERVICE>_ROLE_<ROLE>`, and their `_FILE` forms), OpenBao or peer setting (their names are set empty, so a `.env` file cannot fill them either). No test switch is needed: `AF_TEST_ALLOW_LOCAL_STATE` is ignored, and `/api/ready` no longer reports `testLocalStateAllowed`. It inherits none from your shell. It passes when `GET /api/ready` answers HTTP 200 with `"status": "ready"` within 60 seconds. The service runs in its own process group, and the check ends the whole group when it is done.

## When it fails

The result shows the last answer of `/api/ready`, or the last lines the service printed.

1. A setting is required at start: make it optional. What depends on it answers "not configured" until it is set.
2. A readiness check calls a peer, PostgreSQL or Redis that is not configured: leave the check out then, or mark it `critical: false` and have it pass while unconfigured. A `degraded` answer does not pass.
3. A query runs only on PostgreSQL: add the SQLite branch (`client.backend`) and test both.
4. A Redis client is required: use `createRateLimiter`, `createLock` and `createGuardedCache` of `@agent-fabric/core/cache`, which work in memory or do without a cache.

For HA, pass both backends to the topology check of `@agent-fabric/core/db`; `createDbClient` checks the database only:

```ts
import { assertHaTopology, createDbClient } from '@agent-fabric/core/db';
import { resolveRedisConfig } from '@agent-fabric/core/cache';

const client = await createDbClient();
assertHaTopology({ backend: client.backend, cache: resolveRedisConfig().backend });
await client.close();
```
