/**
 * `@agent-fabric/core/agent` — single-agent / subagent loop primitive
 * (docs/ARCHITECTURE.md §2.7).
 *
 * - `createAgentRunner`: standard runner (`modelRole` resolved via
 *   `@agent-fabric/core/ai`, `systemPrompt` + SEP-2640 skills, Zod local tools and
 *   external MCP tools, `maxSteps`/`timeoutMs`/token + output budgets,
 *   `AbortSignal`, `Retry-After` backoff).
 * - `runner.run(input)`: structured result + step trace + audit summary.
 * - `runner.stream(input)`: consistent event envelope with `toSseResponse()`.
 * - `control` run option: pause, redirect or stop between two steps;
 *   `runner.resume(checkpoint)` / `resumeStream(checkpoint)` go on later.
 * - `loadMcpTools`: adapt an MCP client's tools for the runner.
 *
 * Cross-service orchestration is out of scope and belongs to `af-orch`.
 */

export { buildSystemPrompt, createAgentRunner, toToolDefinition } from './runner.js';
export type { AgentRunOptions, AgentRunner, ResumableAgentRunner } from './runner.js';

export {
  DEFAULT_AGENT_MODEL_ROLE,
  MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH,
  composeAgentInstructions,
  createBuiltInAgentRegistry,
  defineBuiltInAgent,
  validateBuiltInAgents,
} from './definitions.js';
export type {
  AgentDefinitionSettingsStore,
  BuiltInAgentDefinition,
  BuiltInAgentInput,
  BuiltInAgentModelRole,
  BuiltInAgentRegistry,
  BuiltInAgentRegistryOptions,
  BuiltInAgentRole,
  BuiltInAgentSource,
  BuiltInAgentState,
  BuiltInAgentUpdate,
  BuiltInAgentView,
  ResolvedBuiltInAgent,
  ValidateBuiltInAgentsOptions,
} from './definitions.js';

export {
  buildAgentDefinitionOpenApiRoutes,
  createAgentDefinitionHandlers,
  createAgentDefinitionRoutes,
} from './definitionRoutes.js';
export type {
  AgentDefinitionAuthorize,
  AgentDefinitionHandlers,
  AgentDefinitionOpenApiOptions,
  AgentDefinitionRouteAction,
  AgentDefinitionRoutesOptions,
} from './definitionRoutes.js';

export {
  DATA_AGENT_DEFINITION,
  DATA_AGENT_KEY,
  DATA_AGENT_VERSION,
  DataAgentForbiddenError,
  DataAgentPendingActionError,
  DataAgentToolError,
  actorCoversRight,
  createDataAgent,
  dataAgentDefinition,
} from './dataAgent.js';
export type {
  DataAgentActor,
  DataAgentConfirmedAction,
  DataAgentDefinitionOptions,
  DataAgentOptions,
  DataAgentPendingAction,
  DataAgentRunner,
  DataAgentRunResult,
  DataAgentToolRight,
} from './dataAgent.js';

export {
  NoModelForRoleError,
  SETTINGS_AGENT_DEFINITION,
  SETTINGS_AGENT_KEY,
  SETTINGS_AGENT_TOOLS,
  SETTINGS_AGENT_VERSION,
  createSettingsAgent,
  publicSettingStringValue,
  redactKnownSecrets,
} from './settingsAgent.js';
export type {
  SettingsAgentDiff,
  SettingsAgentOptions,
  SettingsAgentProposal,
  SettingsAgentRefusedDiff,
} from './settingsAgent.js';

export {
  AGENT_DECISION_RETENTION_SETTING_KEY,
  DEFAULT_AGENT_DECISION_RETENTION_DAYS,
  buildAssistantOpenApiRoutes,
  createAssistantHandlers,
  createAssistantRoutes,
  pruneAgentDecisions,
} from './assistantRoutes.js';
export type {
  AssistantAuthorize,
  AssistantHandlers,
  AssistantOpenApiOptions,
  AssistantRouteAction,
  AssistantRoutesOptions,
} from './assistantRoutes.js';

export {
  DEFAULT_DATA_AGENT_ACTION_TTL_MS,
  buildDataAgentOpenApiRoutes,
  createDataAgentHandlers,
  createDataAgentRoutes,
} from './dataAgentRoutes.js';
export type {
  DataAgentAuthorize,
  DataAgentHandlers,
  DataAgentOpenApiOptions,
  DataAgentRouteAction,
  DataAgentRoutesOptions,
} from './dataAgentRoutes.js';

export { createAssistantEntryRoutes } from './assistantEntryRoutes.js';
export type { AssistantEntryRoutesOptions } from './assistantEntryRoutes.js';

export { createServiceAgents } from './serviceAgents.js';
export type {
  ServiceAgents,
  ServiceAgentsAction,
  ServiceAgentsModelRoles,
  ServiceAgentsOptions,
  ServiceAgentsRateLimit,
} from './serviceAgents.js';

export type {
  ServiceA2aActor,
  ServiceA2aContext,
  ServiceA2aMethod,
  ServiceA2aOptions,
  ServiceA2aSkill,
} from './serviceA2a.js';

export {
  SSE_HEADERS,
  createSseResponse,
  encodeSseEvent,
  formatSseEvent,
  parseSse,
  toSseResponse,
} from './sse.js';
export type { CreateSseResponseOptions, SseEvent } from './sse.js';

export { MCP_TOOL_INPUT_SCHEMA, loadMcpTools } from './mcpTools.js';
export type { LoadMcpToolsOptions } from './mcpTools.js';

export {
  BriefFileSchema,
  BriefLimitsSchema,
  ProxyFileSchema,
  RUN_FILES,
  TokenFileSchema,
  runFilesJsonSchema,
} from './runFiles.js';
export type { BriefFile, BriefLimits, ProxyFile, RunFileName, RunFilesJsonSchema, TokenFile } from './runFiles.js';

export type {
  AgentAuditSummary,
  AgentCheckpoint,
  AgentControl,
  AgentControlAnswer,
  AgentControlStatus,
  AgentEvent,
  AgentFinishReason,
  AgentInput,
  AgentModelResolver,
  AgentRetryOptions,
  AgentRunResult,
  AgentRunState,
  AgentRunnerConfig,
  AgentSkill,
  AgentStatus,
  AgentStepTrace,
  AgentStream,
  AgentTool,
  AgentToolActor,
  AgentToolContext,
  AgentToolResult,
  ChatMessage,
  ChatModel,
  ChatToolCall,
  ChatToolDefinition,
  McpToolClient,
  TokenUsage,
} from './types.js';export { piiGuardFromRoles } from './piiRun.js';
export type { AgentModelRoles, AgentPiiGuard, AgentRoutesModelRoles } from './piiRun.js';
