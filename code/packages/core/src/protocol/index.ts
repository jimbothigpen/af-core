/**
 * Web Standard handlers for the protocol addresses core owns:
 * `/api/v1/chat/completions`, `/api/v1/models`, `/api/ag-ui` and `/api/ag-ui/{mode}`.
 */
export { createAgUiHandler } from './agui.js';
export type { AgUiDiscoveryContext, AgUiEvent, AgUiHandlerOptions, AgUiRunContext } from './agui.js';
export { createChatCompletionsHandler } from './chat.js';
export type {
  ChatCompletionInput,
  ChatCompletionResult,
  ChatCompletionsHandlerOptions,
  ChatDelta,
  ChatSource,
  ChatTurn,
} from './chat.js';
export { createModelsHandler } from './models.js';
export type { ModelsHandlerOptions, ProtocolModel } from './models.js';
export type {
  ProtocolActor,
  ProtocolAction,
  ProtocolAuditEvent,
  ProtocolContext,
  ProtocolHandler,
  ProtocolHandlerOptions,
  ProtocolRateLimit,
} from './shared.js';
