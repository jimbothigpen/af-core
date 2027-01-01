/**
 * Consolidation adapter rule for `af-verify` (consolidation spec §6).
 *
 * After `@agent-fabric/core` owns a module, a service must not keep a full
 * private copy. A service file at an adapter path is allowed only when it is a
 * thin adapter: it carries the `af-verify-adapter` marker, every runtime export
 * re-exports or delegates to `@agent-fabric/core` (or a subpath), and it stays
 * within both the statement budget and the spec's ≤50-line adapter budget.
 *
 * The check is opt-in until the rsch/wiki/mmry swaps land: pass
 * `--checks adapters` (or `--only adapters`) to run it. It then becomes part of
 * the default gate in a later release.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, relative, sep } from 'node:path';
import type tsNamespace from 'typescript';
import type { CheckFn, CheckResult } from './exec.js';

const require = createRequire(import.meta.url);
let cachedTs: typeof tsNamespace | undefined;

/** Loads the TypeScript compiler lazily so non-adapter CLI subcommands avoid loading it. */
function getTs(): typeof tsNamespace {
  cachedTs ??= require('typescript') as typeof tsNamespace;
  return cachedTs;
}

/** Comment marker that declares a file an intentional core adapter. */
export const ADAPTER_MARKER = 'af-verify-adapter';

/** Core package the adapter must import. */
export const ADAPTER_PACKAGE = '@agent-fabric/core';

/** Maximum adapter length from consolidation spec §1. */
export const MAX_ADAPTER_LINES = 50;

/** Maximum statements in an adapter, so that squeezed formatting does not beat the line budget. */
export const MAX_ADAPTER_STATEMENTS = 20;

/** Next.js route segment config: literal settings a route adapter has to declare itself. */
const ROUTE_CONFIG_EXPORTS = new Set([
  'dynamic',
  'dynamicParams',
  'revalidate',
  'fetchCache',
  'runtime',
  'preferredRegion',
  'maxDuration',
]);

/** Exact files that must be adapters once core owns the module. */
export const ADAPTER_FILES: readonly string[] = [
  'src/lib/auth/oidc.ts',
  'src/lib/auth/session.ts',
  'src/lib/auth/apiKeys.ts',
  'src/lib/auth/apiKeyRoutes.ts',
  'src/lib/auth/csrf.ts',
  'src/lib/auth/mode.ts',
  'src/lib/auth/actor.ts',
  'src/lib/auth/audit.ts',
  'src/lib/auth/auditRoutes.ts',
  'src/lib/db/audit.ts',
  'src/lib/db/client.ts',
  'src/lib/config/secrets.ts',
  'src/lib/utils/urlSecurity.ts',
];

/**
 * Directory roots whose every file must be an adapter.
 *
 * `src/lib/models/providers/**` is Tier 3 (extracted in the `@agent-fabric/models`
 * 4.4 release), so it is intentionally excluded here; flip this on when the
 * provider layer moves out of core-adapter scope.
 */
export const ADAPTER_DIRS: readonly string[] = [];

export type AdapterSeverity = 'error' | 'warning';
export type ServiceMode = 'auto' | 'next' | 'single-package' | 'non-next';

export interface AdapterCheckOptions {
  /** When `true`, R01-R25 copy findings fail the check instead of emitting warnings. */
  strictAdapters?: boolean;
  /** Service layout mode (`auto` detects Next.js vs single-package/non-Next). */
  mode?: ServiceMode;
}

export interface CopyRule {
  /** Topic ID (`R01`..`R25`). */
  topic: string;
  /** Relative file name glob patterns. */
  filePatterns: readonly string[];
  /** Exported symbol names that indicate a private copy. */
  exportedNames: readonly string[];
  /** Core package/subpath replacement. */
  coreReplacement: string;
}

export interface AdapterFinding {
  file: string;
  reason: string;
  severity?: AdapterSeverity;
  topic?: string;
  coreReplacement?: string;
  matchedExports?: string[];
}

