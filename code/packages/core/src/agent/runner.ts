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
 * The `control` option is asked between steps; a paused run is continued from
 * its JSON checkpoint with `resume()` / `resumeStream()`.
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
import { errorMessage } from '../ops/error-message.js';
import { createLogger, redactSensitiveFields } from '../ops/logger.js';
import { createPiiRun } from './piiRun.js';
import { resolvePublicAgentError, toSseResponse, type ToSseResponseOptions } from './sse.js';
import type {
  AgentAuditSummary,
  AgentCheckpoint,
  AgentControl,
  AgentControlStatus,
  AgentEvent,
  AgentFinishReason,
  AgentInput,
  AgentRunResult,
  AgentRunnerConfig,
  AgentStepTrace,
  AgentStream,
  AgentTool,
  AgentToolActor,
  AgentToolResult,
} from './types.js';

/** Per-call options accepted by `run()` / `stream()`. */
export interface AgentRunOptions {
  /** Aborts the run (client disconnect, parent cancellation, …). */
  signal?: AbortSignal;
  detached?: boolean;
  maxQueuedEvents?: number;
  /** Asked between steps to pause, redirect or stop the run. Not kept in a checkpoint. */
  control?: AgentControl;
}

/** The runner surface returned by {@link createAgentRunner}. */
export interface AgentRunner {
  run(input: AgentInput, options?: AgentRunOptions): Promise<AgentRunResult>;
  stream(input: AgentInput, options?: AgentRunOptions): AgentStream;
}

/** A runner that can go on from a checkpoint, with what is left of `maxSteps`, tokens and time. */
export interface ResumableAgentRunner extends AgentRunner {
  resume(
    checkpoint: AgentCheckpoint,
    extraMessages?: ChatMessage[],
    options?: AgentRunOptions,
  ): Promise<AgentRunResult>;
  resumeStream(
    checkpoint: AgentCheckpoint,
    extraMessages?: ChatMessage[],
    options?: AgentRunOptions,
  ): AgentStream;
}

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOOL_RESULT_CHARS = 24_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 180_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

const countSchema = z.number().int().nonnegative();
const toolCallSchema = z.object({ id: z.string(), name: z.string(), arguments: z.string() });
const messageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.enum(['system', 'user']), content: z.string() }),
  z.object({
    role: z.literal('assistant'),
    content: z.string().nullable(),
    toolCalls: z.array(toolCallSchema).optional(),
  }),
  z.object({ role: z.literal('tool'), content: z.string(), toolCallId: z.string(), name: z.string().optional() }),
]);
const usageSchema = z.object({
  promptTokens: z.number().optional(),
  completionTokens: z.number().optional(),
  totalTokens: z.number().optional(),
});
// A checkpoint comes back from storage: a damaged counter must not open a budget.
const checkpointSchema = z.object({
  version: z.literal(1),
  tenantId: z.string(),
  step: countSchema,
  messages: z.array(messageSchema),
  usedTokens: z.number().nonnegative(),
  usage: usageSchema.optional(),
  usedMs: z.number().nonnegative(),
  toolCalls: countSchema,
  trace: z.array(z.looseObject({ step: countSchema, type: z.enum(['model', 'tool']), durationMs: z.number() })),
  text: z.string(),
  answered: z.boolean(),
});

function parseCheckpoint(value: unknown, tenantId: string): AgentCheckpoint {
  const parsed = checkpointSchema.safeParse(value);
  if (!parsed.success) throw new TypeError('Invalid agent checkpoint');
  if (parsed.data.tenantId !== tenantId) throw new TypeError('Agent checkpoint belongs to another tenant');
  // A copy of the original, so the step trace keeps its key order.
  return structuredClone(value) as AgentCheckpoint;
}

// The pick* helpers copy known fields only, so that whatever else a caller or
// provider hung on these objects never reaches a checkpoint.
const pickToolCall = ({ id, name, arguments: args }: ChatToolCall): ChatToolCall => ({
  id,
  name,
  arguments: args,
});

