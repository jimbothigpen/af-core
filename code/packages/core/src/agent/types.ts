/**
 * Shared types for `@agent-fabric/core/agent` (docs/ARCHITECTURE.md §2.7).
 *
 * The agent is a single-agent / subagent execution loop only. Cross-service
 * orchestration is intentionally out of scope and belongs to `af-orch`.
 */

import type { AgentPiiGuard } from './piiRun.js';
import type { z } from 'zod';
import type { ErrorLogger } from '../ops/errors.js';
import type {
  ChatMessage,
  ChatModel,
  ChatToolCall,
  ChatToolDefinition,
  TokenUsage,
} from '../ai/client.js';

/**
 * The signed-in person a tool runs for, with the rights they hold. It comes from the
 * caller's authentication, never from the model.
 */
export interface AgentToolActor {
  /** Stable identity of the person; absent when their authentication gives none. */
  subject?: string;
  roles: readonly string[];
  scopes: readonly string[];
  grants: readonly string[];
}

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
  /**
   * Who the call is for: in a chat the person asking, for a confirmed action the
   * person confirming. Absent when the runner was given no `actor`.
   */
  actor?: AgentToolActor;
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
  /**
   * Right this tool needs, as `<service>:<area>:<verb>` (see `@agent-fabric/core/contract`).
   * The built-in data agent uses it to offer a tool only to actors whose rights cover it.
   */
  right?: string;
  /** Marks a tool that destroys data even when its right verb is not `delete`. */
  destructive?: boolean;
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
  /** Set when `control` paused or stopped the run; `finishReason` is then `'stop'`. */
  status?: AgentControlStatus;
  stopReason?: string;
}

export type AgentFinishReason = 'stop' | 'max_steps' | 'budget' | 'timeout' | 'aborted' | 'error';

/** How {@link AgentControl} ended a run; absent for a run it did not end. */
export type AgentControlStatus = 'paused' | 'stopped';

/** What a control hook sees between two steps. */
export interface AgentRunState {
  /** Zero-based, counted across resumes: the step about to run (`beforeStep`) or just done (`afterStep`). */
  step: number;
  /** Copy of the conversation so far. */
  messages: ChatMessage[];
  usedTokens: number;
  /** Run time so far, without the time spent paused. */
  usedMs: number;
  /** `true` only for the first `beforeStep` of a resumed run, so that a hook does not pause it again. */
  resumed: boolean;
  /** `true` in `afterStep` when the model answered without a tool call: the run ends unless a message is added. */
  answered: boolean;
}

/** Answer of a control hook. `undefined` means continue. */
export type AgentControlAnswer =
  | 'continue'
  | undefined
  | void
  | { pause: true }
  | { addMessages: ChatMessage[] }
  | { stop: true; reason: string };

/**
 * Hooks called between two steps. They are raced against the run signal, so the
 * time a hook takes counts against `timeoutMs`; pause the run to wait for a person.
 */
export interface AgentControl {
  beforeStep?(state: AgentRunState): AgentControlAnswer | Promise<AgentControlAnswer>;
  afterStep?(state: AgentRunState): AgentControlAnswer | Promise<AgentControlAnswer>;
}

/**
 * A paused run as plain JSON. It holds the conversation and the step trace, and
 * nothing of the runner configuration (no keys, headers or tool context). Text
 * that a message or tool result itself contains is kept, so protect it like a chat log.
 */
export interface AgentCheckpoint {
  version: 1;
  tenantId: string;
  /** Next step to run. */
  step: number;
  messages: ChatMessage[];
  usedTokens: number;
  usage?: TokenUsage;
  usedMs: number;
  toolCalls: number;
  trace: AgentStepTrace[];
  /** Last model text. */
  text: string;
  /** The model had given its final answer; resume asks it again only with a new message. */
  answered: boolean;
}

/** Structured result returned by `run()`. */
export interface AgentRunResult {
  text: string;
  /** Full conversation, including tool round-trips. */
  messages: ChatMessage[];
  steps: AgentStepTrace[];
  audit: AgentAuditSummary;
  finishReason: AgentFinishReason;
  /** Set when `control` paused or stopped the run; `finishReason` is then `'stop'`. */
  status?: AgentControlStatus;
  stopReason?: string;
  /** Present with `status: 'paused'`; pass it to `resume()`. */
  checkpoint?: AgentCheckpoint;
}

/** Consistent event envelope emitted by `stream()`. */
export type AgentEvent =
  | { type: 'status'; status: AgentStatus; detail?: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: unknown }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; output?: string; error?: string }
  | { type: 'run_paused'; step: number; usedTokens: number; usedMs: number }
  | { type: 'run_resumed'; step: number; usedTokens: number; usedMs: number }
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
  /** The signed-in person the run works for; handed to every tool as `context.actor`. */
  actor?: Partial<AgentToolActor>;
  /** Maps a role to a `ChatModel` (typically a `FallbackLLM`). */
  resolveModel: AgentModelResolver;
  /**
   * Guard of the role `pii_guard` (see `piiGuardFromRoles`), asked at the start of
   * each run. The model then sees placeholders for personal data; tool arguments,
   * the reply and the run result hold the real values. The mapping lives for the
   * one run only.
   */
  piiGuard?: AgentPiiGuard | (() => AgentPiiGuard | undefined);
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