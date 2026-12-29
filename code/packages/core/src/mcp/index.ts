/**
 * `@agent-fabric/core/mcp` — standards-compliant MCP surface (docs/ARCHITECTURE.md §2.5).
 *
 * - `createMcpHandler`: stateless Streamable HTTP wrapper around
 *   `@modelcontextprotocol/server` with Bearer auth, strict Zod schemas, tool
 *   annotations, per-tool scope checks, compact JSON, and output budgets.
 * - `createSkillProvider`: `SEP-2640` (`io.modelcontextprotocol/skills`)
 *   `skill://` progressive-disclosure resources.
 */

export {
  createLazyMcpGatewayHandler,
  createMcpHandler,
  createScopeMatcher,
  defaultScopeMatcher,
  trimMcpSchemaPatterns,
} from './server.js';
export {
  DEFAULT_MCP_CLIENT_MAX_RESULT_BYTES,
  DEFAULT_MCP_CLIENT_RETRIES,
  DEFAULT_MCP_CLIENT_TIMEOUT_MS,
  McpProtocolError,
  McpToolError,
  createMcpClient,
} from './client.js';
export type {
  McpCallToolOptions,
  McpCallToolParams,
  McpCallToolResult,
  McpCallToolStreamOptions,
  McpClient,
  McpClientOptions,
  McpContentItem,
  McpLiveClient,
  McpLogLevel,
  McpBodyTooLargeError,
  McpReadResourceResult,
  McpRequestOptions,
  McpResourceContents,
  McpResourceInfo,
  McpResourceTemplateInfo,
  McpToolInfo,
  McpToolMessage,
  McpToolStreamEvent,
} from './client.js';
export type {
  LazyMcpCatalogTool,
  LazyMcpGatewayOptions,
  McpAuthContext,
  McpAuthenticate,
  McpAuthRejection,
  McpErrorMapper,
  McpHandler,
  McpHandlerOptions,
  McpRateLimitOptions,
  McpScopeMatcher,
  McpScopeMatcherOptions,
  McpToolAuditEvent,
  McpToolContext,
  McpToolDefinition,
} from './server.js';

export {
  DEFAULT_MAX_OUTPUT_CHARS,
  MIN_OUTPUT_BUDGET_CHARS,
  applyOutputBudget,
  assertOutputBudget,
  compactJson,
} from './budget.js';
export type { OutputBudgetResult } from './budget.js';

export { DEFAULT_MCP_LIST_TTL_MS } from './protocol.js';

export {
  DEFAULT_MCP_EVENT_DEDUPE_WINDOW,
  DEFAULT_MCP_EVENT_INITIAL_BACKOFF_MS,
  DEFAULT_MCP_EVENT_MAX_BACKOFF_MS,
  createInMemoryCursorStore,
  subscribeMcpEvents,
} from './eventClient.js';
export type {
  McpEventCursorStore,
  McpEventHeaders,
  SubscribeMcpEventsOptions,
} from './eventClient.js';

export { createFileCursorStore, createSqlCursorStore } from './eventCursorStore.js';
export type { FileCursorStoreOptions, SqlCursorStoreOptions } from './eventCursorStore.js';

export { DEFAULT_EVENT_WEBHOOK_TTL_MS, defineMcpEvent } from './events.js';
export type {
  McpEventContext,
  McpEventDefinition,
  McpEventInput,
  McpEventOptions,
  McpEventResult,
  McpEventWebhookOptions,
} from './events.js';

export { createSqlWebhookSubscriptionStore } from './eventWebhooks.js';
export type {
  DeliveryClaimStatus,
  SqlWebhookSubscriptionRecord,
  SqlWebhookSubscriptionStore,
  SqlWebhookSubscriptionStoreOptions,
} from './eventWebhooks.js';

export { createMcpServerRegistry, effectiveMcpDefault, isMcpServerAdmin, mcpServerAccess } from './serverRegistry.js';
export type {
  McpServerRecord,
  McpServerRegistry,
  McpServerRegistryOptions,
  McpServerScopeName,
  McpServerUser,
  NewMcpServer,
  ResolvedMcpServer,
} from './serverRegistry.js';
export { buildMcpServerOpenApiRoutes, createMcpServerHandlers, createMcpServerRoutes } from './serverRoutes.js';
export type {
  McpServerHandlers,
  McpServerItem,
  McpServerOpenApiOptions,
  McpServerRouteAction,
  McpServerRoutesOptions,
} from './serverRoutes.js';

export { paginate } from './paginate.js';
export type { PaginateOptions, PaginateResult } from './paginate.js';

export {
  WELL_KNOWN_PROTECTED_RESOURCE_PATH,
  buildProtectedResourceMetadata,
  createProtectedResourceMetadataHandler,
  formatBearerWwwAuthenticate,
  resolveOAuthAuthorizationServer,
  resolveResourceMetadataUrl,
} from './prm.js';
export type {
  BearerWwwAuthenticateOptions,
  ProtectedResourceMetadata,
  ProtectedResourceMetadataHandler,
  ProtectedResourceMetadataHandlerOptions,
  ProtectedResourceMetadataOptions,
} from './prm.js';

export {
  SKILL_ENTRY_FILE,
  SKILL_INDEX_URI,
  SKILL_SUPPORT_DIRS,
  SKILLS_EXTENSION_ID,
  MAX_SKILL_FRONTMATTER_BYTES,
  createSkillProvider,
  isSupportPath,
  loadSkillsFromDirectory,
  mimeTypeForPath,
  parseSkillFrontmatter,
  parseSkillMetadata,
  resolveSkillSegments,
  sha256HexToWireDigest,
  toSkillWireEntry,
  wireDigestToSha256Hex,
} from './skills.js';
export type {
  LazySkillEntry,
  LazySkillFileMeta,
  LazySkillReadResult,
  LazySkillSource,
  SkillCatalogEntry,
  SkillDefinition,
  SkillFile,
  SkillIndexEntry,
  SkillManifestFile,
  SkillProvider,
  SkillProviderOptions,
  SkillReadEvent,
  SkillRegisterContext,
  SkillWireEntry,
  SkillWireResource,
} from './skills.js';