function pickUsage({ promptTokens, completionTokens, totalTokens }: TokenUsage): TokenUsage {
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function pickMessage(message: ChatMessage): ChatMessage {
  if (message.role === 'tool') {
    return {
      role: 'tool',
      content: message.content,
      toolCallId: message.toolCallId,
      ...(message.name !== undefined ? { name: message.name } : {}),
    };
  }
  if (message.role === 'assistant') {
    return {
      role: 'assistant',
      content: message.content,
      ...(message.toolCalls ? { toolCalls: message.toolCalls.map(pickToolCall) } : {}),
    };
  }
  return { role: message.role, content: message.content };
}

function pickTrace(trace: AgentStepTrace): AgentStepTrace {
  return {
    ...trace,
    ...(trace.toolCalls ? { toolCalls: trace.toolCalls.map(pickToolCall) } : {}),
    ...(trace.usage ? { usage: pickUsage(trace.usage) } : {}),
  };
}

interface ToolContext {
  toolMap: Map<string, AgentTool>;
  toolDefs: ChatToolDefinition[];
}

/** A fresh copy for one tool call, so a tool cannot change the rights anyone else sees. */
export function toToolActor(actor: Partial<AgentToolActor>): AgentToolActor {
  return {
    ...(actor.subject ? { subject: actor.subject } : {}),
    roles: [...(actor.roles ?? [])],
    scopes: [...(actor.scopes ?? [])],
    grants: [...(actor.grants ?? [])],
  };
}

async function executeTool(
  call: ChatToolCall,
  context: ToolContext,
  step: number,
  signal: AbortSignal,
  maxChars: number,
  tenantId: string,
  now: () => number,
  config: Pick<AgentRunnerConfig, 'actor' | 'logger' | 'onError'>,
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
      Promise.resolve(
        tool.execute(validation.data, {
          signal,
          step,
          toolCallId: call.id,
          tenantId,
          ...(config.actor ? { actor: toToolActor(config.actor) } : {}),
        }),
      ),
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
          logger: config.logger,
          onError: config.onError,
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
  /** A validated checkpoint to go on from; `input` is then not used. */
  resume?: { checkpoint: AgentCheckpoint; extraMessages: ChatMessage[] };
  options: AgentRunOptions;
  emit: (event: AgentEvent) => Promise<void>;
  onAbort?: () => void;
  onPublicError?: (message: string) => void;
  tools: ToolContext;
}

async function execute(context: ExecuteContext): Promise<AgentRunResult> {
  const { config, input, options, emit, tools, resume } = context;
  const checkpoint = resume?.checkpoint;
  const { control } = options;
  const now = config.now ?? (() => Date.now());
  const sleep = config.sleep ?? defaultSleep;
  const startedAt = now();

  const maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxToolResultChars = config.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS;
  const tenantId = normalizeTenantId(config.tenantId ?? DEFAULT_TENANT_ID);
  const usedMsBefore = checkpoint?.usedMs ?? 0;
  const usedMs = (): number => usedMsBefore + (now() - startedAt);
  const retry = {
    maxRetries: config.retry?.maxRetries ?? DEFAULT_MAX_RETRIES,
    baseDelayMs: config.retry?.baseDelayMs ?? DEFAULT_RETRY_BASE_MS,
    maxDelayMs: config.retry?.maxDelayMs ?? DEFAULT_RETRY_MAX_MS,
    retryableStatuses: config.retry?.retryableStatuses ?? [],
  };

  const controller = new AbortController();
  let timedOut = false;
  const onTimeout = (): void => {
    timedOut = true;
    controller.abort(new Error('timeout'));
  };
  const timeLeftMs = timeoutMs - usedMsBefore;
  if (checkpoint && timeLeftMs <= 0) onTimeout();
  const timer = setTimeout(onTimeout, timeLeftMs);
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

  const messages = resume
    ? [...resume.checkpoint.messages, ...resume.extraMessages]
    : buildInitialMessages(config, input);
  const steps: AgentStepTrace[] = checkpoint ? [...checkpoint.trace] : [];
  let totalUsage: TokenUsage | undefined =
    checkpoint?.usage ?? (checkpoint?.usedTokens ? { totalTokens: checkpoint.usedTokens } : undefined);
  let toolCallCount = checkpoint?.toolCalls ?? 0;
  let finishReason: AgentFinishReason = 'stop';
  let error: string | undefined;
  let lastContent = checkpoint?.text ?? '';
  let finished = false;
  let model: ChatModel | undefined;
  let nextStep = checkpoint?.step ?? 0;
  let resumed = checkpoint !== undefined;
  let answered = checkpoint !== undefined && checkpoint.answered && resume!.extraMessages.length === 0;
  let controlStatus: AgentControlStatus | undefined;
  let stopReason: string | undefined;
  let pausedAt: AgentCheckpoint | undefined;

  const overTokenBudget = (): boolean =>
    config.maxTotalTokens !== undefined &&
    totalUsage?.totalTokens !== undefined &&
    totalUsage.totalTokens > config.maxTotalTokens;

  /** Asks one control hook; returns `end` for pause and stop, `added` when messages came in. */
  const consult = async (
    hook: 'beforeStep' | 'afterStep',
    step: number,
  ): Promise<'end' | 'added' | 'continue'> => {
    if (!control?.[hook]) return 'continue';
    const state = {
      step,
      messages: messages.map(pickMessage),
      usedTokens: totalUsage?.totalTokens ?? 0,
      usedMs: usedMs(),
      resumed: hook === 'beforeStep' && resumed,
      answered: hook === 'afterStep' && answered,
    };
    const answer = await raceAbort(Promise.resolve(control[hook](state)), signal);
    if (signal.aborted) throw signal.reason ?? new Error('aborted');
    if (!answer || answer === 'continue') return 'continue';
    if ('stop' in answer) {
      controlStatus = 'stopped';
      stopReason = answer.reason;
      return 'end';
    }
    if ('pause' in answer) {
      controlStatus = 'paused';
      return 'end';
    }
    messages.push(...answer.addMessages);
    if (answer.addMessages.length === 0) return 'continue';
    answered = false;
    return 'added';
  };

  await emit({ type: 'status', status: 'started' });
  if (checkpoint) {
    await emit({
      type: 'run_resumed',
      step: checkpoint.step,
      usedTokens: checkpoint.usedTokens,
      usedMs: checkpoint.usedMs,
    });
  }

  try {
    if (signal.aborted) {
      throw signal.reason ?? new Error('aborted');
    }
    model = await raceAbort(Promise.resolve(config.resolveModel(config.modelRole)), signal);
    const guard = typeof config.piiGuard === 'function' ? config.piiGuard() : config.piiGuard;
    const pii = guard ? createPiiRun(guard, signal, buildSystemPrompt(config)) : undefined;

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

    if (checkpoint && (answered || overTokenBudget())) {
      finished = true;
      if (!answered) finishReason = 'budget';
    }

    for (let step = nextStep; !finished && step < maxSteps; step += 1) {
      if (signal.aborted) {
        finishReason = timedOut ? 'timeout' : 'aborted';
        break;
      }

      if ((await consult('beforeStep', step)) === 'end') {
        finished = true;
        break;
      }
      resumed = false;

      await emit({ type: 'status', status: 'thinking' });
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      const request: ChatRequest = {
        messages: pii ? await raceAbort(pii.mask(messages), signal) : [...messages],
        ...(tools.toolDefs.length > 0 ? { tools: tools.toolDefs, toolChoice: 'auto' as const } : {}),
        ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
        ...(config.maxOutputTokens !== undefined ? { maxTokens: config.maxOutputTokens } : {}),
        signal,
      };

      const turnStarted = now();
      const answer = await performTurn(request);
      const completion = pii ? pii.restore(answer) : answer;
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
      if (pii && (completion.toolCalls.length > 0 || completion.content)) pii.remember(messages.at(-1)!, answer);

      steps.push({
        step,
        type: 'model',
        durationMs: now() - turnStarted,
        ...(completion.content ? { text: completion.content } : {}),
        ...(completion.toolCalls.length > 0 ? { toolCalls: completion.toolCalls } : {}),
        ...(completion.usage !== undefined ? { usage: completion.usage } : {}),
      });

      nextStep = step + 1;

      if (overTokenBudget()) {
        finished = true;
        finishReason = 'budget';
        break;
      }

      if (completion.toolCalls.length === 0) {
        answered = true;
        const next = await consult('afterStep', step);
        if (next === 'added') continue;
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

      if ((await consult('afterStep', step)) === 'end') {
        finished = true;
        break;
      }
    }

    if (!finished && finishReason === 'stop') {
      finishReason = signal.aborted ? (timedOut ? 'timeout' : 'aborted') : 'max_steps';
    }
    if (controlStatus === 'paused') {
      const usage = totalUsage ? pickUsage(totalUsage) : undefined;
      // The JSON round trip makes the checkpoint exactly what storage gives back.
      pausedAt = JSON.parse(
        JSON.stringify({
          version: 1,
          tenantId,
          step: nextStep,
          messages: messages.map(pickMessage),
          usedTokens: usage?.totalTokens ?? 0,
          usage,
          usedMs: usedMs(),
          toolCalls: toolCallCount,
          trace: steps.map(pickTrace),
          text: lastContent,
          answered,
        } satisfies AgentCheckpoint),
      ) as AgentCheckpoint;
      await emit({
        type: 'run_paused',
        step: pausedAt.step,
        usedTokens: pausedAt.usedTokens,
        usedMs: pausedAt.usedMs,
      });
    } else if (finishReason !== 'aborted' && finishReason !== 'timeout') {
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
    durationMs: usedMs(),
    finishReason,
    ...(error !== undefined ? { error } : {}),
    ...(controlStatus !== undefined ? { status: controlStatus } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
  };
  // Not awaited: a slow or stuck audit write must not hold up a finished run.
  void (async () => config.onAudit?.(audit))().catch((auditError: unknown) => {
    (config.logger ?? createLogger('af-core')).error('Agent audit hook failed', { error: redactSensitiveFields(auditError) });
  });

  return {
    text: lastContent,
    messages,
    steps,
    audit,
    finishReason,
    ...(controlStatus !== undefined ? { status: controlStatus } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(pausedAt !== undefined ? { checkpoint: pausedAt } : {}),
  };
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
export function createAgentRunner(config: AgentRunnerConfig): ResumableAgentRunner {
  const allTools = [...(config.tools ?? []), ...(config.mcpTools ?? [])];
  const toolMap = new Map<string, AgentTool>();
  for (const tool of allTools) {
    if (toolMap.has(tool.name)) throw new Error(`Duplicate agent tool name ${JSON.stringify(tool.name)}`);
    toolMap.set(tool.name, tool);
  }
  const tools: ToolContext = { toolMap, toolDefs: allTools.map(toToolDefinition) };

  const prepareResume = (
    value: AgentCheckpoint,
    extraMessages: ChatMessage[],
  ): NonNullable<ExecuteContext['resume']> => ({
    checkpoint: parseCheckpoint(value, normalizeTenantId(config.tenantId ?? DEFAULT_TENANT_ID)),
    extraMessages: [...extraMessages],
  });

  const startStream = (
    input: AgentInput,
    options: AgentRunOptions,
    resume?: ExecuteContext['resume'],
  ): AgentStream => {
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
          resume,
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
  };

  return {
    run: (input, options = {}) =>
      execute({ config, input, options, emit: async () => undefined, tools }),
    stream: (input, options = {}) => startStream(input, options),
    resume: async (checkpoint, extraMessages = [], options = {}) =>
      execute({
        config,
        input: '',
        resume: prepareResume(checkpoint, extraMessages),
        options,
        emit: async () => undefined,
        tools,
      }),
    resumeStream: (checkpoint, extraMessages = [], options = {}) =>
      startStream('', options, prepareResume(checkpoint, extraMessages)),
  };
}
