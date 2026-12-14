# Changelog

## 0.1.12 — Cache helper and safeFetch DNS pinning fix

### `@agent-fabric/core`

- New `@agent-fabric/core/cache` Redis/pub-sub helper: `resolveRedisConfig`,
  `buildRedisOptions`, `createRedisClient`, `createRedisClients`,
  `publishChannel`, `subscribeChannel`, `probeRedis`, `isTransientRedisError`,
  `isRedisConfigured`, `parseSentinelHosts`, `REDIS_SUBSCRIBER_OVERRIDES`
  and `createCache`, built on `ioredis`. `buildRedisOptions` (used by
  `createRedisClient`/`createRedisClients`) sets `enableReadyCheck: false`
  so consumers do not need Redis `INFO` ACL permission, and `probeRedis`
  uses `PING` only. Reconnect uses a capped linear `retryStrategy`; every
  client gets an error listener, and both publish and cache are fail-open.
- `safeFetch` `createPinnedLookup` fix: honour `options.all` and
  `options.family` so the pinned DNS lookup works on Node v20+/v26, where
  `autoSelectFamily` invokes `lookup` with `options.all === true`
  (fixes `ERR_INVALID_IP_ADDRESS` on modern Node).

### Upgrade notes

- Drop-in upgrade from `0.1.11`: fixes `safeFetch` `ERR_INVALID_IP_ADDRESS`
  on modern Node.
- Consumers adopting `@agent-fabric/core/cache` via `buildRedisOptions` /
  `createRedisClient(s)` do not need Redis `INFO` ACL permission
  (`enableReadyCheck: false`; `probeRedis` uses `PING`).

---

## 0.1.11 — Audit hardening

### `@agent-fabric/core`

- `safeFetch` drops `authorization`, `cookie`, `x-api-key` and
  `proxy-authorization` headers on cross-origin redirect hops.
- af-keys introspection cache is bounded: `maxEntries` with LRU eviction plus
  an expiry sweep; negative results are not cached by default (`negativeTtlMs`)
  and a pre-introspection per-key throttle (`introspectionRpm`, default `60`)
  surfaces `429 rate_limited`.
- `AUTH_MODE=open-dev` is refused unless the bind host is loopback or
  `AUTH_OPEN_DEV_ALLOW_REMOTE` is set.
- `assertCsrf` honours a `prefersBearer` option so cookie-first services keep
  CSRF.
- `grantMode` `additive`/`intersect` for `af_live_*` grants; `intersect` keeps
  central af-keys grants authoritative.
- Stale `af-ldgr` names corrected to `af-task`.

### Upgrade notes

- **open-dev now fails closed** — pass `bindHost` to `resolveAuthMode`; a
  non-loopback bind throws `AuthConfigurationError` unless
  `AUTH_OPEN_DEV_ALLOW_REMOTE=true`. Services that call `resolveAuthMode`
  without `bindHost` will now fail, so pass it.
- **cross-origin redirects drop credentials** — an integration that redirects
  to another host to receive an `Authorization` header must follow the
  redirect itself.
- **introspection throttle** — `introspectionRpm` defaults to `60` per key per
  minute; raise it or set `<= 0` to disable.
- **negative introspection caching** — unknown `af_live_*` keys are no longer
  cached for `ttlMs`; set `negativeTtlMs` if you want a short negative TTL.
- **grant mode** — `grantMode: 'intersect'` is available and keeps central
  grants authoritative; the default remains `additive`.
- **CSRF precedence** — `prefersBearer: false` for services that
  authenticate the cookie before the bearer, e.g. af-task.

---

## 0.1.10 — Security hardening

### `@agent-fabric/core`

- Purpose-bound v2 session tokens with a legacy migration path.
- Explicit auth-mode resolution that fails closed when configuration is absent.
- HA topology guard that refuses SQLite with shared-store topologies.
- `requireEncryptionKey` validation for deployments that store secrets at rest.
- Ready-endpoint failure-detail redaction by default.
- `safeFetch` SSRF protections and response-size caps.
- Rate-limiter eviction fix and global failed-local-login attempt ceiling via
  `LOCAL_LOGIN_GLOBAL_RPM` (default `100`).

### Upgrade notes

- **Session cookies** — `0.1.9` v1 session tokens are rejected after upgrading,
  so users sign in once more. To keep existing sessions valid for a rotation
  window, set `SESSION_ALLOW_LEGACY_TOKENS=true`; otherwise leave it unset
  (default `false`) and let sessions re-authenticate.
- **HA topology guard** — `createDbClient` throws `HaTopologyError` when
  `HA_MODE=true` or `REPLICAS>1` on SQLite. Point `DATABASE_URL` at PostgreSQL,
  run a single replica, or pass `assertHa: false` to `createDbClient`.
- **Ready-endpoint redaction** — `/api/ready` failure responses no longer include
  error text by default. Pass `errorDetail: 'full'` to `createReadyHandler` to
  restore the full error detail.
- **Failed-login ceiling** — new per-IP global ceiling of `100` failed local-login
  attempts per window across all usernames; tune it with `LOCAL_LOGIN_GLOBAL_RPM`.
