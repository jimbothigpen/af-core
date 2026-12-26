import OpenAI from 'openai';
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

const safeParseToolArgs = (raw: string | undefined): Record<string, any> => {
  if (!raw || raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    try {
      const repaired = repairJson(raw);
      if (typeof repaired === 'string') {
        return JSON.parse(repaired);
      }
      if (repaired && typeof repaired === 'object') {
        return repaired as Record<string, any>;
      }
      return {};
    } catch {
      try {
        return parse(raw) ?? {};
      } catch {
        return {};
      }
    }
  }
};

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

    const basePayload: Record<string, any> = {
      model: this.config.model,
      tools: openaiTools.length > 0 ? openaiTools : undefined,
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
    let response: OpenAI.Chat.Completions.ChatCompletion;
    try {
      response = (await this.openAIClient.chat.completions.create({
        ...basePayload,
        ...extraParams,
      } as any)) as OpenAI.Chat.Completions.ChatCompletion;
    } catch (err) {
      if (Object.keys(extraParams).length > 0 && isUnsupportedParamError(err)) {
        response = (await this.openAIClient.chat.completions.create(
          basePayload as any,
        )) as OpenAI.Chat.Completions.ChatCompletion;
      } else {
        throw err;
      }
    }

    const firstChoice = response.choices?.[0];
    if (firstChoice) {
      return {
        content: firstChoice.message.content ?? '',
        toolCalls:
          firstChoice.message.tool_calls
            ?.map((tc) => {
              if (tc.type === 'function') {
                return {
                  name: tc.function.name,
                  id: tc.id,
                  arguments: safeParseToolArgs(tc.function.arguments),
                };
              }
              return undefined;
            })
            .filter((tc): tc is NonNullable<typeof tc> => tc !== undefined) ||
          [],
        additionalInfo: {
          finishReason: firstChoice.finish_reason,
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
    const basePayload: Record<string, any> = {
      model: this.config.model,
      messages: this.convertToOpenAIMessages(input.messages),
      tools: openaiTools.length > 0 ? openaiTools : undefined,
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
    };

    const extraParams = buildReasoningExtraParams(effectiveThinking);
    let stream: any;
    try {
      stream = await this.openAIClient.chat.completions.create({
        ...basePayload,
        ...extraParams,
      } as any);
    } catch (err) {
      if (Object.keys(extraParams).length > 0 && isUnsupportedParamError(err)) {
        stream = await this.openAIClient.chat.completions.create(
          basePayload as any,
        );
      } else {
        throw err;
      }
    }

    const recievedToolCalls: Record<
      number,
      { name: string; id: string; arguments: string }
    > = {};
    const emitThinkingTags = openaiTools.length === 0;
    let inThinking = false;

    for await (const chunk of stream) {
      const choice = chunk.choices?.[0];
      if (choice) {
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

        const mappedToolCalls =
          toolCalls?.map((tc: any) => {
            const existingCall = recievedToolCalls[tc.index];
            if (!existingCall) {
              const call = {
                name: tc.function?.name || '',
                id: tc.id || '',
                arguments: tc.function?.arguments || '',
              };
              recievedToolCalls[tc.index] = call;
              return {
                ...call,
                arguments: safeParseToolArgs(call.arguments),
              };
            } else {
              if (tc.function?.name) existingCall.name ||= tc.function.name;
              if (tc.id) existingCall.id ||= tc.id;
              existingCall.arguments += tc.function?.arguments || '';
              return {
                ...existingCall,
                arguments: safeParseToolArgs(existingCall.arguments),
              };
            }
          }) || [];

        const isDone = Boolean(choice.finish_reason);
        if (isDone && inThinking) {
          contentChunk += '</think>';
          inThinking = false;
        }

        if (contentChunk || mappedToolCalls.length > 0 || isDone) {
          yield {
            contentChunk,
            toolCallChunk: mappedToolCalls,
            done: isDone,
            additionalInfo: {
              finishReason: choice.finish_reason,
            },
          };
        }
      }
    }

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
    let response: any;
    try {
      response = await this.openAIClient.chat.completions.parse({
        ...basePayload,
        ...extraParams,
      } as any);
    } catch (err) {
      if (Object.keys(extraParams).length > 0 && isUnsupportedParamError(err)) {
        response = await this.openAIClient.chat.completions.parse(
          basePayload as any,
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

    const stream = this.openAIClient.responses.stream({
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
    } as any);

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
