export {
  DEFAULT_CLOCK_SKEW_SECONDS,
  DEFAULT_OIDC_REQUEST_TIMEOUT_MS,
  DEFAULT_USERINFO_TIMEOUT_MS,
  DISCOVERY_CACHE_MS,
  OidcError,
  SUPPORTED_ALGORITHMS,
  WELL_KNOWN_PATH,
  buildOidcRevocationRequest,
  createOidcClient,
  createPkcePair,
  createRandomToken,
  extractGroups,
  identityFromClaims,
  mapRoles,
  mergeUserInfoClaims,
  parseAllowedGroups,
  parseDefaultRole,
  parseRoleMapping,
  resolveOidcConfig,
  revokeOidcToken,
  verifyIdToken,
  verifyJwtSignature,
} from './oidc.js';
export type {
  AuthorizationRequest,
  AuthorizationRequestResult,
  BuildOidcRevocationRequestInput,
  ExchangeAndVerifyInput,
  ExchangeAndVerifyResult,
  IdTokenClaims,
  IdentityOptions,
  Jwk,
  Jwks,
  OidcClient,
  OidcClientOptions,
  OidcConfig,
  OidcDiscoveryDocument,
  OidcRevocationRequest,
  OidcSigningAlgorithm,
  OidcTokenAuthMethod,
  OidcTokenTypeHint,
  PkcePair,
  RevokeOidcTokenInput,
  TokenResponse,
  UserInfoClaims,
  VerifiedIdentity,
  VerifyJwtOptions,
} from './oidc.js';

export {
  DEFAULT_SCRYPT_PARAMS,
  LocalUserConflictError,
  LocalUserLastAdminError,
  LocalUserNotFoundError,
  LocalUserReadOnlyError,
  PASSWORD_HASH_PREFIX,
  SET_PASSWORD_CAS_MARKER,
  authenticateLocalUser,
  bootstrapFirstRunAdmin,
  checkLocalSessionRevocation,
  createCompositeLocalUserStore,
  createEnvLocalAdminStore,
  createLocalSessionAuthenticator,
  createLocalUserSession,
  getEnvLocalAdmin,
  hasEnvLocalAdmin,
  hasLocalUserSource,
  hasLocalUserSourceAsync,
  hashPassword,
  isBreakGlassUsername,
  isLocalAdminEnabled,
  needsFirstRunBootstrap,
  needsPasswordRehash,
  parsePasswordHash,
  resolveLocalUserBySubject,
  revokeLocalUserSession,
  scryptMaxmem,
  toPublicLocalUser,
  verifyPassword,
} from './local.js';
export type {
  AuthenticateLocalOptions,
  CompositeLocalUserStoreOptions,
  FirstRunBootstrapOptions,
  FirstRunStore,
  HasLocalUserSourceOptions,
  LocalAdminCredentials,
  LocalSessionActor,
  LocalSessionAuthenticatorOptions,
  LocalSessionRevocationInfo,
  LocalUserCreateInput,
  LocalUserRecord,
  LocalUserRole,
  LocalUserStore,
  LocalUserUpdateInput,
  PublicLocalUser,
  ScryptParams,
  SetPasswordCasMarker,
  SetPasswordOptions,
  VerifyPasswordOptions,
} from './local.js';

export { createLocalAuthHelpers } from './localHelpers.js';
export type { LocalAuthHelpersOptions, LocalAuthHelpers } from './localHelpers.js';
export { createDbLocalUserStore, resolveLocalUserStore } from './localDb.js';
export type { DbLocalUserStoreOptions, ResolveLocalUserStoreOptions } from './localDb.js';

export {
  DEFAULT_LOCAL_USERS_ADMIN_RPM,
  DEFAULT_LOCAL_USERS_RATE_LIMIT_WINDOW_MS,
  DEFAULT_MAX_PASSWORD_LENGTH,
  DEFAULT_MIN_PASSWORD_LENGTH,
  DEFAULT_SELF_PASSWORD_RPM,
  MAX_USERNAME_LENGTH,
  createLocalUsersHandlers,
  createLocalUsersRouter,
  handleCreateLocalUser,
  handleListLocalUsers,
  handleResetLocalUserPassword,
  handleSelfPasswordChange,
  handleUpdateLocalUser,
  resetLocalUsersRateLimit,
} from './localUsersRoutes.js';
export type {
  LocalUsersHandlers,
  LocalUsersRouteOptions,
  LocalUsersRouterOptions,
} from './localUsersRoutes.js';

