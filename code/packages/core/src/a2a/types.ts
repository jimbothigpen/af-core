import type { ErrorLogger } from '../ops/errors.js';

/** Current A2A specification version implemented by `@agent-fabric/core/a2a`. */
export const A2A_PROTOCOL_VERSION = '1.0.0' as const;

/** Protocol interface version advertised in `AgentInterface.protocolVersion`. */
export const A2A_INTERFACE_VERSION = '1.0' as const;

/** Standard JSON-RPC 2.0 and A2A v1.0.0 application error codes. */
export const A2A_JSONRPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
} as const);

export type A2aJsonRpcErrorCode =
  (typeof A2A_JSONRPC_ERROR_CODES)[keyof typeof A2A_JSONRPC_ERROR_CODES];

/** Marks an `A2aError` across core's entry points, which each bundle their own class. */
const A2A_ERROR_SYMBOL = Symbol.for('@agent-fabric/core/a2a-error');

/** Error thrown by A2A handlers or skills to emit a specific JSON-RPC error code. */
export class A2aError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'A2aError';
    this.code = code;
    this.data = data;
    Object.defineProperty(this, A2A_ERROR_SYMBOL, { value: true });
  }
}

/** Whether a value is an `A2aError` of any of core's entry points. */
export function isA2aError(value: unknown): value is A2aError {
  return value instanceof Error && (value as unknown as Record<symbol, unknown>)[A2A_ERROR_SYMBOL] === true;
}

export type A2aRole = 'ROLE_USER' | 'ROLE_AGENT';

export type A2aTaskState =
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_REJECTED'
  | 'TASK_STATE_AUTH_REQUIRED';

export interface A2aPart {
  text?: string;
  data?: unknown;
  url?: string;
  raw?: string;
  mediaType?: string;
  filename?: string;
  metadata?: Record<string, unknown>;
}

export interface A2aMessage {
  messageId: string;
  role: A2aRole;
  parts: A2aPart[];
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}

export interface A2aArtifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: A2aPart[];
  metadata?: Record<string, unknown>;
}

export interface A2aTaskStatus {
  state: A2aTaskState;
  message?: A2aMessage;
  timestamp?: string;
}

export interface A2aTask {
  id: string;
  contextId?: string;
  status: A2aTaskStatus;
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
  metadata?: Record<string, unknown>;
}

export interface A2aTaskStatusUpdateEvent {
  taskId: string;
  contextId?: string;
  status: A2aTaskStatus;
  final?: boolean;
  metadata?: Record<string, unknown>;
}

export interface A2aTaskArtifactUpdateEvent {
  taskId: string;
  contextId?: string;
  artifact: A2aArtifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: Record<string, unknown>;
}

export type A2aStreamResponse =
  | { task: A2aTask }
  | { message: A2aMessage }
  | { statusUpdate: A2aTaskStatusUpdateEvent }
  | { artifactUpdate: A2aTaskArtifactUpdateEvent };

export interface A2aSendMessageConfiguration {
  acceptedOutputModes?: string[];
  blocking?: boolean;
  historyLength?: number;
}

export interface A2aSendMessageRequest {
  tenant?: string;
  message: A2aMessage;
  configuration?: A2aSendMessageConfiguration;
  metadata?: Record<string, unknown>;
}

export type A2aSendMessageResponse = { task: A2aTask } | { message: A2aMessage };

export interface A2aAgentInterface {
  url: string;
  protocolBinding: 'JSONRPC' | 'GRPC' | 'HTTP+JSON' | (string & {});
  protocolVersion: string;
  tenant?: string;
}

export interface A2aAgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  extendedAgentCard?: boolean;
}

export interface A2aAgentSkill {
  id: string;
  name: string;
  description: string;
  tags: readonly string[];
  examples?: readonly string[];
  inputModes?: readonly string[];
  outputModes?: readonly string[];
}

export interface A2aAgentCard {
  name: string;
  description: string;
  version: string;
  supportedInterfaces: A2aAgentInterface[];
  capabilities: A2aAgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2aAgentSkill[];
  provider?: { organization: string; url: string };
  documentationUrl?: string;
  iconUrl?: string;
  securitySchemes?: Record<string, unknown>;
  securityRequirements?: Array<Record<string, string[]>>;
}

export interface A2aSkillInput {
  /** Concatenated text from all text parts in the incoming message. */
  text: string;
  /** First structured `data` part payload, if any. */
  data?: unknown;
  /** Full incoming A2A `Message`. */
  message: A2aMessage;
  /** Optional `configuration` from `SendMessageRequest`. */
  configuration?: A2aSendMessageConfiguration;
  /** Optional `metadata` from `SendMessageRequest`. */
  metadata?: Record<string, unknown>;
}

export type A2aSkillOutput =
  | string
  | {
      text?: string;
      data?: unknown;
      parts?: A2aPart[];
      message?: A2aMessage;
      task?: A2aTask;
      metadata?: Record<string, unknown>;
    };

export type A2aStreamChunk =
  | string
  | {
      kind: 'status';
      state: A2aTaskState;
      message?: string | A2aMessage;
      final?: boolean;
      metadata?: Record<string, unknown>;
    }
  | {
      kind: 'artifact';
      parts: A2aPart[];
      artifactId?: string;
      name?: string;
      description?: string;
      append?: boolean;
      lastChunk?: boolean;
      metadata?: Record<string, unknown>;
    }
  | { kind: 'message'; message: A2aMessage }
  | { kind: 'task'; task: A2aTask };