/** R01-R25 copy-detection rules mapping file name patterns and exports to `@agent-fabric/core` replacements. */
export const COPY_RULES: readonly CopyRule[] = [
  {
    topic: 'R01',
    filePatterns: ['**/csrf.{ts,tsx,js,jsx,mjs,cjs}', '**/*csrf*.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['assertCsrf', 'checkCsrf', 'verifyCsrf', 'validateCsrf', 'csrfCheck', 'withCsrf', 'checkLoginCsrfAndMediaType', 'guardLoginRequest'],
    coreReplacement: '@agent-fabric/core/auth (assertCsrf, checkCsrf, checkLoginCsrfAndMediaType)',
  },
  {
    topic: 'R02',
    filePatterns: ['**/session.{ts,tsx,js,jsx,mjs,cjs}', '**/*session*.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createSession', 'getSession', 'verifySession', 'destroySession', 'clearSession', 'parseSessionCookie', 'signSessionToken'],
    coreReplacement: '@agent-fabric/core/auth (createSessionManager, createSessionCookie, clearSessionCookie)',
  },
  {
    topic: 'R03',
    filePatterns: ['**/oidc.{ts,tsx,js,jsx,mjs,cjs}', '**/*oidc*.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createOidcClient', 'verifyIdToken', 'verifyJwtSignature', 'exchangeCode', 'buildAuthorizationUrl', 'createPkcePair', 'resolveOidcConfig'],
    coreReplacement: '@agent-fabric/core/auth (createOidcClient, resolveOidcConfig, verifyIdToken)',
  },
  {
    topic: 'R04',
    filePatterns: ['**/roles.{ts,tsx,js,jsx,mjs,cjs}', '**/rbac.{ts,tsx,js,jsx,mjs,cjs}', '**/auth/claims.{ts,tsx,js,jsx,mjs,cjs}', '**/auth/groups.{ts,tsx,js,jsx,mjs,cjs}', '**/auth/mode.{ts,tsx,js,jsx,mjs,cjs}', '**/auth/actor.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['mapRoles', 'parseRoleMapping', 'extractGroups', 'identityFromClaims', 'resolveUserRole', 'isGroupAllowed', 'resolveAuthMode', 'requireAuthConfigured', 'isOpenDevMode', 'createActor', 'normalizeTenantId', 'authenticateActor'],
    coreReplacement: '@agent-fabric/core/auth (mapRoles, parseRoleMapping, extractGroups, identityFromClaims, resolveAuthMode, createActor, authenticateActor)',
  },
  {
    topic: 'R05',
    filePatterns: ['**/localUsers.{ts,tsx,js,jsx,mjs,cjs}', '**/local-users.{ts,tsx,js,jsx,mjs,cjs}', '**/localAuth.{ts,tsx,js,jsx,mjs,cjs}', '**/passwords.{ts,tsx,js,jsx,mjs,cjs}', '**/auth/local.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['hashPassword', 'verifyPassword', 'authenticateLocalUser', 'bootstrapFirstRunAdmin', 'createLocalUserStore', 'getEnvLocalAdmin'],
    coreReplacement: '@agent-fabric/core/auth (hashPassword, verifyPassword, authenticateLocalUser, bootstrapFirstRunAdmin)',
  },
  {
    topic: 'R06',
    filePatterns: ['**/apiKeys.{ts,tsx,js,jsx,mjs,cjs}', '**/api-keys.{ts,tsx,js,jsx,mjs,cjs}', '**/afKeys.{ts,tsx,js,jsx,mjs,cjs}', '**/af-keys.{ts,tsx,js,jsx,mjs,cjs}', '**/apiKeyRoutes.{ts,tsx,js,jsx,mjs,cjs}', '**/api-key-routes.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['verifyApiKey', 'authenticateApiKey', 'hashApiKey', 'generateApiKey', 'introspectApiKey', 'createAfKeysClient', 'getEnvAfKeysClient', 'createDbApiKeyStore', 'createApiKeyRoutes', 'createApiKeyHandlers', 'handleListApiKeys', 'handleCreateApiKey', 'handleRevokeApiKey', 'handleDeleteApiKey'],
    coreReplacement: '@agent-fabric/core/auth (createAfKeysClient, getEnvAfKeysClient, authenticateApiKey, createDbApiKeyStore, createApiKeyRoutes)',
  },
  {
    topic: 'R07',
    filePatterns: ['**/rateLimit.{ts,tsx,js,jsx,mjs,cjs}', '**/rate-limit.{ts,tsx,js,jsx,mjs,cjs}', '**/rateLimiter.{ts,tsx,js,jsx,mjs,cjs}', '**/locks.{ts,tsx,js,jsx,mjs,cjs}', '**/distributedLock.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['RateLimiter', 'createRateLimiter', 'checkRateLimit', 'acquireLock', 'releaseLock', 'withLock'],
    coreReplacement: '@agent-fabric/core/auth (RateLimiter) or @agent-fabric/core/cache',
  },
  {
    topic: 'R08',
    filePatterns: ['**/secretStrength.{ts,tsx,js,jsx,mjs,cjs}', '**/validateSecret.{ts,tsx,js,jsx,mjs,cjs}', '**/config/validation.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['validateSecret', 'isPlaceholderSecret', 'requireValidSecretEnv', 'checkSecretStrength'],
    coreReplacement: '@agent-fabric/core/config (validateSecret, isPlaceholderSecret, requireValidSecretEnv)',
  },
  {
    topic: 'R09',
    filePatterns: ['**/env.{ts,tsx,js,jsx,mjs,cjs}', '**/envSecrets.{ts,tsx,js,jsx,mjs,cjs}', '**/config/env.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['getEnvOrFile', 'requireEnvOrFile', 'getEnvBool', 'getEnvInt', 'readSecretFile'],
    coreReplacement: '@agent-fabric/core/config (getEnvOrFile, requireEnvOrFile, getEnvBool, getEnvInt)',
  },
  {
    topic: 'R10',
    filePatterns: ['**/db/client.{ts,tsx,js,jsx,mjs,cjs}', '**/db/migrate.{ts,tsx,js,jsx,mjs,cjs}', '**/db/migrations.{ts,tsx,js,jsx,mjs,cjs}', '**/db/tenant.{ts,tsx,js,jsx,mjs,cjs}', '**/db/pagination.{ts,tsx,js,jsx,mjs,cjs}', '**/db/topology.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createDbClient', 'resolveBackend', 'runAdvisoryMigrations', 'withTransaction', 'withTenant', 'encodeCursor', 'decodeCursor', 'resolveHaTopology'],
    coreReplacement: '@agent-fabric/core/db (createDbClient, runAdvisoryMigrations, withTransaction, withTenant)',
  },
  {
    topic: 'R11',
    filePatterns: ['**/config/secrets.{ts,tsx,js,jsx,mjs,cjs}', '**/config/manager.{ts,tsx,js,jsx,mjs,cjs}', '**/config/crypto.{ts,tsx,js,jsx,mjs,cjs}', '**/secrets/openbao.{ts,tsx,js,jsx,mjs,cjs}', '**/secrets/local.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['ConfigManager', 'encryptSecret', 'decryptSecret', 'redactSecrets', 'createSecretStore', 'createOpenBaoClient'],
    coreReplacement: '@agent-fabric/core/config (ConfigManager, encryptSecret, decryptSecret) and @agent-fabric/core/secrets',
  },
  {
    topic: 'R12',
    filePatterns: ['**/httpErrors.{ts,tsx,js,jsx,mjs,cjs}', '**/apiError.{ts,tsx,js,jsx,mjs,cjs}', '**/securityHeaders.{ts,tsx,js,jsx,mjs,cjs}', '**/bodyLimit.{ts,tsx,js,jsx,mjs,cjs}', '**/publicError.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['publicError', 'applySecurityHeaders', 'buildSecurityHeaders', 'readJsonWithLimit', 'readBodyWithLimit', 'BodyTooLargeError'],
    coreReplacement: '@agent-fabric/core/ops (publicError, applySecurityHeaders, readJsonWithLimit)',
  },
  {
    topic: 'R13',
    filePatterns: ['**/mcp/server.{ts,tsx,js,jsx,mjs,cjs}', '**/mcp/skills.{ts,tsx,js,jsx,mjs,cjs}', '**/mcp/budget.{ts,tsx,js,jsx,mjs,cjs}', '**/mcp/oauth.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createMcpHandler', 'createLazyMcpGatewayHandler', 'createSkillProvider', 'applyOutputBudget', 'buildProtectedResourceMetadata'],
    coreReplacement: '@agent-fabric/core/mcp (createMcpHandler, createSkillProvider, applyOutputBudget)',
  },
  {
    topic: 'R14',
    filePatterns: ['**/mcp/client.{ts,tsx,js,jsx,mjs,cjs}', '**/mcpClient.{ts,tsx,js,jsx,mjs,cjs}', '**/mcp-client.{ts,tsx,js,jsx,mjs,cjs}', '**/mcp/tools.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['loadMcpTools', 'callMcpTool', 'createMcpClient', 'connectMcpServer'],
    coreReplacement: '@agent-fabric/core/agent (loadMcpTools) and @agent-fabric/core/mcp',
  },
  {
    topic: 'R15',
    filePatterns: ['**/capabilities.{ts,tsx,js,jsx,mjs,cjs}', '**/openapi.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['buildCapabilitiesPayload', 'createCapabilitiesHandler', 'buildOpenApiSpec', 'createOpenApiHandler'],
    coreReplacement: '@agent-fabric/core/ops (buildCapabilitiesPayload, createCapabilitiesHandler)',
  },
  {
    topic: 'R16',
    filePatterns: ['**/health.{ts,tsx,js,jsx,mjs,cjs}', '**/ready.{ts,tsx,js,jsx,mjs,cjs}', '**/readiness.{ts,tsx,js,jsx,mjs,cjs}', '**/api/health/route.{ts,tsx,js,jsx,mjs,cjs}', '**/api/ready/route.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createHealthHandler', 'createReadyHandler', 'buildHealthPayload', 'buildReadyPayload'],
    coreReplacement: '@agent-fabric/core/ops (createHealthHandler, createReadyHandler)',
  },
  {
    topic: 'R17',
    filePatterns: ['**/ai/fallback.{ts,tsx,js,jsx,mjs,cjs}', '**/ai/embeddings.{ts,tsx,js,jsx,mjs,cjs}', '**/ai/reranker.{ts,tsx,js,jsx,mjs,cjs}', '**/ai/text.{ts,tsx,js,jsx,mjs,cjs}', '**/agent/runner.{ts,tsx,js,jsx,mjs,cjs}', '**/agent/sse.{ts,tsx,js,jsx,mjs,cjs}', '**/models/slotRunner.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createFallbackLLM', 'createEmbedder', 'createReranker', 'createAgentRunner', 'parseSse', 'encodeSseEvent', 'splitText', 'getTokenCount'],
    coreReplacement: '@agent-fabric/core/ai, @agent-fabric/core/agent, and @agent-fabric/models',
  },
  {
    topic: 'R18',
    filePatterns: ['**/urlSecurity.{ts,tsx,js,jsx,mjs,cjs}', '**/safeFetch.{ts,tsx,js,jsx,mjs,cjs}', '**/ssrf.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['safeFetch', 'assertPublicUrl', 'isBlockedAddress', 'resolveTarget', 'assertRedirectAllowed'],
    coreReplacement: '@agent-fabric/core/net (safeFetch, assertPublicUrl, isBlockedAddress)',
  },
  {
    topic: 'R19',
    filePatterns: ['**/cache/client.{ts,tsx,js,jsx,mjs,cjs}', '**/cache/config.{ts,tsx,js,jsx,mjs,cjs}', '**/redis.{ts,tsx,js,jsx,mjs,cjs}', '**/idempotency.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createCache', 'createCacheClient', 'buildRedisOptions', 'parseSentinelHosts', 'checkIdempotency'],
    coreReplacement: '@agent-fabric/core/cache (createCache, buildRedisOptions, parseSentinelHosts)',
  },
  {
    topic: 'R20',
    filePatterns: ['**/storage/s3.{ts,tsx,js,jsx,mjs,cjs}', '**/storage/local.{ts,tsx,js,jsx,mjs,cjs}', '**/blobStorage.{ts,tsx,js,jsx,mjs,cjs}', '**/objectStorage.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createBlobStorage', 'resolveS3StorageConfig', 'testS3Config', 'S3StorageProvider', 'LocalStorageProvider'],
    coreReplacement: '@agent-fabric/core/storage (createBlobStorage, resolveS3StorageConfig, testS3Config)',
  },
  {
    topic: 'R21',
    filePatterns: ['**/logger.{ts,tsx,js,jsx,mjs,cjs}', '**/redact.{ts,tsx,js,jsx,mjs,cjs}', '**/audit.{ts,tsx,js,jsx,mjs,cjs}', '**/auditLog.{ts,tsx,js,jsx,mjs,cjs}', '**/auditRoutes.{ts,tsx,js,jsx,mjs,cjs}', '**/audit-routes.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['createLogger', 'redactText', 'redactSensitiveText', 'redactSensitiveFields', 'writeAuditLog', 'createAuditWriter', 'createDbAuditStore', 'recordAudit', 'writeAudit', 'writeMutationAudit', 'createMutationAuditor', 'listAudit', 'createAuditRoutes', 'handleListAudit'],
    coreReplacement: '@agent-fabric/core/ops (createLogger, redactText) and @agent-fabric/core/db (createAuditRecorder, writeAudit, listAudit) and @agent-fabric/core/auth (createAuditRoutes)',
  },
  {
    topic: 'R22',
    filePatterns: ['**/local-users-panel.{ts,tsx,js,jsx}', '**/config-assistant-panel.{ts,tsx,js,jsx}', '**/assistant-chat.{ts,tsx,js,jsx}', '**/auth-gate.{ts,tsx,js,jsx}'],
    exportedNames: ['LocalUsersPanel', 'ConfigAssistantPanel', 'AssistantPage', 'AssistantChat', 'AuthGate', 'readAgentSse'],
    coreReplacement: '@agent-fabric/core/ui (LocalUsersPanel, AssistantPage, AssistantChat, AuthGate)',
  },
  {
    topic: 'R23',
    filePatterns: ['**/suite-shell.{ts,tsx,js,jsx}', '**/app-shell.{ts,tsx,js,jsx}', '**/theme-provider.{ts,tsx,js,jsx}', '**/confirm-dialog.{ts,tsx,js,jsx}', '**/settings-dialogue.{ts,tsx,js,jsx}', '**/api-keys-panel.{ts,tsx,js,jsx}', '**/audit-panel.{ts,tsx,js,jsx}'],
    exportedNames: ['SuiteShell', 'AppShell', 'ThemeProvider', 'ConfirmDialog', 'SettingsDialogue', 'ApiKeysPanel', 'AuditPanel', 'StatusPill'],
    coreReplacement: '@agent-fabric/core/ui (SuiteShell, ThemeProvider, ConfirmDialog, ApiKeysPanel, AuditPanel)',
  },
  {
    topic: 'R24',
    filePatterns: ['**/testing/oidc.{ts,tsx,js,jsx,mjs,cjs}', '**/testing/afKeys.{ts,tsx,js,jsx,mjs,cjs}', '**/testing/db.{ts,tsx,js,jsx,mjs,cjs}', '**/test-helpers.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['fakeOidcProvider', 'fakeAfKeys', 'temporaryDb'],
    coreReplacement: '@agent-fabric/core/testing (fakeOidcProvider, fakeAfKeys, temporaryDb)',
  },
  {
    topic: 'R25',
    filePatterns: ['**/utils/cx.{ts,tsx,js,jsx,mjs,cjs}', '**/utils/safeEqual.{ts,tsx,js,jsx,mjs,cjs}', '**/utils/userLabel.{ts,tsx,js,jsx,mjs,cjs}'],
    exportedNames: ['cx', 'safeEqual', 'userLabel'],
    coreReplacement: '@agent-fabric/core/ui (cx, userLabel) and @agent-fabric/core/config (safeEqual)',
  },
];

/** Packages that implement an OIDC client, replaced by `@agent-fabric/core/auth`. */
const OIDC_PACKAGES = /^(?:openid-client|next-auth|oidc-client-ts|passport-openidconnect)(?:\/|$)/;

/** The reason a source file holds its own OIDC client code (R26), else `undefined`. */
function findCustomOidc(source: string, filePath: string): string | undefined {
  if (!/openid-configuration|openid-client|next-auth|oidc-client-ts|passport-openidconnect/.test(source)) {
    return undefined;
  }
  const ts = getTs();
  let reason: string | undefined;
  const walk = (node: tsNamespace.Node): void => {
    if (reason) return;
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      const parent = node.parent;
      if (node.text.includes('/.well-known/openid-configuration')) {
        reason = 'does its own OIDC discovery';
      } else if (parent && (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && OIDC_PACKAGES.test(node.text)) {
        reason = `imports ${node.text}`;
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true));
  return reason;
}

/** Masked form of a source file: comments, regexes, template text, and JSX text neutralized. */
interface MaskedSource {
  /**
   * Source with comments, regexes, template literal text, and JSX text blanked
   * (preserving newlines), and string literals replaced by `\u0001<index>\u0002`.
   */
  text: string;
  /** String literal values by index. */
  strings: string[];
}

const STRING_TOKEN = /\u0001(\d+)\u0002/;

export { STRING_TOKEN };

function blankPreserveNewlines(slice: string): string {
  return slice.replace(/[^\r\n]/g, ' ');
}

function countErrorNodes(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): number {
  let count = 0;
  function walk(node: tsNamespace.Node): void {
    if ((node.flags & ts.NodeFlags.ThisNodeHasError) !== 0) count += 1;
    ts.forEachChild(node, walk);
  }
  walk(sf);
  return count;
}

function pickFewerErrors(
  ts: typeof tsNamespace,
  primary: tsNamespace.SourceFile,
  fallback: tsNamespace.SourceFile,
): tsNamespace.SourceFile {
  return countErrorNodes(ts, fallback) < countErrorNodes(ts, primary) ? fallback : primary;
}

function parseSource(ts: typeof tsNamespace, source: string, filePath?: string): tsNamespace.SourceFile {
  const ext = filePath ? extname(filePath).toLowerCase() : '';
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    return ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  }
  if (ext === '.tsx') {
    return ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  }
  if (ext === '.jsx') {
    return ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JSX);
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const jsxSf = ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JSX);
    if (countErrorNodes(ts, jsxSf) === 0) return jsxSf;
    const jsSf = ts.createSourceFile(filePath!, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    return pickFewerErrors(ts, jsxSf, jsSf);
  }
  const tsxSf = ts.createSourceFile(filePath ?? 'source.tsx', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  if (countErrorNodes(ts, tsxSf) === 0) return tsxSf;
  const tsSf = ts.createSourceFile(filePath ?? 'source.ts', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  return pickFewerErrors(ts, tsxSf, tsSf);
}

/**
 * Masks comments, regex literals, template literal text, JSX text, and string
 * literals using TypeScript's parser and scanner while preserving line/column layout.
 */
function maskSource(source: string, filePath?: string): MaskedSource {
  const ts = getTs();
  const sf = parseSource(ts, source, filePath);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, sf.languageVariant, source);
  const strings: string[] = [];
  const chunks: string[] = [];
  let cursor = 0;

  function maskTrivia(from: number, to: number): void {
    if (from >= to) return;
    scanner.setText(source, from, to - from);
    while (scanner.getTokenPos() < to) {
      const tok = scanner.scan();
      if (tok === ts.SyntaxKind.EndOfFileToken) break;
      const start = scanner.getTokenStart();
      const end = Math.min(scanner.getTextPos(), to);
      if (
        tok === ts.SyntaxKind.SingleLineCommentTrivia ||
        tok === ts.SyntaxKind.MultiLineCommentTrivia ||
        tok === ts.SyntaxKind.ShebangTrivia
      ) {
        if (start > cursor) chunks.push(source.slice(cursor, start));
        chunks.push(blankPreserveNewlines(source.slice(start, end)));
        cursor = end;
      }
      if (end >= to) break;
    }
    if (to > cursor) {
      chunks.push(source.slice(cursor, to));
      cursor = to;
    }
  }

  function visit(node: tsNamespace.Node): void {
    const kind = node.kind;
    // JSDoc nodes live inside leading trivia; skip descending so maskTrivia blanks the entire comment.
    if (kind === ts.SyntaxKind.JSDoc) return;

    if (
      ts.isStringLiteral(node) ||
      kind === ts.SyntaxKind.RegularExpressionLiteral ||
      kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
      kind === ts.SyntaxKind.TemplateHead ||
      kind === ts.SyntaxKind.TemplateMiddle ||
      kind === ts.SyntaxKind.TemplateTail ||
      kind === ts.SyntaxKind.JsxText ||
      kind === ts.SyntaxKind.JsxTextAllWhiteSpaces
    ) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      maskTrivia(cursor, start);
      const raw = source.slice(start, end);
      if (ts.isStringLiteral(node)) {
        const idx = strings.length;
        strings.push(node.text);
        const token = `\u0001${idx}\u0002`;
        const tail = raw.length > token.length ? blankPreserveNewlines(raw.slice(token.length)) : '';
        chunks.push(token + tail);
      } else if (kind === ts.SyntaxKind.TemplateHead && raw.endsWith('${')) {
        chunks.push(`${blankPreserveNewlines(raw.slice(0, -2))}\${`);
      } else if (kind === ts.SyntaxKind.TemplateMiddle && raw.startsWith('}') && raw.endsWith('${')) {
        chunks.push(`}${blankPreserveNewlines(raw.slice(1, -2))}\${`);
      } else if (kind === ts.SyntaxKind.TemplateTail && raw.startsWith('}')) {
        chunks.push(`}${blankPreserveNewlines(raw.slice(1))}`);
      } else {
        chunks.push(blankPreserveNewlines(raw));
      }
      cursor = end;
      return;
    }

    const children = node.getChildren(sf);
    if (children.length === 0) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      maskTrivia(cursor, start);
      if (end > cursor) {
        chunks.push(source.slice(cursor, end));
        cursor = end;
      }
      return;
    }
    for (const child of children) visit(child);
  }

  visit(sf);
  maskTrivia(cursor, source.length);
  return { text: chunks.join(''), strings };
}

/** `import … from '<spec>'`, `import '<spec>'`, and `export … from '<spec>'`. */
const IMPORT_FROM = /(?:^|[;\s}])(?:import|export)\b[^;]*?\bfrom\s*\u0001(\d+)\u0002/g;
const SIDE_EFFECT_IMPORT = /(?:^|[;\s}])import\s*\u0001(\d+)\u0002/g;

/** True when `specifier` is the core package or one of its subpaths. */
export function isCoreSpecifier(specifier: string): boolean {
  return specifier === ADAPTER_PACKAGE || specifier.startsWith(`${ADAPTER_PACKAGE}/`);
}

/**
 * True when the source has a real `import`/`export … from` statement of the
 * core package (or subpath) **outside comments and string literals**. Lookalike
 * packages (`@agent-fabric/core-foo`, `@agent-fabric/core/../x` oddities aside)
 * do not match because the specifier must equal the package or start with
 * `` `@agent-fabric/core/` ``.
 */
export function importsCore(source: string, filePath?: string): boolean {
  const { text, strings } = maskSource(source, filePath);
  for (const pattern of [IMPORT_FROM, SIDE_EFFECT_IMPORT]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (isCoreSpecifier(strings[Number(match[1])] ?? '')) return true;
    }
  }
  return false;
}

/** True when `ADAPTER_MARKER` appears inside a comment (not just a string literal). */
function hasAdapterMarkerComment(ts: typeof tsNamespace, source: string, sf: tsNamespace.SourceFile): boolean {
  if (!source.includes(ADAPTER_MARKER)) return false;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, sf.languageVariant, source);
  while (true) {
    const tok = scanner.scan();
    if (tok === ts.SyntaxKind.EndOfFileToken) break;
    if (
      tok === ts.SyntaxKind.SingleLineCommentTrivia ||
      tok === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const comment = source.slice(scanner.getTokenStart(), scanner.getTextPos());
      if (comment.includes(ADAPTER_MARKER)) return true;
    }
  }
  return false;
}

const SKIP_VALUE_REF_KINDS = new Set<number>();

function isTypeOnlyNode(ts: typeof tsNamespace, node: tsNamespace.Node): boolean {
  if (SKIP_VALUE_REF_KINDS.size === 0) {
    SKIP_VALUE_REF_KINDS.add(ts.SyntaxKind.TypeReference);
    SKIP_VALUE_REF_KINDS.add(ts.SyntaxKind.TypeQuery);
    SKIP_VALUE_REF_KINDS.add(ts.SyntaxKind.TypeLiteral);
    SKIP_VALUE_REF_KINDS.add(ts.SyntaxKind.InterfaceDeclaration);
    SKIP_VALUE_REF_KINDS.add(ts.SyntaxKind.TypeAliasDeclaration);
    SKIP_VALUE_REF_KINDS.add(ts.SyntaxKind.TypeParameter);
    SKIP_VALUE_REF_KINDS.add(ts.SyntaxKind.ImportType);
    SKIP_VALUE_REF_KINDS.add(ts.SyntaxKind.ImportDeclaration);
  }
  return SKIP_VALUE_REF_KINDS.has(node.kind);
}

/** True when `node` references any identifier in `bindings` in a runtime value position. */
function referencesAnyBinding(
  ts: typeof tsNamespace,
  node: tsNamespace.Node,
  bindings: ReadonlySet<string>,
): boolean {
  if (bindings.size === 0) return false;
  let found = false;
  function visit(n: tsNamespace.Node): void {
    if (found || isTypeOnlyNode(ts, n)) return;
    if (ts.isIdentifier(n) && bindings.has(n.text)) {
      found = true;
      return;
    }
    // Property names are not references. Sources are parsed without parent pointers, so skip them from above.
    if (ts.isPropertyAccessExpression(n)) visit(n.expression);
    else if (ts.isPropertyAssignment(n)) visit(n.initializer);
    else if (ts.isBindingElement(n)) {
      if (n.initializer) visit(n.initializer);
    } else ts.forEachChild(n, visit);
  }
  visit(node);
  return found;
}

/** True for `require('@agent-fabric/core…')`. */
function isCoreRequire(ts: typeof tsNamespace, node: tsNamespace.Expression): boolean {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'require') return false;
  const [arg] = node.arguments;
  return arg !== undefined && ts.isStringLiteral(arg) && isCoreSpecifier(arg.text);
}

/** True when `expr` hands the work to core. Each member of an object literal has to do so by itself. */
function isDelegating(ts: typeof tsNamespace, expr: tsNamespace.Expression, derived: ReadonlySet<string>): boolean {
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return isDelegating(ts, expr.expression, derived);
  }
  if (isCoreRequire(ts, expr)) return true;
  if (!ts.isObjectLiteralExpression(expr)) return referencesAnyBinding(ts, expr, derived);
  return (
    expr.properties.length > 0 &&
    expr.properties.every((prop) => {
      if (ts.isPropertyAssignment(prop)) return isDelegating(ts, prop.initializer, derived);
      if (ts.isShorthandPropertyAssignment(prop)) return derived.has(prop.name.text);
      if (ts.isSpreadAssignment(prop)) return isDelegating(ts, prop.expression, derived);
      return referencesAnyBinding(ts, prop, derived);
    })
  );
}

function isLiteralValue(ts: typeof tsNamespace, node: tsNamespace.Expression): boolean {
  return (
    ts.isStringLiteral(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword
  );
}

interface Delegation {
  /** At least one export (or, without exports, one statement) uses core. */
  delegates: boolean;
  /** The file has a runtime `export … from` core. */
  reexportsCore: boolean;
  /** Runtime exports that neither re-export nor delegate to core. */
  ownExports: string[];
}

/** Collects runtime bindings imported from `@agent-fabric/core` (or subpaths) and judges every runtime export. */
function analyzeDelegation(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): Delegation {
  const coreBindings = new Set<string>();
  const typeNames = new Set<string>();

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly || !isCoreSpecifier(stmt.moduleSpecifier.text)) continue;
      if (clause.name) coreBindings.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        coreBindings.add(bindings.name.text);
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (!el.isTypeOnly) coreBindings.add(el.name.text);
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          decl.initializer &&
          ts.isCallExpression(decl.initializer) &&
          ts.isIdentifier(decl.initializer.expression) &&
          decl.initializer.expression.text === 'require' &&
          decl.initializer.arguments[0] &&
          ts.isStringLiteral(decl.initializer.arguments[0]) &&
          isCoreSpecifier(decl.initializer.arguments[0].text)
        ) {
          if (ts.isIdentifier(decl.name)) coreBindings.add(decl.name.text);
          else if (ts.isObjectBindingPattern(decl.name)) {
            for (const el of decl.name.elements) {
              if (ts.isIdentifier(el.name)) coreBindings.add(el.name.text);
            }
          }
        }
      }
    }
  }

  // Track local bindings derived from core bindings (e.g. `const helper = coreFn; export { helper };`).
  const derived = new Set<string>(coreBindings);
  for (let pass = 0; pass < 3; pass += 1) {
    let added = false;
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer && isDelegating(ts, decl.initializer, derived)) {
            if (!derived.has(decl.name.text)) {
              derived.add(decl.name.text);
              added = true;
            }
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        if (referencesAnyBinding(ts, stmt.body, derived) && !derived.has(stmt.name.text)) {
          derived.add(stmt.name.text);
          added = true;
        }
      }
    }
    if (!added) break;
  }

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) typeNames.add(stmt.name.text);
    else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const { isTypeOnly, name, namedBindings } = stmt.importClause;
      if (isTypeOnly && name) typeNames.add(name.text);
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const el of namedBindings.elements) {
          if (isTypeOnly || el.isTypeOnly) typeNames.add(el.name.text);
        }
      }
    }
  }

  let delegated = false;
  let reexportsCore = false;
  const ownExports: string[] = [];
  const judge = (name: string, delegating: boolean): void => {
    if (delegating) delegated = true;
    else ownExports.push(name);
  };

  for (const stmt of sf.statements) {
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const hasModifier = (kind: tsNamespace.SyntaxKind): boolean => modifiers?.some((m) => m.kind === kind) ?? false;

    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      const clause = stmt.exportClause;
      const names = clause && ts.isNamedExports(clause) ? clause.elements.filter((el) => !el.isTypeOnly) : undefined;
      if (names?.length === 0) continue;
      if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const fromCore = isCoreSpecifier(stmt.moduleSpecifier.text);
        if (fromCore) reexportsCore = true;
        judge(stmt.moduleSpecifier.text, fromCore);
      } else {
        for (const el of names ?? []) {
          const local = (el.propertyName ?? el.name).text;
          if (!typeNames.has(local)) judge(el.name.text, derived.has(local));
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      if (!ts.isIdentifier(stmt.expression) || !typeNames.has(stmt.expression.text)) {
        judge('default', isDelegating(ts, stmt.expression, derived));
      }
    } else if (hasModifier(ts.SyntaxKind.ExportKeyword)) {
      if (
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        hasModifier(ts.SyntaxKind.DeclareKeyword)
      ) {
        continue;
      }
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          const name = ts.isIdentifier(decl.name) ? decl.name.text : '{…}';
          const init = decl.initializer;
          if (init && ROUTE_CONFIG_EXPORTS.has(name) && isLiteralValue(ts, init)) continue;
          judge(name, init !== undefined && isDelegating(ts, init, derived));
        }
      } else {
        const named = stmt as tsNamespace.DeclarationStatement;
        const name = named.name && ts.isIdentifier(named.name) ? named.name.text : 'default';
        judge(name, referencesAnyBinding(ts, stmt, derived));
      }
    } else if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression)) {
      const { left, right, operatorToken } = stmt.expression;
      if (
        operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(left) &&
        ts.isIdentifier(left.expression) &&
        (left.expression.text === 'exports' || (left.expression.text === 'module' && left.name.text === 'exports'))
      ) {
        judge(left.name.text, isDelegating(ts, right, derived));
      }
    }
  }

  // Side-effect-only adapter file with no runtime exports: require at least one runtime reference.
  if (!delegated && ownExports.length === 0) {
    delegated = sf.statements.some((stmt) => !isTypeOnlyNode(ts, stmt) && referencesAnyBinding(ts, stmt, derived));
  }
  return { delegates: delegated, reexportsCore, ownExports };
}

