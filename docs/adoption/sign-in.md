# Adoption Guide: Sessions, Local Users, Single Sign-On, Roles, and Keys

This guide shows how to replace per-service copies of session management, local user auth, OIDC single sign-on, role mapping, and API key handling with `@agent-fabric/core`.

---

## 1. Sessions

### Old code pattern in our services

Services previously signed stateless cookies without server-side revocation (so logout did not invalidate stolen cookies), parsed `Cookie` / `Authorization` headers by hand, or defaulted `Secure` to `false` in production.

### Core call that replaces it

`af-verify --alignment` requires `createSqlSessionStore` of every service with sessions, and flags own session stores and own revocation. A Redis store may stand beside it, not replace it.

Use `createSessionManager`, `createSqlSessionStore`, `createRedisSessionStore`, `createDbLocalUserStore`, `createLocalSessionAuthenticator`, `createSessionInfoHandler`, `createLoginCapabilitiesHandler`, `createLogoutHandler`, `parseCookies`, `getCookie`, `parseBearer` from `@agent-fabric/core/auth`, and `parseJsonBody` from `@agent-fabric/core/ops`:

```ts
import type { Redis } from 'ioredis';
import { z } from 'zod';
import {
  createDbLocalUserStore,
  createLocalSessionAuthenticator,
  createLoginCapabilitiesHandler,
  createLogoutHandler,
  createRedisSessionStore,
  createSessionInfoHandler,
  createSessionManager,
  createSqlSessionStore,
  getCookie,
  parseBearer,
  parseCookies,
  type Actor,
} from '@agent-fabric/core/auth';
import type { DbClient } from '@agent-fabric/core/db';
import { parseJsonBody } from '@agent-fabric/core/ops';

const PayloadSchema = z.object({ name: z.string().min(1) });

export function createSessions(client: DbClient, redis: Redis | null, secret: string) {
  const store = redis
    ? createRedisSessionStore(redis, { prefix: 'af:sess', tenantId: 'default' })
    : createSqlSessionStore(client, { tenantId: 'default' });
  const userStore = createDbLocalUserStore(client, { tenantId: 'default' });

  const sessions = createSessionManager({
    service: 'example',
    cookieName: 'af_example_session',
    store,
    secrets: [secret],
    idleTimeoutSeconds: 1800,
    maxAgeSeconds: 7 * 24 * 60 * 60,
    publicUrl: process.env.PUBLIC_URL,
  });

  const authenticateLocalSession = createLocalSessionAuthenticator({
    sessionManager: sessions,
    store: userStore,
  });

  const logoutHandler = createLogoutHandler({ sessionManager: sessions });
  const sessionInfoHandler = createSessionInfoHandler({
    authenticate: async (request): Promise<Actor | null> => {
      const session = await sessions.get(request);
      if (!session) return null;
      if (session.data?.authMethod === 'local') {
        return authenticateLocalSession(request);
      }
      const roles = Array.isArray(session.data?.roles)
        ? session.data.roles.filter((r): r is string => typeof r === 'string')
        : typeof session.data?.role === 'string'
          ? [session.data.role]
          : [];
      return {
        subject: session.sub,
        tenantId: session.tenantId,
        roles,
        scopes: [],
        authMethod: typeof session.data?.authMethod === 'string' ? session.data.authMethod : 'session',
      };
    },
  });
  const capabilitiesHandler = createLoginCapabilitiesHandler({ env: process.env });

  async function handleExampleRequest(request: Request) {
    const allCookies = parseCookies(request.headers.get('cookie'));
    const sessionCookie = getCookie(request, sessions.cookieName);
    const bearer = parseBearer(request.headers.get('authorization'));
    const body = await parseJsonBody(request, PayloadSchema, { maxBytes: 65_536, timeoutMs: 5_000 });
    return { allCookies, sessionCookie, bearer, body };
  }

  return { sessions, logoutHandler, sessionInfoHandler, capabilitiesHandler, handleExampleRequest };
}
```