export {
  DEFAULT_LOCAL_LOGIN_GLOBAL_RPM,
  DEFAULT_LOCAL_LOGIN_RPM,
  DEFAULT_LOCAL_LOGIN_WINDOW_MS,
  MAX_BUCKET_USERNAME_CHARS,
  assertTrustProxy,
  clientIp,
  clientIpHash,
  createLocalLoginThrottler,
  getLoginCapabilities,
  isLocalLoginEnabled,
  localLoginThrottleHeaders,
  localLoginThrottleResponse,
  resolveClientAddress,
  resetLocalLoginThrottle,
  throttleLocalLogin,
  throttleLocalLoginAsync,
} from './login.js';
export type {
  AsyncLocalLoginThrottleOptions,
  ClientIpInput,
  ClientIpOptions,
  LoginCapabilities,
  LocalLoginThrottle,
  LocalLoginThrottleOptions,
  LocalLoginThrottler,
  LocalLoginThrottlerOptions,
} from './login.js';

export {
  DEFAULT_FAILED_ATTEMPT_WINDOW_MS,
  createFailedAttemptLimiter,
} from './failedAttempts.js';
export type {
  CreateFailedAttemptLimiterOptions,
  FailedAttemptCallOptions,
  FailedAttemptLimiter,
  FailedAttemptResult,
} from './failedAttempts.js';

export {
  DEFAULT_INTROSPECTION_STALE_IF_ERROR_MS,
  DEFAULT_INTROSPECTION_TIMEOUT_MS,
  DEFAULT_INTROSPECTION_TTL_MS,
  DEFAULT_INTROSPECTION_UNAVAILABLE_RETRY_AFTER_SECONDS,
  DEFAULT_KEY_PREFIX_LENGTH,
  DEFAULT_LIMITER_MAX_KEYS,
  MAX_INTROSPECTION_STALENESS_MS,
  DEFAULT_API_KEY_HEADERS,
  RateLimiter,
  afKeysIntrospectionFailure,
  apiKeyAuthHeaders,
  apiKeyAuthToMcp,
  authenticateApiKey,
  createAfKeysClient,
  createAfKeysWebhookAllowedCheck,
  createInMemoryApiKeyStore,
  generateApiKey,
  getEnvAfKeysClient,
  hashApiKey,
  keyPrefix,
} from './apiKeys.js';
export { hmacSha256, sha256 } from './apiKeys.js';
export type {
  AfKeyResolver,
  AfKeysActiveIntrospection,
  AfKeysClient,
  AfKeysClientOptions,
  AfKeysInactiveIntrospection,
  AfKeysInactiveReason,
  AfKeysIntrospectOptions,
  AfKeysIntrospection,
  AfKeysIntrospectionResult,
  AfKeysTriStateClient,
  AfKeysUnavailableIntrospection,
  AfKeysIntrospectionFailure,
  AfKeysIntrospectionStatus,
  AfKeysUnavailable,
  AfKeysUnavailableReason,
  AfKeysWebhookAllowedCheckOptions,
  ApiKeyAuthOptions,
  ApiKeyMcpRejection,
  ApiKeyAuthResult,
  ApiKeyHasher,
  ApiKeyRecord,
  ApiKeyStore,
  GeneratedApiKey,
  RateLimitDecision,
  RateLimitInfo,
  ApiKeyHeader,
} from './apiKeys.js';

export { createDbApiKeyStore } from './apiKeysDb.js';
export { DEAD_API_KEY_RETENTION_DAYS, purgeDeadApiKeys } from './apiKeyPurge.js';
export type { PurgeDeadApiKeysOptions } from './apiKeyPurge.js';
export type {
  CreateDbApiKeyInput,
  CreatedApiKey,
  DbApiKeyRecord,
  DbApiKeyStore,
  DbApiKeyStoreOptions,
  ListDbApiKeysOptions,
  PublicApiKeyRecord,
} from './apiKeysDb.js';

export {
  AUTH_MODE_ENV,
  AuthConfigurationError,
  hasLocalAuth,
  isOpenDevMode,
  requireAuthConfigured,
  resolveAuthMode,
} from './mode.js';
export type { AuthMode, AuthModeOptions, AuthModeResolution } from './mode.js';

export {
  SESSION_COOKIE_PREFIX,
  SESSION_COOKIE_SUFFIX,
  SESSION_TOKEN_VERSION,
  assertProductionAuthSecrets,
  clearSessionCookie,
  createLogoutHandler,
  createSessionManager,
  deriveSessionKey,
  getSessionSecret,
  isSecureCookie,
  readSession,
  resolveSessionSecret,
  serializeSessionCookie,
  sessionCookieName,
  sessionServiceSlug,
  signSessionToken,
  verifySessionToken,
} from './session.js';
export type {
  AsyncSessionManager,
  DefaultSessionUser,
  LogoutHandlerOptions,
  LogoutHandlerSyncOptions,
  LogoutSessionRevocationOptions,
  ReadSessionOptions,
  ResolveSessionSecretOptions,
  SessionCookieOptions,
  SessionData,
  SessionManager,
  SessionOptions,
  SessionSignOptions,
  SessionTokenPayload,
  SessionTokenPurpose,
  SessionVerifierOptions,
  StatefulSessionOptions,
} from './session.js';

