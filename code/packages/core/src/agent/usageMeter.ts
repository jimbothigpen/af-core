/** Counts the tokens of the model calls of one turn. */

import type { ChatModel, ChatRequest, ChatCompletionResult as ModelResult } from '../ai/client.js';
import type { ChatCompletionResult } from '../protocol/chat.js';
import type { AssistantRoutesOptions } from './assistantRoutes.js';

type Usage = NonNullable<ChatCompletionResult['usage']>;
type ModelRoles = AssistantRoutesOptions['modelRoles'];

const callLength = (calls: ModelResult['toolCalls']): number =>
  calls.reduce((sum, call) => sum + call.name.length + call.arguments.length, 0);

/** About four characters a token, over the messages and tool definitions. */
function sentTokens({ messages, tools }: ChatRequest): number {
  let length = tools ? JSON.stringify(tools).length : 0;
  for (const message of messages) {
    length += message.content?.length ?? 0;
    if (message.role === 'assistant') length += callLength(message.toolCalls ?? []);
  }
  return Math.ceil(length / 4);
}

/**
 * `wrap` counts every call of the models it resolves: the provider's own numbers,
 * and an estimate for what a provider leaves out. A call that failed counts nothing.
 */
export function createUsageMeter(): { wrap: (roles: ModelRoles) => ModelRoles; total: () => Usage | undefined } {
  let total: Usage | undefined;
  const add = (request: ChatRequest, { content, toolCalls, usage }: ModelResult): void => {
    const promptTokens = usage?.promptTokens ?? sentTokens(request);
    const completionTokens =
      usage?.completionTokens ?? Math.ceil(((content?.length ?? 0) + callLength(toolCalls)) / 4);
    total = {
      promptTokens: (total?.promptTokens ?? 0) + promptTokens,
      completionTokens: (total?.completionTokens ?? 0) + completionTokens,
      totalTokens: (total?.totalTokens ?? 0) + (usage?.totalTokens ?? promptTokens + completionTokens),
    };
  };
  return {
    wrap: (roles) => ({
      ...(roles.getSlot ? { getSlot: (role: string) => roles.getSlot!(role) } : {}),
      ...(roles.resolveReranker ? { resolveReranker: () => roles.resolveReranker!() } : {}),
      resolveRole: (role) => {
        const model = roles.resolveRole(role);
        // The guard's tokens are not those of the answering model; rerankers are never chat models.
        if (!model || role === 'pii_guard' || role === 'reranker') return model;
        const metered: ChatModel = {
          model: model.model,
          complete: async (request) => {
            const result = await model.complete(request);
            add(request, result);
            return result;
          },
        };
        return metered;
      },
    }),
    total: () => total,
  };
}