/** Counts statements at any depth, one per variable declarator, ignoring imports, re-exports, and types. */
function countStatements(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): number {
  let count = 0;
  function visit(node: tsNamespace.Node): void {
    if (isTypeOnlyNode(ts, node) || ts.isExportDeclaration(node)) return;
    if (ts.isVariableStatement(node)) {
      if (node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return;
      count += node.declarationList.declarations.length;
    } else if (!ts.isBlock(node) && !ts.isEmptyStatement(node) && ts.isStatement(node)) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  }
  for (const stmt of sf.statements) visit(stmt);
  return count;
}

/** Why the file is not a valid adapter, else `undefined`. */
function adapterReason(content: string, filePath?: string): string | undefined {
  const ts = getTs();
  const sf = parseSource(ts, content, filePath);
  if (!hasAdapterMarkerComment(ts, content, sf)) {
    return `missing the "${ADAPTER_MARKER}" marker`;
  }
  const { delegates, ownExports } = analyzeDelegation(ts, sf);
  if (!delegates && !importsCore(content, filePath)) {
    return `no real import of ${ADAPTER_PACKAGE} (or ${ADAPTER_PACKAGE}/<subpath>)`;
  }
  if (ownExports.length > 0) {
    return `exports that do not re-export or delegate to ${ADAPTER_PACKAGE}: ${ownExports.join(', ')}`;
  }
  if (!delegates) {
    return `imports ${ADAPTER_PACKAGE} without re-exporting or delegating to it`;
  }
  const statements = countStatements(ts, sf);
  if (statements > MAX_ADAPTER_STATEMENTS) {
    return `adapter has ${statements} statements (max ${MAX_ADAPTER_STATEMENTS})`;
  }
  const lines = content.split(/\r?\n/).length;
  return lines > MAX_ADAPTER_LINES ? `adapter is ${lines} lines (max ${MAX_ADAPTER_LINES})` : undefined;
}

/** True when the file declares itself an adapter, only delegates to core, and stays within both budgets. */
export function isAdapter(content: string, filePath?: string): boolean {
  return adapterReason(content, filePath) === undefined;
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const VENV_AND_CACHE_DIRS = new Set(['.venv', 'venv', '__pycache__']);
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'out', 'coverage', '.git', 'test', 'tests', '__tests__', '.venv', 'venv', '__pycache__']);
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function normalizeRelPath(relPath: string): string {
  return relPath.split(sep).join('/').replace(/^\.\//, '');
}

function collectDirFiles(dir: string, root: string, files: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (VENV_AND_CACHE_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) collectDirFiles(full, root, files);
    else files.push(normalizeRelPath(relative(root, full)));
  }
}

