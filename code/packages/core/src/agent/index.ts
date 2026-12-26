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
 * - `loadMcpTools`: adapt an MCP client's tools for the runner.
 *
 * Cross-service orchestration is out of scope and belongs to `af-orch`.
 */

export { buildSystemPrompt, createAgentRunner, toToolDefinition } from './runner.js';
export type { AgentRunOptions, AgentRunner } from './runner.js';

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
  AgentEvent,
  AgentFinishReason,
  AgentInput,
  AgentModelResolver,
  AgentRetryOptions,
  AgentRunResult,
  AgentRunnerConfig,
  AgentSkill,
  AgentStatus,
  AgentStepTrace,
  AgentStream,
  AgentTool,
  AgentToolContext,
  AgentToolResult,
  ChatMessage,
  ChatModel,
  ChatToolCall,
  ChatToolDefinition,
  McpToolClient,
  TokenUsage,
} from './types.js';