# Standalone core dependency inventory

## Result

One production replica does not require PostgreSQL, Redis, a PostgreSQL read replica, or Redis Sentinel merely to use core. Persistent SQL features accept SQLite or PostgreSQL. Redis-specific adapters require Redis only when selected. A single PostgreSQL server with explicitly disabled TLS and a single Redis server already work; this audit found no runtime defect requiring a code change.

This inventory covers `code/packages/core/src`, not arbitrary service-owned stores or external API availability. “Standalone” means one application replica, not automatic failover or durable storage without a persistent volume.

## Inventory

Paths below are relative to `code/packages/core/src`.

| Core part | One-replica requirement / fallback | Shared-store or operational boundary |
| --- | --- | --- |
| `db/client.ts`, `db/transaction.ts` | No database address selects SQLite; a PostgreSQL address or connection parts select PostgreSQL. Both support transactions. | SQLite file needs persistent storage for restart durability. PostgreSQL-only singleton accessors intentionally reject SQLite. |
| `db/migrate.ts`, `db/convertTable.ts`, `db/normalizeColumns.ts`, `db/tableShape.ts` | Backend-specific SQL and migration locking support SQLite and PostgreSQL. | PostgreSQL advisory locks run on one server; no read replica or cluster required. |
| `db/topology.ts` | `REPLICAS=1` and no `HA_MODE` permit SQLite and memory. | `HA_MODE=true` or `REPLICAS>1` still reject SQLite and reject a memory cache; `createDbClient` takes the cache from `REDIS_URL` / `REDIS_SENTINELS`, so PostgreSQL without Redis is refused at boot. Shared `standalone` Redis and Sentinel remain accepted. Guard checks declared backends, not server redundancy or failover. |
| `auth/localDb.ts`, `auth/apiKeysDb.ts`, `auth/preferencesStore.ts`, `db/audit.ts` | SQL-backed local users, API keys, preferences, and append-only audit support both databases. | In-memory API-key/audit stores and environment-admin adapters exist, but do not replace durable SQL across restarts. |
| `auth/sessionStore.ts` | SQL sessions support SQLite and PostgreSQL; Redis session store is an alternative. | Selecting `createRedisSessionStore` requires a live Redis client. SQL sessions do not require Redis. |
| `auth/failedAttempts.ts`, `auth/login.ts`, `cache/rateLimit.ts` | Rate limits and failed-attempt limits can count in process memory; Redis provides shared counts. | Memory counters reset on restart and do not coordinate separate processes. Configured store-failure policy still applies. |
| `cache/lock.ts` | Default in-memory mutual exclusion; optional PostgreSQL advisory locks or Redis locks. | In-memory locks coordinate only the same lock instance. PostgreSQL takes precedence when both clients are passed. Neither shared lock adapter requires an HA server topology. |
| `cache/config.ts`, `cache/client.ts` | No Redis URL/Sentinel configuration selects `memory`, yielding no Redis client. `REDIS_URL` selects `standalone`; Sentinel stays optional. | Redis-specific publish/subscribe needs Redis. URL and `_FILE` configuration remain supported. |
| `cache/index.ts`, `cache/guarded.ts` | Cache operations fail open or bypass storage without a client; loaders still run. Guarded cache supplies bounded Redis operations and local counter fallback. | `memory` is not a general persistent key/value replacement: basic cache reads miss and writes are no-ops without a client. |
| `config/dbStore.ts`, `config/dbInfraStore.ts`, `config/manager.ts` | SQL settings and infrastructure configuration support both databases. Redis invalidation is optional. | Pub/sub invalidation between instances requires a configured Redis hook. Encrypted saved infrastructure settings still need `APP_ENCRYPTION_KEY`. Database connection settings remain boot-time configuration. |
| `ops/idempotency.ts` | SQL idempotency supports both databases; Redis store is an alternative. | Must supply a real store; no automatic in-memory durable idempotency fallback. Redis adapter needs Redis, SQL adapter does not. |
| `db/eventLog.ts`, `mcp/eventCursorStore.ts`, `mcp/eventWebhooks.ts` | SQL event log, cursors, webhook subscriptions, and delivery claims support SQLite/PostgreSQL. Cursor-only consumers also have file and in-memory stores. | Durable webhook delivery needs a persistent subscription/secret store, not Redis or PostgreSQL specifically. Event streaming/subscription timers themselves are process-local. |
| `ops/jobs.ts` | Background job runner is entirely in process. | Job queue/history are not durable and are not distributed merely by adding PostgreSQL or Redis. |
| `secrets/index.ts`, `secrets/sql.ts` | SQL secret store accepts either database; OpenBao optional; explicitly requested memory store available. | Auto selection without OpenBao or a DbClient fails rather than silently choosing memory. SQL encryption key requirements remain. |
| `storage/index.ts`, `agent/runFiles.ts` | Local filesystem blob storage available; S3 optional. | Local files require persistent storage. Shared blob accessibility across replicas is a separate concern from database/cache topology. |
| `ai/*`, `agent/*`, `mcp/*`, `a2a/*`, `net/*`, `otel/*`, `ui/*`, `next/*` | No unconditional PostgreSQL/Redis connection introduced by these entry points. Durable agent decisions, settings, and MCP registry use the SQL paths above. | Selected model, MCP, OIDC, webhook, telemetry, or secret-provider integrations may still need their own external services and credentials. |