function collectSourceFiles(dir: string, root: string, files: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      collectSourceFiles(full, root, files);
      continue;
    }
    const ext = extname(name).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(ext) || name.endsWith('.d.ts') || TEST_FILE_RE.test(name)) continue;
    files.push(normalizeRelPath(relative(root, full)));
  }
}

/** Detects whether `dir` is a Next.js service or a single-package / non-Next service. */
export function resolveServiceMode(dir: string, mode: ServiceMode = 'auto'): 'next' | 'non-next' {
  if (mode === 'next') return 'next';
  if (mode === 'single-package' || mode === 'non-next') return 'non-next';
  if (
    ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts'].some((f) => existsSync(join(dir, f))) ||
    existsSync(join(dir, 'src/app')) ||
    existsSync(join(dir, 'app'))
  ) {
    return 'next';
  }
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    if (pkg.dependencies?.next !== undefined || pkg.devDependencies?.next !== undefined) return 'next';
  } catch {
    // Ignore missing or unreadable package.json; default to non-next.
  }
  return 'non-next';
}

function collectCandidateFiles(dir: string, resolvedMode: 'next' | 'non-next'): string[] {
  const all: string[] = [];
  if (resolvedMode === 'next') {
    for (const rootDir of ['src', 'app', 'components', 'lib']) {
      const abs = join(dir, rootDir);
      if (existsSync(abs) && statSync(abs).isDirectory()) {
        collectSourceFiles(abs, dir, all);
      }
    }
  } else {
    collectSourceFiles(dir, dir, all);
  }
  return [...new Set(all)].sort();
}

