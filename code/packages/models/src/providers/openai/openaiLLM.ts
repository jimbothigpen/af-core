import OpenAI from 'openai';
import { Stream } from 'openai/core/streaming';
import { zodTextFormat, zodResponseFormat } from 'openai/helpers/zod';
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionToolMessageParam,
} from 'openai/resources/index.mjs';
import { parse } from 'partial-json';
import { repairJson } from '@toolsycc/json-repair';
import z from 'zod';
import BaseLLM from '../../base/llm.js';
import type {
  FetchLike,
  GenerateObjectInput,
  GenerateOptions,
  GenerateTextInput,
  GenerateTextOutput,
  Message,
  StreamTextOutput,
  ThinkingLevel,
} from '../../types.js';

export type OpenAILLMConfig = {
  apiKey: string;
  model: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  options?: GenerateOptions;
  fetchImpl?: FetchLike;
  thinkingLevel?: ThinkingLevel;
  getThinkingLevel?: () => ThinkingLevel | undefined;
};

function buildReasoningExtraParams(
  level?: ThinkingLevel,
): Record<string, any> {
  if (!level) return {};
  if (level === 'off') {
    return {
      reasoning_effort: 'none',
      chat_template_kwargs: { enable_thinking: false },
    };
  }
  return {
    reasoning_effort: level,
  };
}

function isUnsupportedParamError(err: any): boolean {
  const status = err?.status ?? err?.statusCode;
  if (status !== 400 && status !== 422) return false;
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('reasoning') ||
    msg.includes('chat_template_kwargs') ||
    msg.includes('unknown') ||
    msg.includes('unsupported') ||
    msg.includes('extra_forbidden')
  );
}

/** Error raised when model tool call arguments are not valid JSON. */
export class InvalidToolArgumentsError extends Error {
  readonly toolName?: string;
  readonly rawArguments: string;

  constructor(
    message: string,
    options?: { toolName?: string; rawArguments?: string; cause?: unknown },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'InvalidToolArgumentsError';
    this.toolName = options?.toolName;
    this.rawArguments = options?.rawArguments ?? '';
  }
}

/** Error thrown when an SSE stream ends without a finish reason or `[DONE]` sentinel. */
export class StreamIncompleteError extends Error {
  readonly code = 'stream_incomplete';

  constructor(message = 'Stream ended without finish reason or [DONE]') {
    super(message);
    this.name = 'StreamIncompleteError';
  }
}

/** Passes an SSE body on unchanged and calls `onDone` at its `[DONE]` line, which the SDK does not report. */
function watchForDone(response: Response, onDone: () => void): Response {
  const decoder = new TextDecoder();
  let tail = '';
  const watcher = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      tail += decoder.decode(chunk, { stream: true });
      if (/(^|[\r\n])data: ?\[DONE\]/.test(tail)) onDone();
      tail = tail.slice(-16);
      controller.enqueue(chunk);
    },
  });
  return new Response(response.body?.pipeThrough(watcher), response);
}

export type OpenAITokenUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
};