## Production PostgreSQL with explicit TLS disable

Use one TLS configuration source:

- Environment: `DATABASE_URL` without SSL query parameters, plus `DB_SSL=disable`.
- URL: `DATABASE_URL` with `sslmode=disable`, without `DB_SSL` or `pool.ssl`.
- Programmatic: `createDbClient({ databaseUrl, pool: { ssl: false }, env })`, with no SSL query parameters in the address.

Mixing address SSL parameters with `DB_SSL` or `pool.ssl` remains an error. Production mode does not override explicit disable. Disabling TLS sends traffic unencrypted; use only on a trusted network or local transport. Production environments needing transport protection should use TLS instead.

`DATABASE_READ_URL` is optional. With no read URL, `readPool` and `readDb` are `null`; primary queries, migrations, SQL sessions, idempotency, and advisory locks still work.

## Production standalone Redis

Set `REDIS_URL` (or `REDIS_URL_FILE`); optionally set `REDIS_BACKEND=standalone`. No `REDIS_SENTINELS` or master name is needed. TLS remains available through `rediss://` or explicit Redis TLS/CA settings. With no Redis configuration, SQL-backed sessions/idempotency and local rate limits/locks remain available; select those adapters explicitly where required by the service.

A single Redis server is a shared cache, not an HA deployment. Existing Sentinel selection and precedence are unchanged.

## Validation

Added `code/packages/core/test/db/standalone-services.test.ts`:

- Three production PostgreSQL cases: explicit TLS disable through environment, URL, and pool option; real connection reports TLS disabled; no read pool or Redis; migrations rerun idempotently; SQL sessions, SQL idempotency, and advisory-lock contention work.
- One production standalone Redis case: independent clients share rate limits and lock contention without Sentinel.
- Two production HA boundary cases: SQLite/memory rejected under HA mode or two replicas; shared Redis backends still accepted.

Run from `code/packages/core` with provisioned test services only:

```sh
env -i HOME="$HOME" PATH="$PATH" AF_RUN_SCRATCH="$AF_RUN_SCRATCH" \
  af-testdb run --timeout 600 -- npm test
```

Audit validation: **239 files, 4,643 tests passed; 0 skipped, 0 failed**. New file contributes six tests. Core `npm run typecheck` also passed under the sterile environment. Integration cases explicitly skip when their dedicated `TEST_DATABASE_URL` / `TEST_REDIS_URL` is missing; the reported run supplied both through `af-testdb` and skipped none.

## Remaining requirements and limits

No unmet single-replica PostgreSQL/Redis compatibility requirement found. No HA guard was relaxed; `createDbClient` now also refuses HA without Redis. Tests prove standalone compatibility and guard behavior, not failover, replication, production TLS certificate validation, or durability after loss of local storage. Operators must still provision persistent storage, encryption keys, backups, and any selected external integrations. Consumer services can add stricter requirements than core; audit their wiring separately.