export interface A2aAuthContext {
  subject?: string;
  tenantId?: string;
  scopes?: readonly string[];
  authMethod?: string;
  keyId?: string;
  metadata?: Record<string, unknown>;
}

export type A2aAuthorizeResult =
  | A2aAuthContext
  | { allow: true; context?: A2aAuthContext }
  | { allow: false; status?: 401 | 403; code?: string; message?: string }
  | null;

export type A2aAuthorize = (
  request: Request,
  info: { method: string; skillId?: string; tenantId?: string },
) => A2aAuthorizeResult | Promise<A2aAuthorizeResult>;

export interface A2aSkillContext {
  auth: A2aAuthContext;
  tenantId: string;
  requestId: string | number | null;
  skillId: string;
  signal: AbortSignal;
}

export interface A2aSkillDefinition extends A2aAgentSkill {
  /** Required caller scopes to invoke this skill; empty/omitted means any authorized caller. */
  scopes?: readonly string[];
  /** Handler for `SendMessage` (and fallback for `SendStreamingMessage` when `stream` is omitted). */
  handler: (input: A2aSkillInput, context: A2aSkillContext) => A2aSkillOutput | Promise<A2aSkillOutput>;
  /** Optional streaming handler for `SendStreamingMessage`. */
  stream?: (
    input: A2aSkillInput,
    context: A2aSkillContext,
  ) => AsyncIterable<A2aStreamChunk> | Promise<AsyncIterable<A2aStreamChunk>>;
}

export interface A2aAuditEvent {
  action:
    | 'a2a.message.send'
    | 'a2a.message.stream'
    | 'a2a.task.get'
    | 'a2a.task.list'
    | 'a2a.task.cancel'
    | 'a2a.task.subscribe'
    | 'a2a.call';
  method: string;
  skillId?: string;
  subject?: string;
  authMethod?: string;
  tenantId: string;
  ok: boolean;
  durationMs: number;
  errorCode?: number;
  error?: string;
}

export type A2aAuditHook = (event: A2aAuditEvent) => void | Promise<void>;

export interface A2aTaskOperations {
  getTask?: (params: { id: string; historyLength?: number; tenant?: string }, context: A2aSkillContext) => A2aTask | Promise<A2aTask>;
  listTasks?: (params: Record<string, unknown>, context: A2aSkillContext) => { tasks: A2aTask[]; nextPageToken?: string } | Promise<{ tasks: A2aTask[]; nextPageToken?: string }>;
  cancelTask?: (params: { id: string; tenant?: string }, context: A2aSkillContext) => A2aTask | Promise<A2aTask>;
  subscribeToTask?: (
    params: { id: string; tenant?: string },
    context: A2aSkillContext,
  ) => AsyncIterable<A2aStreamChunk> | Promise<AsyncIterable<A2aStreamChunk>>;
}

/** A JSON-RPC method of a service; what it returns is the `result`. */
export type A2aMethodHandler = (params: Record<string, unknown>, context: A2aSkillContext) => unknown;

export interface A2aHandlerOptions {
  /** Skills exposed by the service. */
  skills: readonly A2aSkillDefinition[];
  /** Authenticates and authorizes inbound A2A requests. */
  authorize: A2aAuthorize;
  /** Optional audit callback invoked per A2A call. */
  audit?: A2aAuditHook;
  /** Optional task lifecycle operations (`GetTask`, `ListTasks`, `CancelTask`). */
  tasks?: A2aTaskOperations;
  /**
   * Further JSON-RPC methods by name, such as older names of the task methods.
   * `SendMessage`, `SendStreamingMessage`, `SubscribeToTask` and a method that
   * `tasks` already answers are refused at once. `authorize` gets the method name.
   */
  methods?: Readonly<Record<string, A2aMethodHandler>>;
  /** Default skill id used when `params.metadata?.skillId` is omitted and multiple skills exist. */
  defaultSkillId?: string;
  /** Enables or disables the endpoint; defaults to `true`. */
  enabled?: boolean | (() => boolean);
  /** Enables streaming (`SendStreamingMessage`); defaults to `true`. */
  streaming?: boolean;
  /** Maximum request body size in bytes (`413` on overflow); defaults to 1 MiB (`DEFAULT_MAX_JSON_BYTES`). */
  maxBodyBytes?: number;
  /** Allow-list of `Origin` header values (`403` when present and unlisted), or `'any'` to disable. */
  allowedOrigins?: readonly string[] | 'any';
  /** Optional logger for error/audit hook diagnostics. */
  logger?: ErrorLogger;
}

export interface A2aHandler {
  (request: Request): Promise<Response>;
}

export interface AgentCardHandlerOptions {
  name: string;
  description: string;
  version: string;
  /** Primary JSON-RPC endpoint URL (used to build `supportedInterfaces` if `supportedInterfaces` is omitted). */
  url?: string;
  /** Explicit A2A v1.0.0 `supportedInterfaces` list. */
  supportedInterfaces?: readonly A2aAgentInterface[];
  skills: readonly A2aAgentSkill[];
  capabilities?: Partial<A2aAgentCapabilities>;
  defaultInputModes?: readonly string[];
  defaultOutputModes?: readonly string[];
  provider?: { organization: string; url: string };
  documentationUrl?: string;
  iconUrl?: string;
  securitySchemes?: Record<string, unknown>;
  securityRequirements?: Array<Record<string, string[]>>;
  enabled?: boolean | (() => boolean);
  cacheControl?: string;
}