export {
  createRedisSessionStore,
  createSqlSessionStore,
  generateSessionId,
  hashSessionId,
} from './sessionStore.js';
export type {
  CreateSessionInput,
  RedisSessionStoreOptions,
  SessionRecord,
  SessionStore,
  SqlSessionStoreOptions,
} from './sessionStore.js';

export {
  CsrfError,
  assertCsrf,
  buildLoginAllowedOrigins,
  checkLoginCsrfAndMediaType,
  guardLoginRequest,
  hasSessionCookie,
  isBearerAuthenticated,
  checkCsrf,
} from './csrf.js';
export type { CsrfConfig, LoginCsrfGuardOptions } from './csrf.js';

export {
  DEFAULT_TENANT_ID,
  SYSTEM_ADMIN_ACTOR,
  actorFromAuth,
  authenticateCoreRouteActor,
  createActor,
  normalizeTenantId,
  type Actor,
  type AuthenticateCoreRouteActorOptions,
  type SessionActor,
  type SessionAuthInput,
} from './actor.js';

export { authenticateActor } from './requestActor.js';
export type { AuthenticateActorOptions } from './requestActor.js';

export { getCookie, parseBearer, parseCookies } from './util.js';

export {
  buildAuditLogRow,
  createAuditWriter,
  createInMemoryAuditStore,
  writeAuditLog,
} from './audit.js';
export type {
  AuditEntryInput,
  AuditLogRow,
  AuditExtraColumns,
  AuditStore,
  WriteAuditLogOptions,
} from './audit.js';

export { deriveKeyRole, resolveOidcAccess } from './access.js';
export type {
  OidcAccessReason,
  OidcAccessResult,
  OidcAccessSettings,
} from './access.js';

export { safeReturnPath } from './returnPath.js';

export {
  DEFAULT_OIDC_TX_COOKIE_SUFFIX,
  DEFAULT_OIDC_TX_TTL_SECONDS,
  createOidcHandlers,
} from './oidcHandlers.js';
export type {
  OidcHandlerPaths,
  OidcHandlers,
  OidcHandlersOptions,
  OidcOnUserResult,
} from './oidcHandlers.js';

export { upsertOidcUser } from './oidcUsers.js';
export type { OidcUserRecord, OidcUserUpsertInput } from './oidcUsers.js';

export { createOidcRoutes } from './oidcRoutes.js';
export type { OidcRoutesOptions } from './oidcRoutes.js';

export {
  createLocalLoginHandler,
  createLoginCapabilitiesHandler,
  createSessionInfoHandler,
} from './routes.js';
export type {
  AuthUserLike,
  LocalLoginCredentials,
  LocalLoginHandlerOptions,
  LocalLoginSignedInContext,
  LocalLoginThrottleOption,
  LoginCapabilitiesHandlerOptions,
  RouteLoginCapabilities,
  SessionInfoHandlerOptions,
  SessionInfoResponse,
  SessionInfoUser,
} from './routes.js';

export {
  createApiKeyHandlers,
  createApiKeyRoutes,
  handleCreateApiKey,
  handleDeleteApiKey,
  handleListApiKeys,
  handleRevokeApiKey,
} from './apiKeyRoutes.js';
export type {
  ApiKeyAuditSink,
  ApiKeyCreateRouteItem,
  ApiKeyDeleteRouteItem,
  ApiKeyHandlers,
  ApiKeyRouteAction,
  ApiKeyRouteItem,
  ApiKeyRouteResponsePayload,
  ApiKeyRoutesOptions,
  ApiKeyScopeRule,
} from './apiKeyRoutes.js';

export { createDbPreferencesStore } from './preferencesStore.js';
export type { PreferencesOwner, PreferencesStore } from './preferencesStore.js';
export {
  buildPreferencesOpenApiRoutes,
  createPreferencesHandlers,
  createPreferencesRoutes,
} from './preferencesRoutes.js';
export type {
  Preferences,
  PreferencesHandlers,
  PreferencesRouteAction,
  PreferencesRoutesOptions,
  PreferencesUser,
} from './preferencesRoutes.js';

export { createAuditRoutes, handleListAudit } from './auditRoutes.js';
export type {
  AuditRouteItem,
  AuditRoutesOptions,
  AuditRoutesResponsePayload,
} from './auditRoutes.js';

export { resolvePublicUrl } from './publicUrl.js';
export type { PublicUrlRequestInput, ResolvePublicUrlOptions } from './publicUrl.js';
export { createCatchAllRoute, type CatchAllRoute } from './routeSupport.js';
export { createOidcTestHandler } from './oidcTestHandler.js';
export type { OidcTestHandlerOptions } from './oidcTestHandler.js';
export { renderOAuthConsentPage } from './consentPage.js';
export type {
  OAuthConsentPageOptions,
  OAuthConsentPageScope,
  OAuthConsentPageTarget,
} from './consentPage.js';