### Settings and options with defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `createSessionManager` | `cookieName`, `service` | `af_<svc>_session` | `cookieName` overrides `sessionCookieName(service)` |
| `createSessionManager` | `store` | `undefined` (stateless) | With `store`, cookie holds a random ID and store persists its SHA-256 hash |
| `createSessionManager` | `secrets` / `secret` | — | Pass `[current, previous?]` explicitly; validates both with `assertSecrets`. Does not read `AUTH_SESSION_SECRET`; `getSessionSecret(env)` reads it or its `_FILE` variant |
| `assertProductionAuthSecrets` | `env` | `process.env` | Throws in `NODE_ENV=production` when `AUTH_SESSION_SECRET` (or `_FILE`) is missing, blank, or a placeholder (`isPlaceholderSecret`); no-op outside production |
| `resolveSessionSecret` | `env`, `devKey` (`ResolveSessionSecretOptions`) | `process.env`, `'af/core/dev-session-secret'` | Calls `assertProductionAuthSecrets(env)`; outside production returns a random hex secret cached on `globalThis` via `Symbol.for(devKey)` when `AUTH_SESSION_SECRET` is unset |
| `createSessionManager` | `idleTimeoutSeconds`, `maxAgeSeconds` | `undefined`, `604_800` (7d) | `idleTimeoutSeconds` requires `store` |
| `createSessionManager` | `touchIntervalMs` | `60_000` (1m) | Minimum ms between `store.touch` writes; `0` = every `get()`; never more than half of `idleTimeoutSeconds`; idle expiry may be earlier by at most `touchIntervalMs` |
| `createSessionManager` | `publicUrl`, `secure`, `path`, `sameSite` | `secure: true` unless `publicUrl` starts with `http://`, `path: '/'`, `sameSite: 'lax'` | `clearSessionCookie` uses the same `path`, `sameSite`, and `secure` attributes |
| `createSqlSessionStore` | `tenantId`, `now` | `'default'`, `() => new Date()` | Uses `user_sessions` table |
| `createRedisSessionStore` | `prefix`, `tenantId`, `now` | `'af:sess'`, `'default'`, `() => new Date()` | Stores hashed session IDs with TTL |
| `createSessionInfoHandler` | `authenticate`, `onError` | — | GET returns `200 { authenticated, user }`, including unsigned users; other methods return `405`; unexpected errors return `503 service_unavailable` |
| `createLoginCapabilitiesHandler` | `env`, `store`, `local`, `oidc`, `bootstrap`, `onError` | `env: process.env`, `local: true`, `bootstrap: false` without store | GET returns `{ local, oidc, bootstrap }` with `Cache-Control: no-store`; other methods return `405`. `LOCAL_LOGIN_ENABLED` controls local; store emptiness and env admin determine bootstrap. See [Single Sign-On](#3-single-sign-on) for OIDC advertising |
| `parseJsonBody` | `maxBytes`, `timeoutMs` | `1_048_576`, no timeout | Requires `application/json` or `+json` (`415 unsupported_media_type`); throws `413` for oversized bodies, `400 invalid_json` for bad JSON, or `400 invalid_request` for schema failures (field paths only). See [Requests](requests.md) |

### What changes for users

- With a store and `createLogoutHandler({ sessionManager: sessions })`, POST logout revokes the request's session and returns `204`; replay fails. Other methods return `405`. Store failure returns `503 service_unavailable` and clears the cookie. Stateless logout only clears the browser cookie; use `revokeSession: { sessionManager, store }` with the local session authenticator to revoke copied local-user cookies.
- `Secure` cookies default to `true`; local HTTP development must pass `publicUrl: 'http://...'` or `secure: false`.
- Supplied session secrets are validated when creating the manager; see [Settings and options with defaults](#settings-and-options-with-defaults).

### How to go back

- Omit `store` on `createSessionManager` to fall back to stateless signed tokens.

---

## 2. Local Users

### Old code pattern in our services

Services previously queried `users` with case-sensitive usernames, wrote non-atomic first-run bootstrap code, used per-process rate limiters, or maintained custom `/api/auth/login` and `/api/local-users` handlers.

### Core call that replaces it

Use `createDbLocalUserStore`, `bootstrapFirstRunAdmin`, `authenticateLocalUser`, `throttleLocalLoginAsync`, `createFailedAttemptLimiter`, `createLocalLoginHandler`, and `createLocalUsersRouter` from `@agent-fabric/core/auth`, `createRateLimiter` from `@agent-fabric/core/cache`, and `requireEnvOrFile` from `@agent-fabric/core/config`:

```ts
import type { Redis } from 'ioredis';
import {
  authenticateLocalUser,
  bootstrapFirstRunAdmin,
  createDbLocalUserStore,
  createFailedAttemptLimiter,
  createLocalLoginHandler,
  createLocalUsersRouter,
  throttleLocalLoginAsync,
  type AsyncSessionManager,
} from '@agent-fabric/core/auth';
import { createRateLimiter } from '@agent-fabric/core/cache';
import { requireEnvOrFile } from '@agent-fabric/core/config';
import type { DbClient } from '@agent-fabric/core/db';

export async function setupLocalAuth(
  client: DbClient,
  redis: Redis | null,
  sessions: AsyncSessionManager,
) {
  const userStore = createDbLocalUserStore(client, { tenantId: 'default' });

  if (userStore.countUsers && (await userStore.countUsers()) === 0) {
    await bootstrapFirstRunAdmin({
      store: {
        countUsers: () => userStore.countUsers!(),
        createUser: async (input) => {
          await userStore.createUser({ ...input, passwordHash: input.passwordHash });
        },
        createFirstUser: userStore.createFirstUser?.bind(userStore),
      },
      username: process.env.BOOTSTRAP_ADMIN_USERNAME ?? 'admin',
      password: requireEnvOrFile('BOOTSTRAP_ADMIN_PASSWORD'),
    });
  }

  const sharedLimiter = createRateLimiter({ client: redis, onStoreError: 'closed' });
  const failedKeys = createFailedAttemptLimiter({
    limiter: sharedLimiter,
    perCredential: 10,
    perAddress: 30,
    windowMs: 60_000,
    onStoreError: 'closed',
  });

  const loginHandler = createLocalLoginHandler({
    sessions,
    throttle: (request, username) =>
      throttleLocalLoginAsync(request, {
        username,
        limiter: sharedLimiter,
        rpm: 10,
        globalRpm: 100,
        accountRpm: 20,
        onStoreError: 'closed',
      }),
    verify: ({ username, password, tenantId }) =>
      authenticateLocalUser(userStore, { username, password, tenantId }),
  });

  const usersRouter = createLocalUsersRouter({
    store: userStore,
    sessionManager: sessions,
  });

  return { userStore, failedKeys, loginHandler, usersRouter };
}
```

The `BOOTSTRAP_ADMIN_*` variables above are example wiring, not names read by core. For a read-only env admin, set `LOCAL_ADMIN_USERNAME` and `LOCAL_ADMIN_PASSWORD_HASH` (or their `_FILE` variants), then wrap the DB store with `createCompositeLocalUserStore({ dbStore: userStore, env: process.env })` for login and user routes. The DB store alone does not expose the env account.

The local-user router serves GET/POST at its base path, PATCH `/:id`, POST `/:id/reset-password`, and POST `/password` for self-service password changes. Admin routes require an admin actor. `LOCAL_LOGIN_ENABLED=false` disables these routes as well as login.

> [!WARNING]
> The Redis user needs the `eval` right (ACL `+eval`). The sign-in rate limiter runs Lua scripts on Redis; without `eval`, every sign-in attempt ends in `429`.

### Settings and options with defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `createDbLocalUserStore` | `tenantId`, `idFactory` | `'default'`, `randomUUID` | Implements atomic `createFirstUser`; usernames are compared case-insensitively |
| `bootstrapFirstRunAdmin` | `store`, `username`, `password`, `env` | `env: process.env` | Returns configured env admin without writing; otherwise creates a DB admin if empty. Atomic only when store implements `createFirstUser`. `LOCAL_ADMIN_ENABLED` defaults to `true` and controls env break-glass, not DB bootstrap |
| `verifyPassword` | `dummyParams` | `DEFAULT_SCRYPT_PARAMS` | Reads only `scrypt$N$r$p$salt$hash`; any other form is refused after the same work as a wrong password |
| `throttleLocalLoginAsync` | `limiter`, `rpm`, `globalRpm`, `accountRpm`, `windowMs`, `onStoreError` | `rpm: 10` (`LOCAL_LOGIN_RPM`), `globalRpm: 100` (`LOCAL_LOGIN_GLOBAL_RPM`), `accountRpm: undefined` (off), `windowMs: 60_000` (`LOCAL_LOGIN_WINDOW_MS`), `onStoreError: 'closed'` | Counts all attempts, not only failures. Without a trusted client address, only per-user limits apply. `0` disables a limit; `windowMs <= 0` disables all limits |
| `createFailedAttemptLimiter` | `limiter`, `perCredential`, `perAddressCredential`, `perAddress`, `countUnknownAddress`, `windowMs`, `onStoreError`, `probe`, `warn` | All limits off, `countUnknownAddress: false`, `windowMs: 60_000`, `onStoreError: 'closed'`, `probe: 'store'`, `warn: console.warn` | `<= 0` or unset disables that limit; stores only SHA-256 of credential and address; `isBlocked` never increments |
| `createLocalLoginHandler` | `sessions`, `verify`, `throttle`, `onSignedIn`, `csrf`, `publicUrl`, `allowedOrigins`, `maxBodyBytes`, `trustProxy`, `onError` | — | POST only (`405` otherwise); `LOCAL_LOGIN_ENABLED=false` returns `403 local_login_disabled`. Enforces CSRF/media-type checks; invalid credentials return `401 invalid_credentials`; throttling returns `429` with `Retry-After`. Default throttle is per-process, not shared |
| `createLocalUsersRouter` | `store`, `sessionManager`, `authenticate`, `requireRevocationClaims`, `csrf`, `basePath`, `service` | `requireRevocationClaims: true`, `csrf: {}`, `basePath: '/api/auth/local-users'` | Uses the local session authenticator when `authenticate` is omitted; custom local actors must forward revocation claims, including `sessionVersion` for logout revocation. When `service` is set, `<service>:admin` or `*` in `scopes`/`grants` counts as admin. Returns `501 { error: 'unsupported' }` if `updateUser` is missing and non-`isActive` fields are sent |
| `createLocalUsersRouter` | `minPasswordLength`, `maxPasswordLength`, `maxBodyBytes`, `selfPasswordRpm`, `adminRpm`, `rateLimitWindowMs`, `onStoreError` | `8`, `1024`, `1_048_576`, `10`, `60`, `60_000`, `'closed'` | Usernames are at most 128 characters. Default rate limiter is per-process; supply `rateLimiter` to share limits. `<= 0` disables each rate limit |

### Failed sign-ins when services share addresses

If many callers reach a service from the same addresses, a low `perAddress` lets one bad key lock out all of them. Use a low limit per (address, credential) and a much higher one per address:

```ts
import type { Redis } from 'ioredis';
import { createFailedAttemptLimiter } from '@agent-fabric/core/auth';
import { createRateLimiter } from '@agent-fabric/core/cache';

export function createKeyCheck(redis: Redis | null, lookUp: (token: string) => Promise<boolean>) {
  const failedKeys = createFailedAttemptLimiter({
    limiter: createRateLimiter({ client: redis, onStoreError: 'local' }),
    perAddressCredential: 30,
    perAddress: 900,
    countUnknownAddress: true,
    onStoreError: 'local',
    probe: 'local',
  });
  const tooMany = (retryAfter: number) =>
    new Response(null, { status: 429, headers: { 'Retry-After': String(retryAfter) } });

  return async function checkKey(request: Request, token: string): Promise<Response | null> {
    const before = await failedKeys.checkBlocked(request, token);
    if (before.blocked) return tooMany(before.retryAfter);
    if (await lookUp(token)) {
      failedKeys.recordSuccess(request, token);
      return null;
    }
    const after = await failedKeys.recordFailureDetailed(request, token);
    return after.blocked ? tooMany(after.retryAfter) : new Response(null, { status: 401 });
  };
}
```

- A credential passed to `recordSuccess` is exempt from `perAddress` on this process until it fails. Its own limits still apply.
- `countUnknownAddress: true` counts requests without a trusted address in one `anonymous` bucket. Without `TRUST_PROXY` behind a proxy, all callers can share it.
- `onStoreError: 'local'` counts per process while Redis is missing or fails.
- `probe: 'local'` saves the Redis round trip per request. A replica learns what its peers counted from its own next `recordFailure`.
- Each kind of entry is capped at 10,000, so many credentials do not push out address entries. Reaching `perAddress` logs one line per window with a hash of the address.

### What changes for users

- With the DB store's atomic `createFirstUser`, concurrent first-run startups create exactly one admin user.
- Passwords are read only as `scrypt$N$r$p$salt$hash`. A hash of another form is refused like a wrong password; set a new password for such an account. `authenticateLocalUser` renews writable accounts whose hash has lower parameters.
- The example shares login attempt limits across replicas only when Redis is supplied; `redis: null` counts per process. `accountRpm` caps attempts across all IPs. `failedKeys` is separate: call `isBlocked` before verification and `recordFailure` only on failure; constructing it alone does not limit login.

### How to go back

- Core writes and reads only `scrypt$N$r$p$salt$hash`. Before returning to code that reads the older `af-task` or `af-msgs` forms, keep a copy of those hashes: a renewed hash replaces the old one.

---

## 3. Single Sign-On

### Old code pattern in our services

Services previously implemented OIDC authorization URLs, state cookies, PKCE, nonce verification, discovery caching, and `return_to` validation inline, often exposing open-redirect or cross-browser state bugs.

### Core call that replaces it

Use `createOidcClient`, `createOidcHandlers`, and `safeReturnPath` from `@agent-fabric/core/auth`:

```ts
import {
  createOidcClient,
  createOidcHandlers,
  safeReturnPath,
  type AsyncSessionManager,
} from '@agent-fabric/core/auth';

export function setupOidc(sessions: AsyncSessionManager, env: NodeJS.ProcessEnv = process.env) {
  const client = createOidcClient({
    env,
    scopes: ['openid', 'profile', 'email', 'groups'],
    tokenAuthMethod: 'client_secret_basic',
  });

  const oidcHandlers = createOidcHandlers({
    client,
    sessions,
    env,
    access: { env },
    tokenAuthMethod: 'client_secret_basic',
    paths: {
      afterLogin: '/',
      afterLogout: '/login',
      error: '/login',
    },
  });

  const safeTarget = safeReturnPath('/settings?section=keys');
  return { client, oidcHandlers, safeTarget };
}
```

### Settings and options with defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `createOidcClient` | `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI` | — | Partial options merge field-by-field with env; public clients without `clientSecret` are allowed |
| `createOidcClient` | `discoveryTtlMs`, `requestTimeoutMs`, `userInfoTimeoutMs`, `clockSkewSeconds`, `jwksRefreshIntervalMs` | `3_600_000` (1h), `10_000`, `5_000`, `60`, `30_000` | One client cached per configuration |
| `createOidcHandlers` | `client`, `sessions`, `paths`, `tokenAuthMethod`, `access`, `isFirstUser`, `onUser` | `afterLogin: '/'`, `tokenAuthMethod: 'client_secret_basic'` | PKCE (`S256`), `nonce`, and browser-bound state cookie are always on; `tokenAuthMethod`: `'client_secret_basic' \| 'client_secret_post'` |
| `createOidcHandlers` | `txCookieName`, `txTtlSeconds`, `txSecret`, `publicUrl`, `secure`, `cookiePath`, `onError` | `<sessions.cookieName>_oidc_tx`, `600`, `AUTH_SESSION_SECRET`, `cookiePath: '/'` | Missing transaction secret throws in production; otherwise warns and uses an ephemeral key. Explicit session-manager secrets are not inherited; replicas need a shared transaction secret |
| `safeReturnPath` | `value` | `'/'` | Rejects `//` and `\` in the path portion, control chars anywhere, and encoded variants (up to 3 decode passes); output is normalized ASCII `pathname + search + hash`, limited to 1024 chars |

Handler contracts:

- Pass `env` to both client and handlers, plus `access: { env }`, when using a custom environment. These defaults are independent.
- Default session data includes `sub`, `tenantId`, `roles`, `groups`, `authMethod: 'oidc'`, and available email/name. An object returned by `onUser` replaces this data rather than merging it; `null`/`false` denies sign-in, while `undefined` uses defaults.
- `login` accepts GET/HEAD, `callback` GET, and `logout` POST; other methods return `405`. `logout` answers `403 csrf_rejected`, leaving the session and cookies in place, when `Origin`, `Sec-Fetch-Site` or `Referer` shows another site, or when a request with cookies has none of the three; a non-browser client that signs out with a cookie must send `Origin`. `Origin: null` is accepted with `Sec-Fetch-Site: same-origin`, so a form post from a page with `Referrer-Policy: no-referrer` signs out. Allow further origins with `csrf.allowedOrigins`. Logout destroys only the application session, not the provider session or tokens; success redirects with `303` when `afterLogout` is set, otherwise returns `204`.
- Callback errors normally return JSON with their error status (including `400 invalid_state`, `403` access denials, and provider/service failures). Setting `paths.error`, as above, instead returns a `302` redirect with an `error` query parameter, without the error status or `Retry-After`.
- User name: the session shows `name`, then `preferred_username`, then `email`, so providers that omit `name` still show a readable name. `email_verified` is read from UserInfo only when it describes the merged email (filled from UserInfo, or equal to the ID-token email that has no `email_verified` of its own).
- UserInfo failures normally fall back to verified ID-token claims. If group rules apply and the ID token lacks a groups claim, a failed UserInfo request instead raises `503 oidc_unavailable` with `Retry-After: 5` (or the configured error-page redirect).

### What changes for users

- OIDC discovery documents are cached for 1 hour (`DISCOVERY_CACHE_MS = 3_600_000`).
- Invalid or cross-site `return_to` parameters fall back to `'/'` instead of redirecting off-site.
- `OIDC_ENABLED` defaults to enabled when `OIDC_ISSUER` and `OIDC_CLIENT_ID` are set (set `OIDC_ENABLED=false` to disable).

### How to go back

- Set `OIDC_ENABLED=false` to turn off OIDC capability advertising without removing OIDC env configuration.
- Switch `tokenAuthMethod` between `'client_secret_basic'` and `'client_secret_post'` if an identity provider requires form-body client credentials.

---

## 4. Roles

### Old code pattern in our services

Services previously interpreted `OIDC_ALLOWED_GROUPS`, `OIDC_ROLE_MAPPING`, and `OIDC_DEFAULT_ROLE` differently, promoted the first OIDC user unconditionally, or granted `'admin'` to API keys with any broad scope.

### Core call that replaces it

Use `resolveOidcAccess` and `deriveKeyRole` from `@agent-fabric/core/auth`:

```ts
import { deriveKeyRole, resolveOidcAccess } from '@agent-fabric/core/auth';

export function evaluateRoles(
  claims: Record<string, unknown>,
  keyScopes: string[],
  isFirstUser: boolean,
) {
  const oidcAccess = resolveOidcAccess(claims, {
    isFirstUser,
    firstUserAdmin: false,
    env: process.env,
  });

  const apiKeyRole = deriveKeyRole(keyScopes, 'example');
  return { oidcAccess, apiKeyRole };
}
```

### Settings and options with defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `resolveOidcAccess` | `groupsClaim` / `OIDC_GROUPS_CLAIM` | `'groups'` | Claim name containing group memberships |
| `resolveOidcAccess` | `allowedGroups` / `OIDC_ALLOWED_GROUPS` | `[]` | Accepts CSV or JSON array `["a","b"]`; mistyped values throw `OidcError` |
| `resolveOidcAccess` | `roleMapping` / `OIDC_ROLE_MAPPING` | `{}` | `'admin'` wins over other mapped roles regardless of group order |
| `resolveOidcAccess` | `defaultRole` / `OIDC_DEFAULT_ROLE` | `'user'` | `'none'` (any case) or `null` disables default role (`no_role` denial) |
| `resolveOidcAccess` | `firstUserAdmin` / `OIDC_FIRST_USER_ADMIN`, `isFirstUser` | `false` | Promotion requires both enabled promotion and `isFirstUser: true`; allowed groups are checked first. Explicit `firstUserAdmin: false` overrides env |
| `deriveKeyRole` | `scopes`, `service` | `'user'` | Returns `'admin'` only when `scopes` includes `'<service>:admin'` |

### What changes for users

- The first OIDC user is no longer promoted to `'admin'` unless `OIDC_FIRST_USER_ADMIN=true` is explicitly configured.
- Setting `OIDC_DEFAULT_ROLE=none` denies users who have no mapped group (`reason: 'no_role'`).
- API keys only receive `'admin'` role when they explicitly carry `'<service>:admin'`.

### How to go back

- Set `OIDC_FIRST_USER_ADMIN=true` and supply `isFirstUser: true` (or an `isFirstUser` predicate to `createOidcHandlers`) if automatic first-user promotion is required. Remove the example's explicit `firstUserAdmin: false` to honor env; handlers otherwise assume no user is first.
- Set `OIDC_DEFAULT_ROLE=user` (or omit it) to restore default `'user'` access for authenticated OIDC users without a mapped group.

---

## 5. Keys

### Old code pattern in our services

Services previously implemented custom `api_keys` SQL queries, used custom prefixes or HMAC peppers without core support, omitted expiration/owner-active checks, or called `af-keys` a second time for role/group metadata.

### Core call that replaces it

Use `authenticateApiKey`, `createDbApiKeyStore`, `createApiKeyRoutes`, `getEnvAfKeysClient`, `apiKeyAuthToMcp`, `sha256`, and `hmacSha256` from `@agent-fabric/core/auth`:

```ts
import {
  apiKeyAuthToMcp,
  authenticateApiKey,
  createApiKeyRoutes,
  createDbApiKeyStore,
  getEnvAfKeysClient,
  hmacSha256,
  sha256,
  type Actor,
} from '@agent-fabric/core/auth';
import type { AsyncRateLimiter } from '@agent-fabric/core/cache';
import type { DbClient } from '@agent-fabric/core/db';

export function setupApiKeys(
  client: DbClient,
  limiter: AsyncRateLimiter,
  pepper: string | undefined,
  authenticateSession: (request: Request) => Promise<Actor | null>,
) {
  const keyStore = createDbApiKeyStore(client, {
    service: 'example',
    tenantId: 'default',
  });

  const afKeys = getEnvAfKeysClient(process.env, {
    acceptWildcardGrants: false,
  });

  async function authenticateKey(request: Request) {
    const result = await authenticateApiKey(request, {
      service: 'example',
      localKeyPrefixes: ['example_live_', 'ex_live_'],
      hashers: pepper ? [sha256, hmacSha256(pepper)] : [sha256],
      store: keyStore,
      afKeys,
      rateLimiter: limiter,
      onStoreError: 'open',
      grantMode: 'intersect',
      onTouchError: (err) => console.warn('touchLastUsed failed:', err),
    });

    if (!result.ok) {
      // result.reason: 'introspection_throttled' | 'key_limit' | 'expired' | 'revoked' | 'owner_inactive' | 'unknown' | 'unavailable'
      return { ok: false as const, mcpError: apiKeyAuthToMcp(result) };
    }
    return { ok: true as const, actor: result };
  }

  const keyRoutes = createApiKeyRoutes({
    store: keyStore,
    authenticate: authenticateSession,
    allowedScopes: ['example:read', 'example:write', 'example:admin'],
    canManageAll: (actor) => actor.roles?.includes('admin') ?? false,
    basePath: '/api/keys',
  });

  return { keyStore, authenticateKey, keyRoutes };
}
```

### Settings and options with defaults

| Symbol / Env | Option / Setting | Default | Notes |
| --- | --- | --- | --- |
| `authenticateApiKey` | `service`, `localKeyPrefixes`, `hashers`, `headers` | `['<service>_live_']`, `[sha256]`, `['bearer']` | `hashers` are tried in order (`sha256`, `hmacSha256(pepper)`) |
| `authenticateApiKey` | `grantMode`, `onStoreError`, `onTouchError` | `'intersect'`, `'open'`, warning log | `'intersect'` uses scope matching and keeps central grants when no local grants exist, so local rows cannot widen central `af_live_*` grants; `'additive'` extends returned `grants` only, not `scopes`. `onStoreError` controls rate-limiter failures only; key-store read errors propagate. `touchLastUsed` errors never reject |
| `authenticateApiKey` | Refusal `reason`, accepted `role` / `groups` | — | `reason`: `'introspection_throttled' \| 'key_limit' \| 'expired' \| 'revoked' \| 'owner_inactive' \| 'unknown' \| 'unavailable'` |
| `getEnvAfKeysClient` | `AF_KEYS_URL`, `AF_KEYS_INTROSPECT_TOKEN`, `acceptWildcardGrants` | `acceptWildcardGrants: false` | Returns `null` if either env value is missing; otherwise one cached client per configuration. Drops service-map `'*'` grants unless `acceptWildcardGrants: true` |
| `getEnvAfKeysClient` | `ttlMs`, `staleIfErrorMs`, `negativeTtlMs`, `introspectionRpm`, `timeoutMs`, `maxRetries` overrides | `30_000`, `30_000`, `0`, `60`, `5_000`, `1` | Fresh + stale acceptance capped at 60s and key expiry. Previously active answers may authorize during bounded outages/throttling; otherwise unavailable returns `503`, client introspection throttle `429`, with `Retry-After` |
| `createDbApiKeyStore` | `service`, `tenantId`, `hasher`, `hashKind`, `prefixLength` | required service; `'default'`, `hashApiKey`, `'sha256'`, `16` | Service must be nonempty and not `'af'`; custom hasher defaults `hashKind` to `null`. Default prefix grows for long service names to hold 6 random characters after `_live_`. Plaintext `key` is returned only by `create()` |
| `createApiKeyRoutes` | `store`, `authenticate`, `allowedScopes`, `canManageAll`, `audit`, `basePath`, `csrf`, `service` | `canManageAll: false`, `basePath: '/api/keys'`, `csrf: {}` | Explicit actor scopes/grants must cover requested scopes (`'*'` covers all; when `service` is set, `<service>:admin` counts as `canManageAll` and may grant `<service>:*` scopes); actors without either may grant allowlisted scopes only with `canManageAll`. Explicit empty arrays deny nonempty grants even for admins. Revoke hides foreign keys/tenants with `404`; mismatched store tenant yields an empty list on GET and `403` on create |

Integration details:

- `GET /api/keys` lists live keys only, 50 at a time. `limit` raises this to at most 200, `cursor` (from `nextCursor`) fetches the next page, `q` (at most 200 characters, else `400 invalid_request`) searches name and prefix ignoring case, and `include=inactive` adds revoked and expired keys. Keep `q` and `include` the same while paging.
- Pass `tenantId` explicitly to `createDbApiKeyStore` to scope authentication reads and last-used writes. Without it, create/list/revoke use `'default'`, but `findByHash` and `touchLastUsed` are not tenant-filtered.
- The example's `actor: result` is an API-key authentication result, not an `Actor`: it has optional singular `role`/`subject`, not `roles`. Construct an `Actor` explicitly when needed; local-key roles require derivation. Route-created keys default `userId` to `null` and record `createdBy`, but local-key authentication uses `subject`/`userId`, not `createdBy`, so subject may be absent.
- `apiKeyAuthToMcp` returns an MCP authentication value/rejection, not an HTTP response; MCP routes apply its status and `Retry-After`. Success uses `scopes`, not additive local `grants`, and does not forward role/groups.

### What changes for users

- Expired keys and keys belonging to inactive owners are rejected (`reason: 'expired' | 'owner_inactive'`).
- Wildcard `'*'` grants from `af-keys` are dropped by default unless `acceptWildcardGrants: true` is set.
- `apiKeyAuthToMcp` maps rate-limited keys to `429` with `Retry-After`.

### How to go back

- Pass `grantMode: 'additive'` if a service temporarily relies on local rows extending central `af_live_*` grants. This does not extend returned `scopes` or MCP authorization via `apiKeyAuthToMcp`.
- Pass `acceptWildcardGrants: true` to `getEnvAfKeysClient` if a service still depends on wildcard `'*'` grants from `af-keys`.
- Pass `localKeyPrefixes` and `hashers: [sha256, hmacSha256(pepper)]` so existing service-specific keys continue authenticating without re-issuing.