function globToRegExp(pattern: string): RegExp {
  let regex = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        regex += '(?:.*/)?';
        i += 3;
      } else {
        regex += '.*';
        i += 2;
      }
      continue;
    }
    if (ch === '*') {
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      const end = pattern.indexOf('}', i + 1);
      if (end !== -1) {
        const parts = pattern
          .slice(i + 1, end)
          .split(',')
          .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        regex += `(?:${parts.join('|')})`;
        i = end + 1;
        continue;
      }
    }
    regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

const patternCache = new Map<string, RegExp>();

function matchesFilePattern(relPath: string, pattern: string): boolean {
  let re = patternCache.get(pattern);
  if (!re) {
    re = globToRegExp(pattern);
    patternCache.set(pattern, re);
  }
  return re.test(relPath);
}

/** Extracts top-level exported symbol names from a TypeScript/JavaScript source file. */
export function extractExportedNames(source: string, filePath?: string): Set<string> {
  const ts = getTs();
  const sf = parseSource(ts, source, filePath);
  const exported = new Set<string>();

  function hasExportModifier(node: tsNamespace.Node): boolean {
    const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  }

  function hasDefaultModifier(node: tsNamespace.Node): boolean {
    const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
  }

  function collectBindingNames(name: tsNamespace.BindingName): void {
    if (ts.isIdentifier(name)) {
      exported.add(name.text);
      return;
    }
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name);
    }
  }

  for (const stmt of sf.statements) {
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      hasExportModifier(stmt)
    ) {
      if (stmt.name) exported.add(stmt.name.text);
      if (hasDefaultModifier(stmt)) exported.add('default');
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name);
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        exported.add(spec.name.text);
      }
    } else if (ts.isExportAssignment(stmt)) {
      exported.add('default');
      if (ts.isObjectLiteralExpression(stmt.expression)) {
        for (const prop of stmt.expression.properties) {
          if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
            if (ts.isIdentifier(prop.name)) exported.add(prop.name.text);
          }
        }
      }
    } else if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression)) {
      const { left, right, operatorToken } = stmt.expression;
      if (operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(left)) {
        if (ts.isIdentifier(left.expression) && left.expression.text === 'exports') {
          exported.add(left.name.text);
        } else if (
          ts.isIdentifier(left.expression) &&
          left.expression.text === 'module' &&
          left.name.text === 'exports' &&
          ts.isObjectLiteralExpression(right)
        ) {
          for (const prop of right.properties) {
            if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
              if (ts.isIdentifier(prop.name)) exported.add(prop.name.text);
            }
          }
        }
      }
    }
  }

  return exported;
}