function normalizeUsage(
  rawUsage: OpenAI.CompletionUsage | null | undefined,
): OpenAITokenUsage | undefined {
  if (!rawUsage || typeof rawUsage !== 'object') return undefined;

  const promptTokens =
    typeof rawUsage.prompt_tokens === 'number' &&
    Number.isFinite(rawUsage.prompt_tokens)
      ? rawUsage.prompt_tokens
      : undefined;
  const completionTokens =
    typeof rawUsage.completion_tokens === 'number' &&
    Number.isFinite(rawUsage.completion_tokens)
      ? rawUsage.completion_tokens
      : undefined;
  const totalTokens =
    typeof rawUsage.total_tokens === 'number' &&
    Number.isFinite(rawUsage.total_tokens)
      ? rawUsage.total_tokens
      : undefined;

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function parseToolArguments(
  raw: string | undefined,
  toolName?: string,
): Record<string, any> {
  if (!raw || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new InvalidToolArgumentsError(
      `Invalid JSON tool arguments${toolName ? ` for "${toolName}"` : ''}`,
      { toolName, rawArguments: raw, cause: err },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidToolArgumentsError(
      `Tool arguments must be a JSON object${toolName ? ` for "${toolName}"` : ''}`,
      { toolName, rawArguments: raw },
    );
  }
  return parsed as Record<string, any>;
}

const parsePartialToolArgs = (raw: string | undefined): Record<string, any> => {
  if (!raw || raw.trim() === '') return {};
  try {
    const parsed = parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : {};
  } catch {
    return {};
  }
};

function toOpenAIToolChoice(
  choice: GenerateOptions['toolChoice'],
): OpenAI.Chat.Completions.ChatCompletionToolChoiceOption | undefined {
  if (
    choice === undefined ||
    choice === 'auto' ||
    choice === 'none' ||
    choice === 'required'
  ) {
    return choice;
  }
  if ('name' in choice) {
    return { type: 'function', function: { name: choice.name } };
  }
  return choice;
}

function toOpenAIResponseFormat(
  responseFormat: GenerateOptions['responseFormat'],
): OpenAI.Chat.Completions.ChatCompletionCreateParams['response_format'] | undefined {
  if (!responseFormat) return undefined;
  if (responseFormat.type === 'json_schema') {
    return {
      type: 'json_schema',
      json_schema: {
        name: responseFormat.name,
        schema: responseFormat.schema,
        ...(responseFormat.strict !== undefined
          ? { strict: responseFormat.strict }
          : {}),
      },
    };
  }
  return { type: responseFormat.type };
}

function resolveOpenAIRequestOptions(
  input: GenerateTextInput,
  configOptions?: GenerateOptions,
): { signal?: AbortSignal; timeout?: number } | undefined {
  const baseSignal =
    input.signal ?? input.options?.signal ?? configOptions?.signal;
  const timeoutMs = input.options?.timeoutMs ?? configOptions?.timeoutMs;
  const signals: AbortSignal[] = [];
  if (baseSignal) signals.push(baseSignal);
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  const signal =
    signals.length === 0
      ? undefined
      : signals.length === 1
        ? signals[0]
        : AbortSignal.any(signals);
  if (!signal && timeoutMs === undefined) return undefined;
  return {
    ...(signal ? { signal } : {}),
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
  };
}

class OpenAILLM extends BaseLLM<OpenAILLMConfig> {
  openAIClient: OpenAI;

  constructor(protected override config: OpenAILLMConfig) {
    super(config);

    this.openAIClient = new OpenAI({
      apiKey: this.config.apiKey,
      baseURL: this.config.baseURL || 'https://api.openai.com/v1',
      timeout: this.config.timeoutMs ?? 60_000,
      maxRetries: this.config.maxRetries ?? 1,
      ...(this.config.fetchImpl && { fetch: this.config.fetchImpl }),
      ...(this.config.defaultHeaders && {
        defaultHeaders: this.config.defaultHeaders,
      }),
    });
  }

  convertToOpenAIMessages(messages: Message[]): ChatCompletionMessageParam[] {
    return messages.map((msg) => {
      if (msg.role === 'tool') {
        return {
          role: 'tool',
          tool_call_id: msg.id,
          content: msg.content,
        } as ChatCompletionToolMessageParam;
      } else if (msg.role === 'assistant') {
        return {
          role: 'assistant',
          content: msg.content,
          ...(msg.tool_calls &&
            msg.tool_calls.length > 0 && {
              tool_calls: msg.tool_calls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments),
                },
              })),
            }),
        } as ChatCompletionAssistantMessageParam;
      }

      return msg;
    });
  }

  async generateText(input: GenerateTextInput): Promise<GenerateTextOutput> {
    const openaiTools: ChatCompletionTool[] = [];

    input.tools?.forEach((tool) => {
      openaiTools.push({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters:
            tool.schema instanceof z.ZodType ||
            typeof (tool.schema as { safeParse?: unknown })?.safeParse ===
              'function'
              ? z.toJSONSchema(tool.schema as z.ZodTypeAny)
              : (tool.schema as Record<string, unknown>),
        },
      });
    });

    const toolChoice =
      input.options?.toolChoice ?? this.config.options?.toolChoice;
    const responseFormat =
      input.options?.responseFormat ?? this.config.options?.responseFormat;
    const basePayload: Record<string, any> = {
      model: input.options?.model ?? this.config.model,
      tools: openaiTools.length > 0 ? openaiTools : undefined,
      ...(toolChoice !== undefined
        ? { tool_choice: toOpenAIToolChoice(toolChoice) }
        : {}),
      ...(responseFormat !== undefined
        ? { response_format: toOpenAIResponseFormat(responseFormat) }
        : {}),
      messages: this.convertToOpenAIMessages(input.messages),
      temperature:
        input.options?.temperature ?? this.config.options?.temperature ?? 1.0,
      top_p: input.options?.topP ?? this.config.options?.topP,
      max_completion_tokens:
        input.options?.maxTokens ?? this.config.options?.maxTokens,
      stop: input.options?.stopSequences ?? this.config.options?.stopSequences,
      frequency_penalty:
        input.options?.frequencyPenalty ??
        this.config.options?.frequencyPenalty,
      presence_penalty:
        input.options?.presencePenalty ?? this.config.options?.presencePenalty,
    };
    const extraParams = buildReasoningExtraParams('off');
    const requestOptions = resolveOpenAIRequestOptions(
      input,
      this.config.options,
    );
    let response: OpenAI.Chat.Completions.ChatCompletion;
    try {
      response = (await this.openAIClient.chat.completions.create(
        {
          ...basePayload,
          ...extraParams,
        } as any,
        requestOptions,
      )) as OpenAI.Chat.Completions.ChatCompletion;
    } catch (err) {
      if (Object.keys(extraParams).length > 0 && isUnsupportedParamError(err)) {
        response = (await this.openAIClient.chat.completions.create(
          basePayload as any,
          requestOptions,
        )) as OpenAI.Chat.Completions.ChatCompletion;
      } else {
        throw err;
      }
    }

    const firstChoice = response.choices?.[0];
    if (firstChoice) {
      const usage = normalizeUsage(response.usage);
      return {
        content: firstChoice.message.content ?? '',
        toolCalls:
          firstChoice.message.tool_calls
            ?.map((tc) => {
              if (tc.type === 'function') {
                return {
                  name: tc.function.name,
                  id: tc.id,
                  arguments: parseToolArguments(
                    tc.function.arguments,
                    tc.function.name,
                  ),
                };
              }
              return undefined;
            })
            .filter((tc): tc is NonNullable<typeof tc> => tc !== undefined) ||
          [],
        additionalInfo: {
          finishReason: firstChoice.finish_reason,
          ...(usage !== undefined ? { usage } : {}),
        },
      };
    }

    throw new Error('No response from OpenAI');
  }

  async *streamText(
    input: GenerateTextInput,
  ): AsyncGenerator<StreamTextOutput> {
    const openaiTools: ChatCompletionTool[] = [];

    input.tools?.forEach((tool) => {
      openaiTools.push({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters:
            tool.schema instanceof z.ZodType ||
            typeof (tool.schema as { safeParse?: unknown })?.safeParse ===
              'function'
              ? z.toJSONSchema(tool.schema as z.ZodTypeAny)
              : (tool.schema as Record<string, unknown>),
        },
      });
    });

    const requestedThinking =
      this.config.thinkingLevel ?? this.config.getThinkingLevel?.();
    // Disable thinking during tool-calling loops; reserve thinking budget for synthesis.
    const effectiveThinking: ThinkingLevel | undefined =
      openaiTools.length > 0 ? 'off' : requestedThinking;
    const toolChoice =
      input.options?.toolChoice ?? this.config.options?.toolChoice;
    const responseFormat =
      input.options?.responseFormat ?? this.config.options?.responseFormat;
    const basePayload: Record<string, any> = {
      model: input.options?.model ?? this.config.model,
      messages: this.convertToOpenAIMessages(input.messages),
      tools: openaiTools.length > 0 ? openaiTools : undefined,
      ...(toolChoice !== undefined
        ? { tool_choice: toOpenAIToolChoice(toolChoice) }
        : {}),
      ...(responseFormat !== undefined
        ? { response_format: toOpenAIResponseFormat(responseFormat) }
        : {}),
      temperature:
        input.options?.temperature ?? this.config.options?.temperature ?? 1.0,
      top_p: input.options?.topP ?? this.config.options?.topP,
      max_completion_tokens:
        input.options?.maxTokens ?? this.config.options?.maxTokens,
      stop: input.options?.stopSequences ?? this.config.options?.stopSequences,
      frequency_penalty:
        input.options?.frequencyPenalty ??
        this.config.options?.frequencyPenalty,
      presence_penalty:
        input.options?.presencePenalty ?? this.config.options?.presencePenalty,
      stream: true,
      stream_options: { include_usage: true },
    };

    const extraParams = buildReasoningExtraParams(effectiveThinking);
    const requestOptions = resolveOpenAIRequestOptions(
      input,
      this.config.options,
    );
    const stop = new AbortController();
    const baseSignal = requestOptions?.signal;
    const callOptions = {
      ...requestOptions,
      signal: baseSignal
        ? AbortSignal.any([baseSignal, stop.signal])
        : stop.signal,
    };
    let rawResponse: Response;
    try {
      rawResponse = await this.openAIClient.chat.completions
        .create(
          {
            ...basePayload,
            ...extraParams,
          } as any,
          callOptions,
        )
        .asResponse();
    } catch (err) {
      if (Object.keys(extraParams).length > 0 && isUnsupportedParamError(err)) {
        rawResponse = await this.openAIClient.chat.completions
          .create(basePayload as any, callOptions)
          .asResponse();
      } else {
        throw err;
      }
    }
    let complete = false;
    const response = watchForDone(rawResponse, () => {
      complete = true;
    });
    const stream = Stream.fromSSEResponse<OpenAI.ChatCompletionChunk>(
      response,
      stop,
      this.openAIClient,
    );

    const recievedToolCalls: Record<
      number,
      { name: string; id: string; arguments: string }
    > = {};
    const emitThinkingTags = openaiTools.length === 0;
    let inThinking = false;
    let validatedToolCalls = false;

    const validateAccumulatedToolCalls = () => {
      if (validatedToolCalls) return;
      for (const call of Object.values(recievedToolCalls)) {
        parseToolArguments(call.arguments, call.name || undefined);
      }
      validatedToolCalls = true;
    };

    for await (const chunk of stream) {
      const choice = chunk.choices?.[0];
      const chunkUsage = normalizeUsage(chunk.usage);
      if (choice) {
        if (choice.finish_reason) {
          complete = true;
        }
        const delta = choice.delta as any;
        const toolCalls = delta.tool_calls;
        const reasoningDelta: string =
          delta.reasoning_content || delta.reasoning || '';
        const textDelta: string = delta.content || '';

        let contentChunk = '';
        if (emitThinkingTags && reasoningDelta) {
          if (!inThinking) {
            contentChunk += '<think>';
            inThinking = true;
          }
          contentChunk += reasoningDelta;
        }
        if (textDelta) {
          if (inThinking) {
            contentChunk += '</think>';
            inThinking = false;
          }
          contentChunk += textDelta;
        }

        const isDone = Boolean(choice.finish_reason);

        const mappedToolCalls =
          toolCalls?.map((tc: any) => {
            const existingCall = recievedToolCalls[tc.index];
            const argumentsDelta =
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : undefined;
            if (!existingCall) {
              const call = {
                name: tc.function?.name || '',
                id: tc.id || '',
                arguments: tc.function?.arguments || '',
              };
              recievedToolCalls[tc.index] = call;
              return {
                ...call,
                index: tc.index,
                ...(argumentsDelta !== undefined ? { argumentsDelta } : {}),
                arguments: isDone
                  ? parseToolArguments(call.arguments, call.name || undefined)
                  : parsePartialToolArgs(call.arguments),
              };
            } else {
              if (tc.function?.name) existingCall.name ||= tc.function.name;
              if (tc.id) existingCall.id ||= tc.id;
              existingCall.arguments += tc.function?.arguments || '';
              return {
                ...existingCall,
                index: tc.index,
                ...(argumentsDelta !== undefined ? { argumentsDelta } : {}),
                arguments: isDone
                  ? parseToolArguments(
                      existingCall.arguments,
                      existingCall.name || undefined,
                    )
                  : parsePartialToolArgs(existingCall.arguments),
              };
            }
          }) || [];

        if (isDone) {
          validateAccumulatedToolCalls();
          if (inThinking) {
            contentChunk += '</think>';
            inThinking = false;
          }
        }

        if (
          contentChunk ||
          mappedToolCalls.length > 0 ||
          isDone ||
          chunkUsage !== undefined
        ) {
          yield {
            contentChunk,
            toolCallChunk: mappedToolCalls,
            done: isDone,
            additionalInfo: {
              finishReason: choice.finish_reason,
              ...(chunkUsage !== undefined ? { usage: chunkUsage } : {}),
            },
          };
        }
      } else if (chunkUsage !== undefined) {
        validateAccumulatedToolCalls();
        yield {
          contentChunk: '',
          toolCallChunk: [],
          done: true,
          additionalInfo: {
            usage: chunkUsage,
          },
        };
      }
    }

    baseSignal?.throwIfAborted();
    if (!complete) {
      throw new StreamIncompleteError();
    }

    validateAccumulatedToolCalls();

    if (inThinking) {
      yield {
        contentChunk: '</think>',
        toolCallChunk: [],
        done: true,
      };
    }
  }

  async generateObject<T>(input: GenerateObjectInput): Promise<T> {
    const basePayload: Record<string, any> = {
      messages: this.convertToOpenAIMessages(input.messages),
      model: this.config.model,
      temperature:
        input.options?.temperature ?? this.config.options?.temperature ?? 1.0,
      top_p: input.options?.topP ?? this.config.options?.topP,
      max_completion_tokens:
        input.options?.maxTokens ?? this.config.options?.maxTokens,
      stop: input.options?.stopSequences ?? this.config.options?.stopSequences,
      frequency_penalty:
        input.options?.frequencyPenalty ??
        this.config.options?.frequencyPenalty,
      presence_penalty:
        input.options?.presencePenalty ?? this.config.options?.presencePenalty,
      response_format: zodResponseFormat(input.schema, 'object'),
    };
    const extraParams = buildReasoningExtraParams('off');
    const signal =
      input.signal ?? input.options?.signal ?? this.config.options?.signal;
    const requestOptions = signal ? { signal } : undefined;
    let response: any;
    try {
      response = await this.openAIClient.chat.completions.parse(
        {
          ...basePayload,
          ...extraParams,
        } as any,
        requestOptions,
      );
    } catch (err) {
      if (Object.keys(extraParams).length > 0 && isUnsupportedParamError(err)) {
        response = await this.openAIClient.chat.completions.parse(
          basePayload as any,
          requestOptions,
        );
      } else {
        throw err;
      }
    }

    if (response.choices && response.choices.length > 0) {
      try {
        return input.schema.parse(
          JSON.parse(
            repairJson(response.choices[0].message.content!, {
              extractJson: true,
            }) as string,
          ),
        ) as T;
      } catch (err) {
        throw new Error(`Error parsing response from OpenAI: ${err}`);
      }
    }

    throw new Error('No response from OpenAI');
  }

  async *streamObject<T>(input: GenerateObjectInput): AsyncGenerator<T> {
    let recievedObj = '';

    const signal =
      input.signal ?? input.options?.signal ?? this.config.options?.signal;
    const requestOptions = signal ? { signal } : undefined;
    const stream = this.openAIClient.responses.stream(
      {
        model: this.config.model,
        input: input.messages as any,
        temperature:
          input.options?.temperature ?? this.config.options?.temperature ?? 1.0,
        top_p: input.options?.topP ?? this.config.options?.topP,
        max_output_tokens:
          input.options?.maxTokens ?? this.config.options?.maxTokens,
        text: {
          format: zodTextFormat(input.schema, 'object'),
        },
      } as any,
      requestOptions,
    );

    for await (const chunk of stream) {
      if (chunk.type === 'response.output_text.delta' && chunk.delta) {
        recievedObj += chunk.delta;

        try {
          yield parse(recievedObj) as T;
        } catch (err) {
          console.log('Error parsing partial object from OpenAI:', err);
          yield {} as T;
        }
      } else if (chunk.type === 'response.output_text.done' && chunk.text) {
        try {
          yield parse(chunk.text) as T;
        } catch (err) {
          throw new Error(`Error parsing response from OpenAI: ${err}`);
        }
      }
    }
  }
}

export default OpenAILLM;
