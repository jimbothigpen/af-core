# REDIS_KEY_PREFIX consumer audit

- Task: `81eff26c-08f7-405d-a021-f042d3f948fb`
- Audited revision: `8c5cc7f102ba4eeed471bd469e1cf72ae41a4186`
- Candidate: `review/81eff26c-aed0e00` at `aed0e006dd2fe4be6b52e95a290a4129f9cb29b1`
- Scope: accessible first-party source, templates, tests, documentation, and deployment material in this checkout. No consumer code changed.

## Candidate documentation change

`code/CHANGELOG.md` gains an `Unreleased` upgrade note stating that `REDIS_KEY_PREFIX` applies to every client built through `buildRedisOptions`; manual prefixes must be removed before upgrade; existing namespaces must be assessed; and pub/sub peers must use the same prefix. No version changed.

## Findings

1. `code/packages/core/src/cache/config.ts:52` resolves `REDIS_KEY_PREFIX`, defaulting to `af:`. `buildRedisOptions` supplies this as the ioredis `keyPrefix` at `config.ts:74`.
2. Every helper-created Redis client receives these options: `code/packages/core/src/cache/client.ts:18-34` (`createRedisClient`) and `client.ts:56-64` (`createRedisClients`, including publisher and subscriber).
3. `code/packages/core/src/cache/index.ts:19-22` still manually prefixes cache keys with `options.keyPrefix ?? 'af:'` unless the key already starts with that prefix. When this differs from the Redis client's configured prefix, the resulting key is double-prefixed. Example: client prefix `new:` plus cache prefix `af:` produces `new:af:<key>`.
4. Pub/sub compatibility changes: `code/packages/core/src/config/manager.ts:15` defines `CONFIG_INVALIDATE_CHANNEL = 'config:invalidate'`; `manager.ts:179` subscribes and `manager.ts:194` publishes. ioredis `keyPrefix` affects these channel names, so mixed-prefix publishers/subscribers do not communicate.
5. First-party consumer sweep found no production call site outside the cache module for `createCache`, `createRedisClient`, `createRedisClients`, `buildRedisOptions`, `publishChannel`, or `subscribeChannel`. The only `createCache` call sites are cache tests at `code/packages/core/test/cache/client.test.ts:138,146`.
6. No Redis client implementation exists outside `code/packages/core/src/cache/client.ts:30-31`; no `ioredis`, `createClient`, `REDIS_KEY_PREFIX`, or manual `keyPrefix` use was found under `code/template/**`, `code/packages/models/src`, or `code/packages/verify/src`.
7. Existing regression expectations pin prefix behavior at `code/packages/core/test/cache/client-from-env.test.ts:64,78` and `code/packages/core/test/cache/config.test.ts:24,34-47`.
8. Lookalike prefixes excluded from Redis scope: `keyPrefix()` for API keys at `code/packages/core/src/auth/apiKeys.ts:63`, cookie prefix in `auth/session.ts:25`, and DB advisory-lock/rate-limit strings are not Redis cache consumers.

## Release blockers / not verified

External consumers cannot be enumerated from this checkout. Before release, owners must audit deployment manifests, Helm/Terraform/compose files, sibling services, runbooks, environment-management systems, and direct `ioredis` users for `REDIS_KEY_PREFIX`, manual `af:`/other key templates, `keyPrefix`, and config-invalidation publishers/subscribers. Existing Redis namespace contents and production pub/sub interoperability were not inspected. Do not claim those checks complete.

## Queries executed

```sh
grep -rn "ioredis\|createClient" code --include="*.ts"
grep -rn "keyPrefix" code/packages/core/src --include="*.ts"
grep -rn "REDIS_KEY_PREFIX" code
grep -rn "af:" code --include="*.ts"
grep -rn "_CHANNEL\b" code --include="*.ts"
grep -rn "createCache(\|createRedisClient(\|createRedisClients(\|createRedisClientFromEnv(" code --include="*.ts"
grep -rln "REDIS" code --include="*.ts"
grep -rn "agent-fabric/core/cache" code --include="*.ts" --include="*.md"
```

## Validation

Documentation-only change. Reviewed `git diff --check`; no test execution required or performed.