const SCRYPT_MODULES = new Set(['scrypt', 'scrypt-js', '@noble/hashes/scrypt', '@noble/hashes/scrypt.js']);
const PASSWORD_HASH_MODULES = new Set([
  ...SCRYPT_MODULES,
  'bcrypt',
  'bcryptjs',
  'argon2',
  '@node-rs/argon2',
  '@node-rs/bcrypt',
  'hash-password',
  'password-hash',
]);
const CRYPTO_MODULES = new Set(['crypto', 'node:crypto']);
const KDF_NAMES = new Set(['scrypt', 'scryptSync', 'pbkdf2', 'pbkdf2Sync']);
const CORE_STORE_FACTORIES = /\bcreate(?:Sql|Redis)SessionStore\s*\(/;

interface AstFacts {
  importedModules: Set<string>;
  coreImportedSymbols: Set<string>;
  cryptoCalls: Set<string>;
  stringValues: string[];
  identifiers: Set<string>;
}

/** Collects imports, crypto calls, string literals, and identifier names from an AST in one pass. */
function collectAstFacts(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): AstFacts {
  const importedModules = new Set<string>();
  const coreImportedSymbols = new Set<string>();
  const cryptoCalls = new Set<string>();
  const cryptoObjects = new Set<string>();
  const stringValues: string[] = [];
  const identifiers = new Set<string>();

  function visit(node: tsNamespace.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      importedModules.add(from);
      if (isCoreSpecifier(from) && clause) {
        if (clause.name) coreImportedSymbols.add(clause.name.text);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) coreImportedSymbols.add(bindings.name.text);
        else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (!el.isTypeOnly) coreImportedSymbols.add((el.propertyName ?? el.name).text);
          }
        }
      }
      if (CRYPTO_MODULES.has(from) && clause) {
        if (clause.name) cryptoObjects.add(clause.name.text);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) cryptoObjects.add(bindings.name.text);
        else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (!el.isTypeOnly) cryptoCalls.add((el.propertyName ?? el.name).text);
          }
        }
      }
      return;
    }

    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      return;
    }

    if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
      const [arg] = node.initializer.arguments;
      const callee = node.initializer.expression;
      if (ts.isIdentifier(callee) && callee.text === 'require' && arg && ts.isStringLiteral(arg)) {
        importedModules.add(arg.text);
        if (CRYPTO_MODULES.has(arg.text)) {
          if (ts.isIdentifier(node.name)) cryptoObjects.add(node.name.text);
          else if (ts.isObjectBindingPattern(node.name)) {
            for (const el of node.name.elements) {
              cryptoCalls.add((el.propertyName ?? el.name).getText(sf));
            }
          }
        }
      }
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      cryptoObjects.has(node.expression.text)
    ) {
      cryptoCalls.add(node.name.text);
    }

    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      stringValues.push(node.text);
    } else if (ts.isIdentifier(node)) {
      identifiers.add(node.text);
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { importedModules, coreImportedSymbols, cryptoCalls, stringValues, identifiers };
}

/** True when the source derives password hashes itself (`scrypt`, `pbkdf2`, `bcrypt`, `argon2`, etc.). */
function usesOwnPasswordHash(facts: AstFacts): boolean {
  for (const mod of facts.importedModules) {
    if (PASSWORD_HASH_MODULES.has(mod)) return true;
  }
  for (const fn of facts.cryptoCalls) {
    if (KDF_NAMES.has(fn)) return true;
  }
  return false;
}

const SESSION_LIFECYCLE_NAME =
  /^(?:create|issue|get|verify|validate|revoke|destroy|delete|clear|refresh)Session(?:Token|Cookie|Record)?$/i;

/**
 * True when the source implements its own session store or session lifecycle:
 * a `SessionStore` implementation, a class/factory named `…SessionStore` that
 * revokes or destroys sessions, signed session cookies (`createHmac` + session
 * cookie attributes), or multi-operation session lifecycle helpers not backed
 * by `@agent-fabric/core/auth`.
 */
