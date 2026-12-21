# REDIS_KEY_PREFIX candidate correction audit

- Task: `3b103242-71be-4296-99f0-92dd1dd95c00`
- Base revision: `8c5cc7f102ba4eeed471bd469e1cf72ae41a4186`
- Rejected candidate: `review/81eff26c-aed0e00` at `aed0e006dd2fe4be6b52e95a290a4129f9cb29b1`
- Corrected candidate: `review/3b103242-aed0e00`
- Scope: documentation correction and accessible in-repository consumer audit. No implementation, version, tag, or published package changed.

## Corrected findings

1. `createCache` independently defaults `options.keyPrefix` to `af:` in `code/packages/core/src/cache/index.ts:19-22`. It prepends that prefix unless the application key already starts with it. `resolveRedisConfig` separately defaults `REDIS_KEY_PREFIX` to `af:` in `config.ts:52`, and `buildRedisOptions` forwards `cfg.keyPrefix` to ioredis in `config.ts:72`. Therefore the ordinary cache key `key` becomes manual `af:key`, then ioredis serializes `GET af:af:key` / `SET af:af:key`. Matching client and cache prefix strings do not avoid double-prefixing.
2. `resolveRedisConfig` uses `getEnvOrFile('REDIS_KEY_PREFIX', env) || 'af:'`. Both an absent value and an empty `REDIS_KEY_PREFIX=` select `af:`. The rejected instruction to unset the environment variable cannot disable this default. Supplying a client configuration or `createRedisClient` override with `keyPrefix: undefined` is the supported route when no ioredis prefix is wanted.
3. `createCache({ client, keyPrefix: '' })` is valid because nullish coalescing preserves the empty string. It passes application keys through unchanged; with an ioredis client `keyPrefix: 'af:'`, `cache.get('key')` serializes `GET af:key`. Prefixes concatenate exactly as supplied: `new:` plus cache `af:` plus `key` is `new:af:key`; ioredis adds no colon or other separator.
4. The pub/sub-shift claim is unsupported and removed. Offline command serialization with the lockfile-pinned `ioredis` 6.1.1 and `@ioredis/commands` 2.4.0 showed `keyPrefix: 'af:'` changes `GET key` to `GET af:key` and `SET key value` to `SET af:key value`; it leaves `PUBLISH channel message`, `SUBSCRIBE channel`, and `SCAN 0 MATCH key*` unchanged. No Redis server was used.
5. `createRedisClient` and `createRedisClients` in `code/packages/core/src/cache/client.ts` pass `buildRedisOptions` to constructed clients. In the checked source, `createCache` call sites are test-only (`code/packages/core/test/cache/client.test.ts`); no accessible production call sites for `createCache`, Redis-client helpers, or manual ioredis construction were found outside the cache module. Searches of templates, models, verify, docs, and package metadata found no additional direct Redis consumer. `code/packages/core/src/config/manager.ts` uses the pub/sub helpers but, per item 4, the pinned client's `keyPrefix` does not change those channel arguments.

## Offline serialization evidence

Command used from the checked dependency tree:

```sh
node - <<'NODE'
const { Command } = require('ioredis');
for (const [name, args] of [
  ['get', ['key']],
  ['set', ['key', 'value']],
  ['publish', ['channel', 'message']],
  ['subscribe', ['channel']],
  ['scan', ['0', 'MATCH', 'key*']],
]) {
  const command = new Command(name, args, { keyPrefix: 'af:' });
  console.log(name, JSON.stringify(command.args));
}
NODE
```

Observed arguments:

```text
get ["af:key"]
set ["af:key","value"]
publish ["channel","message"]
subscribe ["channel"]
scan ["0","MATCH","key*"]
```

This uses `Command` serialization and the installed lockfile-pinned packages only; it makes no TCP connection and does not require a Redis server.

## Release blockers / not verified

External deployment and consumer checks remain release blockers. This checkout cannot establish deployed `REDIS_KEY_PREFIX` values, existing Redis key namespaces, direct ioredis users in sibling services, Helm/Terraform/compose manifests, secret/environment management, runbooks, or production pub/sub behavior. Owners must audit those sources and the deployed namespace before rollout.

## Validation

- `git diff --check` on both documentation branches.
- Offline command serialization: 5 commands checked; GET/SET prefixed, PUBLISH/SUBSCRIBE/SCAN unprefixed.
- No live Redis integration test run; documentation-only correction.
