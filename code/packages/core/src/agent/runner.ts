/**
 * Single-agent / subagent execution loop for `@agent-fabric/core/agent`.
 *
 * `createAgentRunner` builds a runner from a standard {@link AgentRunnerConfig}.
 * The same loop powers both execution modes:
 *
 * - `run(input)` executes to completion and returns a structured
 *   {@link AgentRunResult} (text, full message list, step trace, audit summary).
 * - `stream(input)` emits a consistent {@link AgentEvent} envelope
 *   (`status`, `text_delta`, `tool_call`, `tool_result`, `done`, `error`) that
 *   can be serialized to an SSE `Response` via `toSseResponse()`.
 *
 * Scope is deliberately limited to a single agent (optionally a subagent): it
 * never coordinates other services. Cross-service orchestration is `af-orch`.
 */

import { z } from 'zod';
import type {
  ChatCompletionResult,
  ChatMessage,
  ChatModel,
  ChatRequest,
  ChatToolCall,
  ChatToolDefinition,
  TokenUsage,
} from '../ai/client.js';
import { getErrorStatus, getRetryAfterMs } from '../ai/retryAfter.js';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '../auth/actor.js';
import { applyOutputBudget } from '../mcp/budget.js';
import { createLogger, redactSensitiveFields, type Logger } from '../ops/logger.js';
import { resolvePublicAgentError, toSseResponse, type ToSseResponseOptions } from './sse.js';
import type {
  AgentAuditSummary,
  AgentEvent,
  AgentFinishReason,
  AgentInput,
  AgentRunResult,
  AgentRunnerConfig,
  AgentStepTrace,
  AgentStream,
  AgentTool,
  AgentToolResult,
} from './types.js';

/** Per-call options accepted by `run()` / `stream()`. */
export interface AgentRunOptions {
  /** Aborts the run (client disconnect, parent cancellation, …). */
  signal?: AbortSignal;
  detached?: boolean;
  maxQueuedEvents?: number;
}

/** The runner surface returned by {@link createAgentRunner}. */
export interface AgentRunner {
  run(input: AgentInput, options?: AgentRunOptions): Promise<AgentRunResult>;
  stream(input: AgentInput, options?: AgentRunOptions): AgentStream;
}

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOOL_RESULT_CHARS = 24_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 180_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let defaultAgentLogger: Logger | undefined;

function getDefaultAgentLogger(): Logger {
  defaultAgentLogger ??= createLogger('af-core');
  return defaultAgentLogger;
}