function definesSessionStoreOrLifecycle(ts: typeof tsNamespace, sf: tsNamespace.SourceFile, facts: AstFacts): boolean {
  let found = false;
  let declaredLifecycleOps = 0;
  const isStoreType = (type: tsNamespace.TypeNode | undefined): boolean =>
    type !== undefined && /^(?:Promise<)?SessionStore>?$/.test(type.getText(sf));
  const revokes = (node: tsNamespace.Node): boolean => /\b(?:revoke|destroy)\w*\s*[(:]/.test(node.getText(sf));
  const wrapsCore = (node: tsNamespace.Node): boolean => CORE_STORE_FACTORIES.test(node.getText(sf));
  const factoryName = /^(?:create|make|build)\w*SessionStore$/;

  function visit(node: tsNamespace.Node): void {
    if (found) return;
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const implementsStore = node.heritageClauses?.some(
        (clause) =>
          clause.token === ts.SyntaxKind.ImplementsKeyword &&
          clause.types.some((type) => type.expression.getText(sf) === 'SessionStore'),
      );
      if (implementsStore || (node.name?.text.endsWith('SessionStore') && revokes(node))) found = true;
    } else if (ts.isFunctionDeclaration(node) && node.body) {
      if (node.name && SESSION_LIFECYCLE_NAME.test(node.name.text)) declaredLifecycleOps += 1;
      const named = node.name !== undefined && factoryName.test(node.name.text) && revokes(node);
      if ((isStoreType(node.type) || named) && !wrapsCore(node)) found = true;
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer;
      const isRequire =
        ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'require';
      if (!isRequire && ts.isIdentifier(node.name) && SESSION_LIFECYCLE_NAME.test(node.name.text)) {
        declaredLifecycleOps += 1;
      }
      const typed = isStoreType(node.type) || (ts.isSatisfiesExpression(init) && isStoreType(init.type));
      const named = ts.isIdentifier(node.name) && factoryName.test(node.name.text) && revokes(init);
      const builtHere = !ts.isCallExpression(init) && !ts.isIdentifier(init);
      if (((typed && builtHere) || named) && !wrapsCore(init)) found = true;
    } else if (ts.isMethodDeclaration(node) && node.body) {
      if (ts.isIdentifier(node.name) && SESSION_LIFECYCLE_NAME.test(node.name.text)) declaredLifecycleOps += 1;
      if (isStoreType(node.type) && !wrapsCore(node)) found = true;
    } else if (ts.isArrowFunction(node) && node.body) {
      if (isStoreType(node.type) && !wrapsCore(node)) found = true;
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  if (found) return true;

  // Broader session-lifecycle check: skip if the file already delegates to core's session primitives.
  if (usesCoreSessions(facts)) return false;
  return signsOwnCookies(facts) || declaredLifecycleOps >= 2;
}

const usesCoreSessions = (facts: AstFacts): boolean =>
  ['createSessionManager', 'createSqlSessionStore', 'createRedisSessionStore']
    .some((name) => facts.coreImportedSymbols.has(name));

/** Signed session cookies made here: a signing call beside session cookie attributes. */
function signsOwnCookies(facts: AstFacts): boolean {
  const signsOrVerifies =
    facts.cryptoCalls.has('createHmac') ||
    facts.importedModules.has('jose') ||
    facts.importedModules.has('jsonwebtoken');
  const hasSessionCookieString =
    facts.stringValues.some((s) => /\bsession(?:_?id|_?token)?=/i.test(s) || /\bset-cookie\b/i.test(s)) &&
    facts.stringValues.some((s) => /\bhttponly\b/i.test(s) || /\bsamesite=/i.test(s));
  return signsOrVerifies && hasSessionCookieString;
}

/** True when the file signs its own session cookies and takes none of core's session parts. */
export function signsOwnSessionCookies(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): boolean {
  const facts = collectAstFacts(ts, sf);
  return !usesCoreSessions(facts) && signsOwnCookies(facts);
}

/** Own password hashing or session lifecycle, found by AST/behaviour whatever the file is named. */
function findOwnAuthCode(
  ts: typeof tsNamespace,
  sf: tsNamespace.SourceFile,
  facts: AstFacts,
): { topic: string; what: string; coreReplacement: string }[] {
  const own: { topic: string; what: string; coreReplacement: string }[] = [];
  if (usesOwnPasswordHash(facts)) {
    own.push({
      topic: 'R05',
      what: 'hashes passwords itself',
      coreReplacement: '@agent-fabric/core/auth (hashPassword, verifyPassword)',
    });
  }
  if (definesSessionStoreOrLifecycle(ts, sf, facts)) {
    own.push({
      topic: 'R02',
      what: 'defines its own session store or session lifecycle',
      coreReplacement: '@agent-fabric/core/auth (createSessionManager, createSqlSessionStore, createRedisSessionStore)',
    });
  }
  return own;
}

const INTROSPECT_URL_RE = /\/api\/keys\/introspect/i;
const METADATA_STRING_KEYS = new Set([
  'description',
  'help',
  'summary',
  'title',
  'label',
  'placeholder',
  'example',
  'doc',
  'docs',
]);

/** True when `/api/keys/introspect` appears in runtime code rather than module specifiers or doc/env descriptions. */
function hasIntrospectUrlUsage(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): boolean {
  let found = false;

  function visit(node: tsNamespace.Node): void {
    if (found) return;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return;
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      return;
    }
    if (ts.isPropertyAssignment(node)) {
      const key = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text.toLowerCase() : undefined;
      if (key && METADATA_STRING_KEYS.has(key)) return;
    }
    if (
      (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) &&
      INTROSPECT_URL_RE.test(node.text)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return found;
}

/** Path- and export-name-agnostic AST/import/behavioural detectors for R01-R25. */
function findBehaviouralCopyRule(
  ts: typeof tsNamespace,
  sf: tsNamespace.SourceFile,
  facts: AstFacts,
): CopyRule | undefined {
  const ruleByTopic = (topic: string) => COPY_RULES.find((r) => r.topic === topic);
  const importsCoreSubpath = (subpath: string): boolean =>
    [...facts.importedModules].some((m) => m === `${ADAPTER_PACKAGE}/${subpath}` || m === ADAPTER_PACKAGE);

  const stringsLower = facts.stringValues.map((s) => s.toLowerCase());
  const hasString = (re: RegExp): boolean => stringsLower.some((s) => re.test(s));

  // R06: API keys / caller credentials (key prefix checks, or x-api-key / bearer + sha256/timingSafeEqual/introspect)
  if (!importsCoreSubpath('auth')) {
    const hasKeyPrefix = hasString(/^af_(?:live|test|key)_/);
    const hasApiKeyHeader = hasString(/^x-api-key$/);
    const hasIntrospectUrl = hasIntrospectUrlUsage(ts, sf);
    const hashesOrCompares = facts.cryptoCalls.has('createHash') || facts.cryptoCalls.has('timingSafeEqual');
    if (hasKeyPrefix || hasIntrospectUrl || (hasApiKeyHeader && hashesOrCompares)) {
      return ruleByTopic('R06');
    }
  }

  // R01: CSRF / origin / sec-fetch-site validation returning 403
  if (!importsCoreSubpath('auth')) {
    const checksOriginOrCsrfHeader =
      (hasString(/^origin$/) && hasString(/^(?:sec-fetch-site|referer|same-origin)$/)) ||
      hasString(/^x-csrf-token$/);
    let has403 = false;
    const visit403 = (node: tsNamespace.Node): void => {
      if (has403) return;
      if (ts.isNumericLiteral(node) && node.text === '403') has403 = true;
      ts.forEachChild(node, visit403);
    };
    if (checksOriginOrCsrfHeader) {
      visit403(sf);
      if (has403) return ruleByTopic('R01');
    }
  }

  // R18: SSRF / private-IP blocking
  if (!importsCoreSubpath('net')) {
    if (hasString(/^169\.254\.169\.254$/) || (hasString(/^127\.0\.0\.1$/) && hasString(/^::1$/))) {
      return ruleByTopic('R18');
    }
  }

  // R10: Direct DB client drivers / pool creation without @agent-fabric/core/db
  // Exclude ordinary drizzle-orm query helpers (eq, and, sql) and schema builders (pg-core, sqlite-core).
  const directDbDrivers = new Set(['pg', 'pg-pool', 'postgres', 'better-sqlite3']);
  const drizzleDriverPrefixes = [
    'drizzle-orm/node-postgres',
    'drizzle-orm/better-sqlite3',
    'drizzle-orm/postgres-js',
    'drizzle-orm/pglite',
    'drizzle-orm/libsql',
    'drizzle-orm/neon-http',
    'drizzle-orm/neon-serverless',
    'drizzle-orm/mysql2',
    'drizzle-orm/vercel-postgres',
  ];
  const importsDirectDbDriver = [...facts.importedModules].some(
    (m) =>
      directDbDrivers.has(m) ||
      drizzleDriverPrefixes.some((prefix) => m === prefix || m.startsWith(`${prefix}/`)),
  );
  if (!importsCoreSubpath('db') && importsDirectDbDriver) {
    return ruleByTopic('R10');
  }

  // R13 / R14: Direct MCP SDK server/client without @agent-fabric/core/mcp or @agent-fabric/core/agent
  if (
    !importsCoreSubpath('mcp') &&
    [...facts.importedModules].some((m) => m.startsWith('@modelcontextprotocol/sdk/server'))
  ) {
    return ruleByTopic('R13');
  }
  if (
    !importsCoreSubpath('mcp') &&
    !importsCoreSubpath('agent') &&
    [...facts.importedModules].some((m) => m.startsWith('@modelcontextprotocol/sdk/client'))
  ) {
    return ruleByTopic('R14');
  }

  // R19: Direct Redis client without @agent-fabric/core/cache
  if (!importsCoreSubpath('cache') && (facts.importedModules.has('ioredis') || facts.importedModules.has('redis'))) {
    return ruleByTopic('R19');
  }

  // R20: Direct S3 client without @agent-fabric/core/storage
  if (!importsCoreSubpath('storage') && facts.importedModules.has('@aws-sdk/client-s3')) {
    return ruleByTopic('R20');
  }

  // R21: Direct pino/winston logger without @agent-fabric/core/ops
  if (!importsCoreSubpath('ops') && (facts.importedModules.has('pino') || facts.importedModules.has('winston'))) {
    return ruleByTopic('R21');
  }

  // R11: Direct AES-GCM / enc:v1: secret encryption without @agent-fabric/core/config or secrets
  if (
    !importsCoreSubpath('config') &&
    !importsCoreSubpath('secrets') &&
    (facts.cryptoCalls.has('createCipheriv') || facts.cryptoCalls.has('createDecipheriv')) &&
    (hasString(/^aes-256-gcm$/) || hasString(/^enc:v1:/))
  ) {
    return ruleByTopic('R11');
  }

  return undefined;
}

interface AdapterExceptionEntry {
  file?: unknown;
  reason?: unknown;
}

function loadAdapterExceptions(dir: string): { exceptions: Map<string, string>; error?: string } {
  const exceptions = new Map<string, string>();
  const configPath = join(dir, 'af-verify.json');
  if (!existsSync(configPath)) return { exceptions };

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    return {
      exceptions,
      error: `invalid af-verify.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!parsed || typeof parsed !== 'object') return { exceptions };
  const record = parsed as Record<string, unknown>;
  const adaptersCfg = record.adapters;
  const rawList =
    adaptersCfg && typeof adaptersCfg === 'object' && Array.isArray((adaptersCfg as Record<string, unknown>).exceptions)
      ? ((adaptersCfg as Record<string, unknown>).exceptions as unknown[])
      : Array.isArray(record.adapterExceptions)
        ? (record.adapterExceptions as unknown[])
        : [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as AdapterExceptionEntry;
    if (typeof entry.file === 'string' && typeof entry.reason === 'string' && entry.reason.trim().length > 0) {
      exceptions.set(normalizeRelPath(entry.file), entry.reason.trim());
    }
  }

  return { exceptions };
}

/**
 * Returns every adapter-path file or R01-R25 copy in `dir` that is not a valid
 * core adapter and not exempted in `af-verify.json`.
 */
export function findAdapterViolations(dir: string, options: AdapterCheckOptions = {}): AdapterFinding[] {
  const findings: AdapterFinding[] = [];
  const { exceptions, error: configError } = loadAdapterExceptions(dir);
  if (configError) {
    findings.push({ file: 'af-verify.json', reason: configError, severity: 'error' });
  }

  const candidates: string[] = [];
  for (const rel of ADAPTER_FILES) {
    if (existsSync(join(dir, rel))) candidates.push(normalizeRelPath(rel));
  }
  for (const rel of ADAPTER_DIRS) {
    const abs = join(dir, rel);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;
    const files: string[] = [];
    collectDirFiles(abs, dir, files);
    candidates.push(...files);
  }

  const reportedFiles = new Set<string>();
  for (const rel of candidates) {
    if (exceptions.has(rel)) continue;
    let content: string;
    try {
      content = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    if (isAdapter(content, rel)) continue;
    reportedFiles.add(rel);
    findings.push({
      file: rel,
      reason: `not a core adapter (${adapterReason(content, rel)}); make it a ≤${MAX_ADAPTER_LINES}-line adapter that imports ${ADAPTER_PACKAGE}, or delete the duplicated module`,
    });
  }

  const resolvedMode = resolveServiceMode(dir, options.mode);
  const copySeverity: AdapterSeverity = options.strictAdapters ? 'error' : 'warning';
  const ts = getTs();

  for (const rel of collectCandidateFiles(dir, resolvedMode)) {
    if (reportedFiles.has(rel) || exceptions.has(rel)) continue;
    let source: string;
    try {
      source = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }

    const customOidc = findCustomOidc(source, rel);
    if (customOidc) {
      reportedFiles.add(rel);
      findings.push({
        file: rel,
        topic: 'R26',
        coreReplacement: '@agent-fabric/core/auth (createOidcClient, createOidcHandlers, createOidcRoutes)',
        severity: copySeverity,
        reason: `[R26] ${customOidc}; use @agent-fabric/core/auth (createOidcClient, createOidcHandlers, createOidcRoutes) or add an exception with a reason in af-verify.json`,
      });
      continue;
    }

    const sf = parseSource(ts, source, rel);
    const facts = collectAstFacts(ts, sf);
    const hasMarker = hasAdapterMarkerComment(ts, source, sf);
    const hasRuntimeCoreImport = [...facts.importedModules].some((m) => isCoreSpecifier(m));
    const problem = hasMarker ? adapterReason(source, rel) : undefined;
    const validAdapter = hasMarker && problem === undefined;

    if (problem !== undefined && (hasRuntimeCoreImport || analyzeDelegation(ts, sf).reexportsCore)) {
      reportedFiles.add(rel);
      findings.push({
        file: rel,
        severity: copySeverity,
        reason: `not a core adapter (${problem}); make it a ≤${MAX_ADAPTER_LINES}-line adapter that re-exports or delegates to ${ADAPTER_PACKAGE}, or delete the duplicated module`,
      });
      continue;
    }

    if (!validAdapter) {
      const exported = extractExportedNames(source, rel);
      let matchedCopyRule = false;
      for (const rule of COPY_RULES) {
        const matched = rule.exportedNames.filter(
          (name) => exported.has(name) && !facts.coreImportedSymbols.has(name),
        );
        if (matched.length === 0) continue;
        reportedFiles.add(rel);
        matchedCopyRule = true;
        findings.push({
          file: rel,
          topic: rule.topic,
          coreReplacement: rule.coreReplacement,
          matchedExports: matched,
          severity: copySeverity,
          reason: `[${rule.topic}] exports ${matched.join(', ')} which copies ${rule.coreReplacement}; replace with a ≤${MAX_ADAPTER_LINES}-line ${ADAPTER_MARKER} adapter or add an exception with a reason in af-verify.json`,
        });
        break;
      }

      if (!matchedCopyRule) {
        const behaviouralRule = findBehaviouralCopyRule(ts, sf, facts);
        if (behaviouralRule) {
          reportedFiles.add(rel);
          findings.push({
            file: rel,
            topic: behaviouralRule.topic,
            coreReplacement: behaviouralRule.coreReplacement,
            severity: copySeverity,
            reason: `[${behaviouralRule.topic}] implements ${behaviouralRule.coreReplacement} behaviourally; replace with a ≤${MAX_ADAPTER_LINES}-line ${ADAPTER_MARKER} adapter or add an exception with a reason in af-verify.json`,
          });
          continue;
        }
      }
    }

    if (!reportedFiles.has(rel)) {
      // The adapter marker does not excuse these: an adapter hands the work to core.
      for (const { topic, what, coreReplacement } of findOwnAuthCode(ts, sf, facts)) {
        reportedFiles.add(rel);
        findings.push({
          file: rel,
          topic,
          coreReplacement,
          severity: copySeverity,
          reason: `[${topic}] ${what}; use ${coreReplacement} or add an exception with a reason in af-verify.json`,
        });
      }
    }
  }

  return findings;
}

/** `af-verify --checks adapters` check. */
export function adapterCheck(dir: string, options: AdapterCheckOptions = {}): CheckFn {
  return () => {
    const started = Date.now();
    const findings = findAdapterViolations(dir, options);
    const errors = findings.filter((finding) => (finding.severity ?? 'error') === 'error');
    const warnings = findings.filter((finding) => finding.severity === 'warning');
    const output = findings
      .map((finding) => `${finding.file}: [${finding.severity ?? 'error'}] ${finding.reason}`)
      .join('\n');

    let detail: string | undefined;
    if (errors.length > 0) {
      detail =
        `${errors.length} non-adapter file(s)` +
        (warnings.length > 0 ? `, ${warnings.length} warning(s)` : '');
    } else if (warnings.length > 0) {
      detail = `${warnings.length} copy warning(s)`;
    }

    const result: CheckResult = {
      name: 'adapters',
      ok: errors.length === 0,
      detail,
      output,
      durationMs: Date.now() - started,
    };
    return result;
  };
}

/** Exported for tests. */
export const __private = { maskSource, collectDirFiles, extractExportedNames, matchesFilePattern };