/**
 * Shared types for `@agent-fabric/core/agent` (docs/ARCHITECTURE.md §2.7).
 *
 * The agent is a single-agent / subagent execution loop only. Cross-service
 * orchestration is intentionally out of scope and belongs to `af-orch`.
 */

import type { z } from 'zod';
import type { ErrorLogger } from '../ops/errors.js';
import type {
  ChatMessage,
  ChatModel,
  ChatToolCall,
  ChatToolDefinition,
  TokenUsage,
} from '../ai/client.js';

/** Runtime context handed to a local tool executor. */
export interface AgentToolContext {
  /** Aborts when the run times out or the caller cancels. */
  signal: AbortSignal;
  /** Zero-based loop step that requested the tool call. */
  step: number;
  /** Provider-assigned tool call id. */
  toolCallId: string;
  /** Tenant scope for the run; defaults to `'default'`. */
  tenantId: string;
}

/**
 * A Zod-validated local tool.
 *
 * `inputSchema` is a Zod schema; it is converted to JSON Schema for the model
 * and used to validate/parse arguments before the executor runs.
 */
export interface AgentTool<Schema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  inputSchema: Schema;
  /** Optional pre-built JSON Schema sent directly to the model instead of converting `inputSchema`. */
  parametersJsonSchema?: Record<string, unknown>;
  readOnly?: boolean;
  // Bivariant parameter position so `AgentTool<SpecificSchema>` is assignable to
  // `AgentTool` (which defaults to `z.ZodType`) without losing author-time types.
  execute: {
    bivarianceHack(args: z.output<Schema>, context: AgentToolContext): unknown | Promise<unknown>;
  }['bivarianceHack'];
}

/** A minimal MCP client surface (matches `@modelcontextprotocol/server` / `@modelcontextprotocol/client` `Client`). */
export interface McpToolClient {
  listTools(params?: Record<string, unknown>): Promise<{
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: unknown,
    options?: unknown,
  ): Promise<{
    content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
    structuredContent?: unknown;
    isError?: boolean;
  }>;
}

/** A SEP-2640 skill injected into the system prompt. */
export interface AgentSkill {
  name: string;
  description?: string;
  /** Full `SKILL.md` body. */
  body: string;
}

/** A single step in the execution trace. */
export interface AgentStepTrace {
  step: number;
  type: 'model' | 'tool';
  durationMs: number;
  /** Model text for model steps. */
  text?: string;
  /** Tool calls requested by the model. */
  toolCalls?: ChatToolCall[];
  /** Tool executions performed in this step. */
  toolResults?: AgentToolResult[];
  usage?: TokenUsage;
  error?: string;
}

/** Outcome of a single tool invocation. */
export interface AgentToolResult {
  toolCallId: string;
  name: string;
  ok: boolean;
  /** Serialized (and budget-capped) tool output. */
  output: string;
  durationMs: number;
  error?: string;
}

/** Audit-friendly summary attached to every run. */
export interface AgentAuditSummary {
  modelRole: string;
  model: string;
  /** Tenant scope for the run; defaults to `'default'`. */
  tenantId: string;
  steps: number;
  toolCalls: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  durationMs: number;
  finishReason: AgentFinishReason;
  error?: string;
}

export type AgentFinishReason = 'stop' | 'max_steps' | 'budget' | 'timeout' | 'aborted' | 'error';

/** Structured result returned by `run()`. */
export interface AgentRunResult {
  text: string;
  /** Full conversation, including tool round-trips. */
  messages: ChatMessage[];
  steps: AgentStepTrace[];
  audit: AgentAuditSummary;
  finishReason: AgentFinishReason;
}

/** Consistent event envelope emitted by `stream()`. */
export type AgentEvent =
  | { type: 'status'; status: AgentStatus; detail?: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: unknown }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; output?: string; error?: string }
  | { type: 'done'; result: AgentRunResult }
  | { type: 'error'; error: string; finishReason: AgentFinishReason };

export type AgentStatus =
  | 'started'
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'finalizing'
  | 'done'
  | 'error';

/** Input accepted by `run()` / `stream()`. */
export type AgentInput = string | { messages: ChatMessage[] };

/** A streamed run that can be iterated or serialized to an SSE response. */
export interface AgentStream extends AsyncIterable<AgentEvent> {
  /** Web Standard `Response` (`text/event-stream`). Consumes the stream. */
  toSseResponse(): Response;
}

/** Resolves a declared role to a concrete chat model. */
export type AgentModelResolver = (role: string) => ChatModel | Promise<ChatModel>;

export interface AgentRetryOptions {
  /** Retries on `429`/`503` (and other saturation statuses). Default `2`. */
  maxRetries?: number;
  /** Fallback delay when no `Retry-After` is present. Default `5_000`. */
  baseDelayMs?: number;
  /** Upper bound for a single backoff wait. Default `180_000`. */
  maxDelayMs?: number;
  /** Additional statuses treated as retryable. */
  retryableStatuses?: readonly number[];
}

/** Context passed to {@link AgentRunnerConfig.onError} for unexpected failures. */
export interface AgentErrorContext {
  source: 'model' | 'tool' | 'stream';
  requestId: string;
  toolName?: string;
  toolCallId?: string;
}

/** Standard runner configuration. */
export interface AgentRunnerConfig {
  /** Role name resolved through `@agent-fabric/core/ai` (e.g. `assistant`). */
  modelRole: string;
  /** Tenant scope for the run; defaults to `'default'`. */
  tenantId?: string;
  /** Maps a role to a `ChatModel` (typically a `FallbackLLM`). */
  resolveModel: AgentModelResolver;
  /** Base system prompt. */
  systemPrompt?: string;
  /** SEP-2640 skills injected into the system prompt. */
  skills?: readonly AgentSkill[];
  /** Zod-validated local tools. */
  tools?: readonly AgentTool[];
  /** Pre-loaded external MCP tools (see `loadMcpTools`). */
  mcpTools?: readonly AgentTool[];
  /** Maximum loop iterations. Default `8`. */
  maxSteps?: number;
  /** Hard wall-clock timeout for the whole run. Default `120_000`. */
  timeoutMs?: number;
  /** Per-completion output token cap passed to the provider. */
  maxOutputTokens?: number;
  /** Total token budget across the run. */
  maxTotalTokens?: number;
  /** Character cap for a single tool result. Default `24_000`. */
  maxToolResultChars?: number;
  /** Sampling temperature. */
  temperature?: number;
  /** Retry/backoff behaviour. */
  retry?: AgentRetryOptions;
  /** Clock/sleep injection for deterministic tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Optional audit sink; receives the final summary. */
  onAudit?: (summary: AgentAuditSummary) => void;
  /** Optional logger for unexpected (non-`PublicError`) failures. */
  logger?: ErrorLogger;
  /** Optional error hook; receives unexpected (non-`PublicError`) failures. */
  onError?: (error: unknown, context?: AgentErrorContext) => void;
}

export type { ChatMessage, ChatModel, ChatToolCall, ChatToolDefinition, TokenUsage };