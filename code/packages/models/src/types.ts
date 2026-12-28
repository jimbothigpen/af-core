import type z from 'zod';

/** HTTP fetch-compatible function signature (compatible with `globalThis.fetch` and `@agent-fabric/core/net` `safeFetch`). */
export type FetchLike = typeof fetch;

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

export type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, any>;
  index?: number;
  argumentsDelta?: string;
};

export type SystemMessage = {
  role: 'system';
  content: string;
};

export type AssistantMessage = {
  role: 'assistant';
  content: string;
  tool_calls?: ToolCall[];
};

export type UserMessage = {
  role: 'user';
  content: string;
};

export type ToolMessage = {
  role: 'tool';
  id: string;
  name: string;
  content: string;
};

export type ChatTurnMessage = UserMessage | AssistantMessage;

export type Message =
  | UserMessage
  | AssistantMessage
  | SystemMessage
  | ToolMessage;

export type ChatMessage = Message;

export type DocumentChunk = {
  content: string;
  metadata: Record<string, any>;
};

export type Chunk = DocumentChunk;

export type BaseUIConfigField = {
  name: string;
  key: string;
  required: boolean;
  description: string;
  scope: 'client' | 'server';
  env?: string;
};

export type StringUIConfigField = BaseUIConfigField & {
  type: 'string';
  placeholder?: string;
  default?: string;
};

export type SelectUIConfigFieldOptions = {
  name: string;
  value: string;
};

export type SelectUIConfigField = BaseUIConfigField & {
  type: 'select';
  default?: string;
  options: SelectUIConfigFieldOptions[];
};

export type PasswordUIConfigField = BaseUIConfigField & {
  type: 'password';
  placeholder?: string;
  default?: string;
};

export type TextareaUIConfigField = BaseUIConfigField & {
  type: 'textarea';
  placeholder?: string;
  default?: string;
};

export type SwitchUIConfigField = BaseUIConfigField & {
  type: 'switch';
  default?: boolean;
};

export type UIConfigField =
  | StringUIConfigField
  | SelectUIConfigField
  | PasswordUIConfigField
  | TextareaUIConfigField
  | SwitchUIConfigField;

export const MODEL_KINDS = [
  'chat',
  'embedding',
  'reranker',
  'decision',
  'stt',
  'tts',
  'ocr',
] as const;

export type ModelKind = (typeof MODEL_KINDS)[number];

export type Model = {
  name: string;
  key: string;
};

export type ModelList = {
  embedding: Model[];
  chat: Model[];
};

export type DiscoverOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type ProviderStatus = 'ok' | 'error';

export type ProviderMetadata = {
  name: string;
  key: string;
};

export type MinimalProvider = {
  id: string;
  name: string;
  chatModels: Model[];
  embeddingModels: Model[];
  models?: Partial<Record<ModelKind, Model[]>>;
  status?: ProviderStatus;
  error?: string;
};

export type ModelWithProvider = {
  key: string;
  providerId: string;
};

export type ModelProviderUISection = {
  name: string;
  key: string;
  fields: UIConfigField[];
};

export type ConfigModelProvider = {
  id: string;
  name: string;
  type: string;
  chatModels: Model[];
  embeddingModels: Model[];
  models?: Partial<Record<ModelKind, Model[]>>;
  config: Record<string, any>;
  hash?: string;
  status?: ProviderStatus;
  error?: string;
};

export type ChatToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { name: string }
  | { type: 'function'; function: { name: string } };

export type ChatResponseFormat =
  | { type: 'text' | 'json_object' }
  | {
      type: 'json_schema';
      name: string;
      schema: Record<string, unknown>;
      strict?: boolean;
    };

export type GenerateOptions = {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  stopSequences?: string[];
  frequencyPenalty?: number;
  presencePenalty?: number;
  toolChoice?: ChatToolChoice;
  responseFormat?: ChatResponseFormat;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type JsonSchema = Record<string, unknown>;

export type Tool = {
  name: string;
  description: string;
  schema: z.ZodTypeAny | JsonSchema;
};

export type GenerateTextInput = {
  messages: Message[];
  tools?: Tool[];
  options?: GenerateOptions;
  signal?: AbortSignal;
};

export type GenerateTextOutput = {
  content: string;
  toolCalls: ToolCall[];
  additionalInfo?: Record<string, any>;
};

export type StreamTextOutput = {
  contentChunk: string;
  toolCallChunk: ToolCall[];
  additionalInfo?: Record<string, any>;
  done?: boolean;
};

export type GenerateObjectInput = {
  schema: z.ZodTypeAny;
  messages: Message[];
  options?: GenerateOptions;
  signal?: AbortSignal;
};

export type GenerateObjectOutput<T> = {
  object: T;
  additionalInfo?: Record<string, any>;
};

export type StreamObjectOutput<T> = {
  objectChunk: Partial<T>;
  additionalInfo?: Record<string, any>;
  done?: boolean;
};

export interface ProviderRuntimeContext {
  /** Resolves custom/configured chat & embedding models for a given provider ID. */
  getConfiguredModels?: (providerId: string) =>
    | {
        chatModels?: Model[];
        embeddingModels?: Model[];
      }
    | undefined;
  /** Optional HTTP fetch implementation (e.g. `@agent-fabric/core/net` `safeFetch`). */
  fetchImpl?: FetchLike;
  /** Optional per-request thinking level resolver (replaces global trace singletons). */
  getThinkingLevel?: () => ThinkingLevel | undefined;
}
