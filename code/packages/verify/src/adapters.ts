/**
 * Consolidation adapter rule for `af-verify` (consolidation spec §6).
 *
 * After `@agent-fabric/core` owns a module, a service must not keep a full
 * private copy. A service file at an adapter path is allowed only when it is a
 * thin adapter: it carries the `af-verify-adapter` marker, has a real
 * `import`/`export … from` statement for `@agent-fabric/core` (or a subpath),
 * and stays within the spec's ≤50-line adapter budget.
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

/** True when the file declares itself an adapter and really imports core. */
export function isAdapter(content: string, filePath?: string): boolean {
  if (!content.includes(ADAPTER_MARKER)) return false;
  if (!importsCore(content, filePath)) return false;
  const lines = content.split(/\r?\n/).length;
  return lines <= MAX_ADAPTER_LINES;
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'out', 'coverage', '.git', 'test', 'tests', '__tests__']);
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
const CRYPTO_MODULES = new Set(['crypto', 'node:crypto']);
const SCRYPT_NAMES = new Set(['scrypt', 'scryptSync']);
const CORE_STORE_FACTORIES = /\bcreate(?:Sql|Redis)SessionStore\s*\(/;

/** True when the source derives scrypt hashes itself (`node:crypto` or a scrypt package). */
function usesOwnScrypt(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): boolean {
  const cryptoObjects = new Set<string>();
  let found = false;

  function visit(node: tsNamespace.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      if (SCRYPT_MODULES.has(from)) found = true;
      if (!CRYPTO_MODULES.has(from) || !clause) return;
      if (clause.name) cryptoObjects.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) cryptoObjects.add(bindings.name.text);
      else if (bindings) {
        found ||= bindings.elements.some((el) => !el.isTypeOnly && SCRYPT_NAMES.has((el.propertyName ?? el.name).text));
      }
      return;
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
      const [arg] = node.initializer.arguments;
      const callee = node.initializer.expression;
      if (ts.isIdentifier(callee) && callee.text === 'require' && arg && ts.isStringLiteral(arg)) {
        if (SCRYPT_MODULES.has(arg.text)) found = true;
        if (CRYPTO_MODULES.has(arg.text)) {
          if (ts.isIdentifier(node.name)) cryptoObjects.add(node.name.text);
          else if (ts.isObjectBindingPattern(node.name)) {
            found ||= node.name.elements.some((el) => SCRYPT_NAMES.has((el.propertyName ?? el.name).getText(sf)));
          }
        }
      }
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      cryptoObjects.has(node.expression.text) &&
      SCRYPT_NAMES.has(node.name.text)
    ) {
      found = true;
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return found;
}

/**
 * True when the source implements its own session store: a `SessionStore`
 * implementation, or a class/factory named `…SessionStore` that revokes or
 * destroys sessions. Wrappers around core's store factories are not copies.
 */
function definesSessionStore(ts: typeof tsNamespace, sf: tsNamespace.SourceFile): boolean {
  let found = false;
  const isStoreType = (type: tsNamespace.TypeNode | undefined): boolean =>
    type !== undefined && /^(?:Promise<)?SessionStore>?$/.test(type.getText(sf));
  const revokes = (node: tsNamespace.Node): boolean => /\b(?:revoke|destroy)\w*\s*[(:]/.test(node.getText(sf));
  const wrapsCore = (node: tsNamespace.Node): boolean => CORE_STORE_FACTORIES.test(node.getText(sf));
  const factoryName = /^(?:create|make|build)\w*SessionStore$/;

  function visit(node: tsNamespace.Node): void {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const implementsStore = node.heritageClauses?.some(
        (clause) =>
          clause.token === ts.SyntaxKind.ImplementsKeyword &&
          clause.types.some((type) => type.expression.getText(sf) === 'SessionStore'),
      );
      if (implementsStore || (node.name?.text.endsWith('SessionStore') && revokes(node))) found = true;
    } else if (ts.isFunctionDeclaration(node) && node.body) {
      const named = node.name !== undefined && factoryName.test(node.name.text) && revokes(node);
      if ((isStoreType(node.type) || named) && !wrapsCore(node)) found = true;
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer;
      const typed = isStoreType(node.type) || (ts.isSatisfiesExpression(init) && isStoreType(init.type));
      const named = ts.isIdentifier(node.name) && factoryName.test(node.name.text) && revokes(init);
      // A call or an alias only passes on a store built elsewhere.
      const builtHere = !ts.isCallExpression(init) && !ts.isIdentifier(init);
      if (((typed && builtHere) || named) && !wrapsCore(init)) found = true;
    } else if ((ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) && node.body) {
      if (isStoreType(node.type) && !wrapsCore(node)) found = true;
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return found;
}

/** Own password hashing or session storage, found by content whatever the file is named. */
function findOwnAuthCode(content: string, rel: string): { topic: string; what: string; coreReplacement: string }[] {
  // Parsing every file is slow; only these words can lead to a finding.
  if (!/scrypt|SessionStore/.test(content)) return [];
  const ts = getTs();
  const sf = parseSource(ts, content, rel);
  const own: { topic: string; what: string; coreReplacement: string }[] = [];
  if (usesOwnScrypt(ts, sf)) {
    own.push({
      topic: 'R05',
      what: 'hashes with scrypt itself',
      coreReplacement: '@agent-fabric/core/auth (hashPassword, verifyPassword)',
    });
  }
  if (definesSessionStore(ts, sf)) {
    own.push({
      topic: 'R02',
      what: 'defines its own session store',
      coreReplacement: '@agent-fabric/core/auth (createSqlSessionStore, createRedisSessionStore)',
    });
  }
  return own;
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

function adapterReason(content: string, filePath?: string): string {
  if (!content.includes(ADAPTER_MARKER)) {
    return `missing the "${ADAPTER_MARKER}" marker`;
  }
  if (!importsCore(content, filePath)) {
    return `no real import of ${ADAPTER_PACKAGE} (or ${ADAPTER_PACKAGE}/<subpath>)`;
  }
  const lines = content.split(/\r?\n/).length;
  return `adapter is ${lines} lines (max ${MAX_ADAPTER_LINES})`;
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
    const matchingRules = COPY_RULES.filter((rule) =>
      rule.filePatterns.some((pattern) => matchesFilePattern(rel, pattern)),
    );
    if (matchingRules.length === 0) continue;

    let content: string;
    try {
      content = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    if (isAdapter(content, rel)) continue;

    const exported = extractExportedNames(content, rel);
    for (const rule of matchingRules) {
      const matched = rule.exportedNames.filter((name) => exported.has(name));
      if (matched.length === 0) continue;
      reportedFiles.add(rel);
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
  }

  for (const rel of collectCandidateFiles(dir, resolvedMode)) {
    if (reportedFiles.has(rel) || exceptions.has(rel)) continue;
    let content: string;
    try {
      content = readFileSync(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    // The adapter marker does not excuse these: an adapter hands the work to core.
    for (const { topic, what, coreReplacement } of findOwnAuthCode(content, rel)) {
      findings.push({
        file: rel,
        topic,
        coreReplacement,
        severity: copySeverity,
        reason: `[${topic}] ${what}; use ${coreReplacement} or add an exception with a reason in af-verify.json`,
      });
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