- **New opt-in exports** — `resolveAuthMode` and `requireAuthConfigured` from
  `@agent-fabric/core/auth`, `requireEncryptionKey` from `@agent-fabric/core/config`,
  and `safeFetch` from `@agent-fabric/core/net`.

---

## 0.1.9 — Tier 1 auth consolidation

Security-first consolidation of duplicated auth code onto `@agent-fabric/core/auth`.
Services keep ≤50-line adapters; core owns the mechanisms.

### `@agent-fabric/core/auth`

- **`throttleLocalLogin`** — shared brute-force guard for local-login routes.
  - `TRUST_PROXY` is an integer **hop count**: `N >= 1` uses the Nth
    `X-Forwarded-For` entry from the right (Traefik: `N=1`); `0`/unset/invalid
    ignores `X-Forwarded-For` **and** `X-Real-IP` (both are client-forgeable).
  - Buckets are always `<ip>:<username>`; with no trusted IP it is
    `u:<username>`, never a single global bucket. An empty username is rejected
    (`400`) before throttling.
  - Explicit `Retry-After` (≥1s) plus `X-RateLimit-*` on `429`; a
    `localLoginThrottleResponse()` helper builds the `Response`.
  - Username segment capped at 64 chars; `RateLimiter` sweeps expired windows
    and evicts at a `maxKeys` bound.
  - **Per-process state.** N replicas ⇒ up to N× the attempt budget. A
    pluggable (Redis) store is planned; not in this release.
- **`clientIp(req | headers, { trustProxy })`** — one helper for trusted client
  address resolution, reusable for audit-log IPs. `resolveClientIp` is kept as
  an alias.
- **`isLocalLoginEnabled` / `getLoginCapabilities`** — single source of truth for
  `LOCAL_LOGIN_ENABLED` (default `true`).
- **`isLocalAdminEnabled` / `LOCAL_ADMIN_ENABLED`** (default `true`) — explicit
  off switch for the env break-glass admin; `hasLocalUserSource` also respects
  `LOCAL_LOGIN_ENABLED`.
- **`LocalUserStore`** interface, `authenticateLocalUser` (constant-time username
  compare, dummy-scrypt timing equalisation), read-only
  `createEnvLocalAdminStore` break-glass implementation.
- **Password hashing** now uses scrypt `N = 2^17, r = 8` (~128 MiB, ~0.3–1 s) for
  **new** hashes, with the memory ceiling plumbed through (`scryptMaxmem`).
  Existing hashes verify with their stored params; rehash on next password
  change. `LEGACY_SCRYPT_PARAMS` (N = 2^14) is exported for migration tests.
- **`authenticateApiKey`** accepts `X-API-Key` in addition to
  `Authorization: Bearer` when `headers: ['bearer', 'x-api-key']` is set
  (default stays Bearer-only); the missing-credential error names the accepted
  headers.
- **OIDC**
  - UserInfo claims are discarded when `userinfo.sub` is missing or does not
    match the ID token `sub` (OIDC Core 1.0 §5.3.2); a warning without values is
    emitted and the ID-token claims stay authoritative.
  - Discovery must include `issuer`; `jwks_uri`, `token_endpoint` and
    `userinfo_endpoint` must be `https` (loopback allowed for tests).
  - JWKS is refetched **once** on an unknown `kid`, rate-limited by
    `jwksRefreshIntervalMs` (default 30 s).
  - `exp` boundary is inclusive (`exp + skew <= now` rejects).
  - `clockSkewSeconds` default stays **60** for 0.1.x compatibility; pass `0`
    for a strict boundary. `requestTimeoutMs` (default 10 s) bounds discovery,
    JWKS and token requests.

### `@agent-fabric/verify`

- **`adapters` check** (consolidation spec §6): an adapter-path file must carry
  the `af-verify-adapter` marker, contain a real `import`/`export … from`
  statement for `@agent-fabric/core` or `@agent-fabric/core/<subpath>` (comments
  and string literals are stripped first; lookalike packages rejected), and stay
  within the ≤50-line adapter budget.
  - **Opt-in** until the `af-rsch` → `af-wiki` → `af-mmry` swaps land:
    `af-verify --checks adapters <dir>` or `--only adapters`. It becomes part of
    the default gate in a later release.

---

## 0.1.8 — MCP lazy mode, schema trimming, allow-lists

- `createMcpHandler` opt-in lazy mode (`?mode=lazy`, `X-MCP-Mode: lazy`) exposing
  only `mcp_describe_tool` / `mcp_call_tool`.
- Request `?tools=` / `X-MCP-Tools` allow-lists (intersection when both).
- Presentation-only trimming of `pattern` values longer than 32 chars; strict
  Zod runtime validation unchanged.
- `createLazyMcpGatewayHandler` for serialized downstream catalogs.

## 0.1.7 — Service-scoped introspection and login normalization

- `af-keys` introspection requests, normalization and cache scoped by service.
- Unified `LoginScreen` local/OIDC availability and copy.
- `af-verify` symlink fix; scrub skips git-ignored/private work directories.