function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage | undefined {
  const bTotal =
    b.totalTokens ??
    (b.promptTokens !== undefined || b.completionTokens !== undefined
      ? (b.promptTokens ?? 0) + (b.completionTokens ?? 0)
      : undefined);

  if (b.promptTokens === undefined && b.completionTokens === undefined && bTotal === undefined) {
    return a;
  }

  const promptTokens =
    a?.promptTokens !== undefined || b.promptTokens !== undefined
      ? (a?.promptTokens ?? 0) + (b.promptTokens ?? 0)
      : undefined;
  const completionTokens =
    a?.completionTokens !== undefined || b.completionTokens !== undefined
      ? (a?.completionTokens ?? 0) + (b.completionTokens ?? 0)
      : undefined;
  const totalTokens =
    a?.totalTokens !== undefined || bTotal !== undefined
      ? (a?.totalTokens ?? 0) + (bTotal ?? 0)
      : undefined;

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeJsonParse(raw: string | undefined): unknown {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

/** Converts a Zod tool schema into an OpenAI function `parameters` object. */
export function toToolDefinition(tool: AgentTool): ChatToolDefinition {
  if (tool.parametersJsonSchema !== undefined) {
    return {
      name: tool.name,
      description: tool.description,
      parameters: tool.parametersJsonSchema,
    };
  }
  let parameters: Record<string, unknown>;
  try {
    const json = z.toJSONSchema(tool.inputSchema, { io: 'input' }) as Record<string, unknown>;
    delete json.$schema;
    parameters = json;
  } catch {
    parameters = { type: 'object', properties: {} };
  }
  return {
    name: tool.name,
    description: tool.description,
    parameters,
  };
}

/** Builds the system prompt, including SEP-2640 skill injection. */
export function buildSystemPrompt(config: Pick<AgentRunnerConfig, 'systemPrompt' | 'skills'>): string | undefined {
  const parts: string[] = [];
  if (config.systemPrompt && config.systemPrompt.trim() !== '') parts.push(config.systemPrompt.trim());
  if (config.skills && config.skills.length > 0) {
    const skillParts = config.skills.map((skill) => {
      const header = skill.description ? `## ${skill.name}\n${skill.description}` : `## ${skill.name}`;
      return `${header}\n\n${skill.body}`.trim();
    });
    parts.push(`# Skills\n\n${skillParts.join('\n\n')}`);
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function buildInitialMessages(
  config: Pick<AgentRunnerConfig, 'systemPrompt' | 'skills'>,
  input: AgentInput,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const system = buildSystemPrompt(config);
  if (system !== undefined) messages.push({ role: 'system', content: system });
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else {
    messages.push(...input.messages);
  }
  return messages;
}

interface ToolContext {
  toolMap: Map<string, AgentTool>;
  toolDefs: ChatToolDefinition[];
}

async function executeTool(
  call: ChatToolCall,
  context: ToolContext,
  step: number,
  signal: AbortSignal,
  maxChars: number,
  tenantId: string,
  now: () => number,
  errorOptions: Pick<AgentRunnerConfig, 'logger' | 'onError'>,
): Promise<AgentToolResult> {
  const startedAt = now();
  const tool = context.toolMap.get(call.name);
  if (!tool) {
    return {
      toolCallId: call.id,
      name: call.name,
      ok: false,
      output: '',
      durationMs: now() - startedAt,
      error: applyOutputBudget(`Unknown tool ${JSON.stringify(call.name)}`, maxChars).text,
    };
  }

  const parsed = safeJsonParse(call.arguments);
  const validation = tool.inputSchema.safeParse(parsed);
  if (!validation.success) {
    return {
      toolCallId: call.id,
      name: call.name,
      ok: false,
      output: '',
      durationMs: now() - startedAt,
      error: applyOutputBudget(
        `Invalid arguments for tool ${JSON.stringify(call.name)}: ${validation.error.message}`,
        maxChars,
      ).text,
    };
  }

  try {
    if (signal.aborted) {
      throw signal.reason ?? new Error('aborted');
    }
    const output = await raceAbort(
      Promise.resolve(tool.execute(validation.data, { signal, step, toolCallId: call.id, tenantId })),
      signal,
    );
    const budget = applyOutputBudget(output, maxChars);
    return {
      toolCallId: call.id,
      name: call.name,
      ok: true,
      output: budget.text,
      durationMs: now() - startedAt,
    };
  } catch (error) {
    const publicErrorText = signal.aborted
      ? 'outcome unknown: cancelled'
      : resolvePublicAgentError(error, {
          logger: errorOptions.logger,
          onError: errorOptions.onError,
          context: { source: 'tool', toolName: call.name, toolCallId: call.id },
          logMessage: 'Agent tool error',
        }).message;
    return {
      toolCallId: call.id,
      name: call.name,
      ok: false,
      output: '',
      durationMs: now() - startedAt,
      error: applyOutputBudget(publicErrorText, maxChars).text,
    };
  }
}

function isRetryableStatus(status: number | undefined, extra: readonly number[]): boolean {
  if (status === undefined) return false;
  return status === 429 || status === 503 || extra.includes(status);
}

/** Races a promise against an abort signal so a hung model cannot block. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new Error('aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

interface ExecuteContext {
  config: AgentRunnerConfig;
  input: AgentInput;
  options: AgentRunOptions;
  emit: (event: AgentEvent) => Promise<void>;
  onAbort?: () => void;
  onPublicError?: (message: string) => void;
  tools: ToolContext;
}

async function execute(context: ExecuteContext): Promise<AgentRunResult> {
  const { config, input, options, emit, tools } = context;
  const now = config.now ?? (() => Date.now());
  const sleep = config.sleep ?? defaultSleep;
  const startedAt = now();

  const maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxToolResultChars = config.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS;
  const tenantId = normalizeTenantId(config.tenantId ?? DEFAULT_TENANT_ID);
  const retry = {
    maxRetries: config.retry?.maxRetries ?? DEFAULT_MAX_RETRIES,
    baseDelayMs: config.retry?.baseDelayMs ?? DEFAULT_RETRY_BASE_MS,
    maxDelayMs: config.retry?.maxDelayMs ?? DEFAULT_RETRY_MAX_MS,
    retryableStatuses: config.retry?.retryableStatuses ?? [],
  };

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('timeout'));
  }, timeoutMs);
  const external = options.signal;
  const onExternalAbort = (): void => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const signal = controller.signal;
  const onAbort = (): void => context.onAbort?.();
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  const messages = buildInitialMessages(config, input);
  const steps: AgentStepTrace[] = [];
  let totalUsage: TokenUsage | undefined;
  let toolCallCount = 0;
  let finishReason: AgentFinishReason = 'stop';
  let error: string | undefined;
  let lastContent = '';
  let finished = false;
  let model: ChatModel | undefined;

  await emit({ type: 'status', status: 'started' });

  try {
    if (signal.aborted) {
      throw signal.reason ?? new Error('aborted');
    }
    model = await raceAbort(Promise.resolve(config.resolveModel(config.modelRole)), signal);

    const performTurn = async (request: ChatRequest): Promise<ChatCompletionResult> => {
      let attempt = 0;
      for (;;) {
        try {
          return await raceAbort(model!.complete(request), signal);
        } catch (turnError) {
          if (signal.aborted) throw turnError;
          const status = getErrorStatus(turnError);
          if (!isRetryableStatus(status, retry.retryableStatuses) || attempt >= retry.maxRetries) {
            throw turnError;
          }
          const retryAfter = getRetryAfterMs(turnError, now());
          const delay = Math.min(retryAfter ?? retry.baseDelayMs, retry.maxDelayMs);
          await emit({ type: 'status', status: 'thinking', detail: `retry_after:${delay}ms` });
          await raceAbort(sleep(delay), signal);
          if (signal.aborted) throw turnError;
          attempt += 1;
        }
      }
    };

    for (let step = 0; step < maxSteps; step += 1) {
      if (signal.aborted) {
        finishReason = timedOut ? 'timeout' : 'aborted';
        break;
      }

      await emit({ type: 'status', status: 'thinking' });
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      const request: ChatRequest = {
        messages: [...messages],
        ...(tools.toolDefs.length > 0 ? { tools: tools.toolDefs, toolChoice: 'auto' as const } : {}),
        ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
        ...(config.maxOutputTokens !== undefined ? { maxTokens: config.maxOutputTokens } : {}),
        signal,
      };

      const turnStarted = now();
      const completion = await performTurn(request);
      if (completion.usage) {
        totalUsage = addUsage(totalUsage, completion.usage);
      }

      if (completion.content) {
        lastContent = completion.content;
        await emit({ type: 'text_delta', text: completion.content });
      }

      if (completion.toolCalls.length > 0) {
        messages.push({ role: 'assistant', content: completion.content ?? null, toolCalls: completion.toolCalls });
      } else if (completion.content) {
        messages.push({ role: 'assistant', content: completion.content });
      }

      steps.push({
        step,
        type: 'model',
        durationMs: now() - turnStarted,
        ...(completion.content ? { text: completion.content } : {}),
        ...(completion.toolCalls.length > 0 ? { toolCalls: completion.toolCalls } : {}),
        ...(completion.usage !== undefined ? { usage: completion.usage } : {}),
      });

      if (
        config.maxTotalTokens !== undefined &&
        totalUsage?.totalTokens !== undefined &&
        totalUsage.totalTokens > config.maxTotalTokens
      ) {
        finished = true;
        finishReason = 'budget';
        break;
      }

      if (completion.toolCalls.length === 0) {
        finished = true;
        finishReason = 'stop';
        break;
      }

      await emit({ type: 'status', status: 'tool_call' });
      const toolStarted = now();
      const results: AgentToolResult[] = [];
      for (const call of completion.toolCalls) {
        let result: AgentToolResult;
        if (signal.aborted) {
          result = {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            output: '',
            durationMs: 0,
            error: 'not run: cancelled',
          };
        } else {
          toolCallCount += 1;
          await emit({ type: 'tool_call', id: call.id, name: call.name, arguments: safeJsonParse(call.arguments) });
          result = await executeTool(call, tools, step, signal, maxToolResultChars, tenantId, now, config);
        }
        results.push(result);
        messages.push({
          role: 'tool',
          content: result.ok ? result.output : result.error ?? '',
          toolCallId: call.id,
          name: call.name,
        });
        await emit({
          type: 'tool_result',
          id: call.id,
          name: call.name,
          ok: result.ok,
          ...(result.ok ? { output: result.output } : { error: result.error }),
        });
      }
      steps.push({ step, type: 'tool', durationMs: now() - toolStarted, toolResults: results });
      await emit({ type: 'status', status: 'tool_result' });

      if (signal.aborted) {
        finishReason = timedOut ? 'timeout' : 'aborted';
        break;
      }
    }

    if (!finished && finishReason === 'stop') {
      finishReason = signal.aborted ? (timedOut ? 'timeout' : 'aborted') : 'max_steps';
    }
    if (finishReason !== 'aborted' && finishReason !== 'timeout') {
      await emit({ type: 'status', status: 'finalizing' });
    }
  } catch (runError) {
    error = errorMessage(runError);
    finishReason = signal.aborted ? (timedOut ? 'timeout' : 'aborted') : 'error';
    // A cancelled or timed-out run is no fault: nothing to log, and the reason may hold internal text.
    const publicError = signal.aborted
      ? timedOut ? 'timeout' : 'aborted'
      : resolvePublicAgentError(runError, {
          logger: config.logger,
          onError: config.onError,
          context: { source: 'model' },
          logMessage: 'Agent execution error',
        }).message;
    context.onPublicError?.(publicError);
    await emit({ type: 'error', error: publicError, finishReason });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    external?.removeEventListener('abort', onExternalAbort);
  }

  const audit: AgentAuditSummary = {
    modelRole: config.modelRole,
    model: model?.model ?? '',
    tenantId,
    steps: steps.length,
    toolCalls: toolCallCount,
    ...(totalUsage?.promptTokens !== undefined ? { promptTokens: totalUsage.promptTokens } : {}),
    ...(totalUsage?.completionTokens !== undefined ? { completionTokens: totalUsage.completionTokens } : {}),
    ...(totalUsage?.totalTokens !== undefined ? { totalTokens: totalUsage.totalTokens } : {}),
    durationMs: now() - startedAt,
    finishReason,
    ...(error !== undefined ? { error } : {}),
  };
  if (config.onAudit) {
    try {
      await Promise.resolve(config.onAudit(audit));
    } catch (auditError) {
      const logger = config.logger ?? getDefaultAgentLogger();
      logger.error('Agent audit hook failed', {
        error: redactSensitiveFields(auditError),
      });
    }
  }

  return { text: lastContent, messages, steps, audit, finishReason };
}

interface Channel {
  push(value: AgentEvent): Promise<void>;
  close(): void;
  abort(): void;
  stream: AsyncIterable<AgentEvent>;
}

function createChannel(maxQueuedEvents: number, onReturn: () => void): Channel {
  const buffer: AgentEvent[] = [];
  let waiting: ((result: IteratorResult<AgentEvent>) => void) | undefined;
  let space: (() => void) | undefined;
  let closed = false;
  let aborted = false;
  const close = (): void => {
    closed = true;
    space?.();
    space = undefined;
    waiting?.({ value: undefined as never, done: true });
    waiting = undefined;
  };

  return {
    async push(value): Promise<void> {
      const isFinal = value.type === 'error' || value.type === 'done';
      while (!closed) {
        if (waiting) {
          const resolve = waiting;
          waiting = undefined;
          resolve({ value, done: false });
          return;
        }
        if (buffer.length < maxQueuedEvents) {
          buffer.push(value);
          return;
        }
        const last = buffer.at(-1);
        if (last?.type === 'text_delta' && value.type === 'text_delta') {
          last.text += value.text;
          return;
        }
        if (aborted) {
          // Deliver terminal events even when aborted on a full queue, unless the reader closed.
          if (isFinal) buffer.push(value);
          return;
        }
        await new Promise<void>((resolve) => { space = resolve; });
      }
    },
    close,
    abort(): void {
      aborted = true;
      space?.();
      space = undefined;
    },
    stream: {
      [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
        return {
          next(): Promise<IteratorResult<AgentEvent>> {
            if (buffer.length > 0) {
              const value = buffer.shift()!;
              space?.();
              space = undefined;
              return Promise.resolve({ value, done: false });
            }
            if (closed) return Promise.resolve({ value: undefined as never, done: true });
            return new Promise((resolve) => { waiting = resolve; });
          },
          return(): Promise<IteratorResult<AgentEvent>> {
            buffer.length = 0;
            close();
            onReturn();
            return Promise.resolve({ value: undefined as never, done: true });
          },
        };
      },
    },
  };
}

function createAgentStream(
  iterable: AsyncIterable<AgentEvent>,
  sseOptions?: ToSseResponseOptions,
): AgentStream {
  return {
    [Symbol.asyncIterator]: () => iterable[Symbol.asyncIterator](),
    toSseResponse: () => toSseResponse(iterable, sseOptions),
  };
}

/**
 * Creates a single-agent runner from a standard configuration.
 *
 * @example
 * ```ts
 * const runner = createAgentRunner({
 *   modelRole: 'assistant',
 *   resolveModel: (role) => fallbackLLM,
 *   systemPrompt: 'You are a research assistant.',
 *   tools: [searchTool],
 *   maxSteps: 6,
 *   timeoutMs: 60_000,
 * });
 * const result = await runner.run('Summarize the latest notes.');
 * ```
 */
export function createAgentRunner(config: AgentRunnerConfig): AgentRunner {
  const allTools = [...(config.tools ?? []), ...(config.mcpTools ?? [])];
  const toolMap = new Map<string, AgentTool>();
  for (const tool of allTools) {
    if (toolMap.has(tool.name)) throw new Error(`Duplicate agent tool name ${JSON.stringify(tool.name)}`);
    toolMap.set(tool.name, tool);
  }
  const tools: ToolContext = { toolMap, toolDefs: allTools.map(toToolDefinition) };

  return {
    run: (input, options = {}) =>
      execute({ config, input, options, emit: async () => undefined, tools }),
    stream(input, options = {}) {
      const maxQueuedEvents = options.maxQueuedEvents ?? 1000;
      if (!Number.isSafeInteger(maxQueuedEvents) || maxQueuedEvents < 1) {
        throw new RangeError('maxQueuedEvents must be a positive safe integer');
      }
      const controller = new AbortController();
      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const channel = createChannel(maxQueuedEvents, () => {
        if (!options.detached) controller.abort(new Error('stream reader closed'));
      });
      const onAbort = (): void => channel.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) channel.abort();
      void (async () => {
        let publicErrorMessage: string | undefined;
        try {
          const result = await execute({
            config,
            input,
            options: { ...options, signal },
            emit: (event) => channel.push(event),
            onAbort: () => channel.abort(),
            onPublicError: (message) => {
              publicErrorMessage = message;
            },
            tools,
          });
          const streamResult =
            publicErrorMessage !== undefined && result.audit.error !== undefined
              ? { ...result, audit: { ...result.audit, error: publicErrorMessage } }
              : result;
          await channel.push({ type: 'done', result: streamResult });
        } catch (streamError) {
          const message = signal.aborted
            ? 'aborted'
            : resolvePublicAgentError(streamError, {
                logger: config.logger,
                onError: config.onError,
                context: { source: 'stream' },
                logMessage: 'Agent stream error',
              }).message;
          await channel.push({ type: 'error', error: message, finishReason: 'error' });
        } finally {
          signal.removeEventListener('abort', onAbort);
          channel.close();
        }
      })();
      return createAgentStream(channel.stream, {
        logger: config.logger,
        onError: config.onError,
      });
    },
  };
}