import type { ToolAnnotations } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import { getEnvBool } from '../config/env.js';
import { toOpenApiSchema } from './openapi.js';
import { jsonResponse } from './response.js';
import { isUiEnabled } from './uiGate.js';

/**
 * Self-describing `/api/capabilities` payload and handler helpers for
 * `@agent-fabric/core/ops`.
 */

export type ConfigUiWidget = 'text' | 'password' | 'secret' | 'number' | 'boolean' | 'select' | 'textarea' | 'json';

export interface ConfigUiHint {
  label?: string;
  description?: string;
  section?: string;
  widgetHint?: ConfigUiWidget | (string & {});
  secret?: boolean;
  sensitive?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  order?: number;
  envVar?: string;
  restartRequired?: boolean;
  options?: readonly (string | { label: string; value: string | number | boolean })[];
  advanced?: boolean;
}

export interface CapabilityScopeDefinition {
  name: string;
  description?: string;
}

export type CapabilitiesScope = string | CapabilityScopeDefinition;

export interface CapabilityMcpTool {
  name: string;
  description?: string;
  scopes?: string[];
  annotations?: ToolAnnotations;
  inputSchema?: Record<string, unknown>;
}

export interface CapabilityMcpToolInput {
  name: string;
  description?: string;
  scopes?: readonly string[];
  annotations?: ToolAnnotations;
  inputSchema?: z.ZodTypeAny | Record<string, unknown>;
}

export interface CapabilityEvent {
  name: string;
  description?: string;
  scopes?: string[];
}

export interface CapabilityEventInput {
  name: string;
  description?: string;
  scopes?: readonly string[];
}

export interface RuntimeFlags {
  uiEnabled: boolean;
  oidcEnabled: boolean;
  mcpEnabled: boolean;
  [flag: string]: boolean | string | number | undefined;
}

export interface CapabilitiesConfigInput {
  schema?: z.ZodTypeAny | Record<string, unknown>;
  uiHints?: Record<string, ConfigUiHint>;
}

export interface CapabilitiesConfigSection {
  schema: Record<string, unknown>;
  uiHints: Record<string, ConfigUiHint>;
}

export interface CapabilitiesHandlerOptions {
  service: string;
  version: string;
  /** Environment map used when deriving runtime flags such as `uiEnabled`. */
  env?: NodeJS.ProcessEnv;
  runtimeFlags?: Partial<RuntimeFlags> & Record<string, boolean | string | number | undefined>;
  scopes?: readonly CapabilitiesScope[];
  mcpTools?: readonly CapabilityMcpToolInput[];
  events?: readonly CapabilityEventInput[];
  mcpProtocolVersions?: readonly string[];
  config?: CapabilitiesConfigInput;
}

export interface CapabilitiesPayload {
  service: string;
  version: string;
  runtimeFlags: RuntimeFlags;
  scopes: CapabilitiesScope[];
  mcpTools: CapabilityMcpTool[];
  events?: CapabilityEvent[];
  mcpProtocolVersions?: string[];
  config: CapabilitiesConfigSection;
}

const DEFAULT_CONFIG_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {},
};

function normalizeMcpTools(tools: readonly CapabilityMcpToolInput[] | undefined): CapabilityMcpTool[] {
  if (!tools) return [];
  return tools.map((tool) => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(tool.scopes !== undefined ? { scopes: [...tool.scopes] } : {}),
    ...(tool.annotations !== undefined ? { annotations: { ...tool.annotations } } : {}),
    ...(tool.inputSchema !== undefined ? { inputSchema: toOpenApiSchema(tool.inputSchema) } : {}),
  }));
}

function normalizeEvents(events: readonly CapabilityEventInput[] | undefined): CapabilityEvent[] | undefined {
  if (events === undefined) return undefined;
  return events.map((event) => ({
    name: event.name,
    ...(event.description !== undefined ? { description: event.description } : {}),
    ...(event.scopes !== undefined ? { scopes: [...event.scopes] } : {}),
  }));
}

function normalizeConfigSection(config: CapabilitiesConfigInput | undefined): CapabilitiesConfigSection {
  return {
    schema: config?.schema ? toOpenApiSchema(config.schema) : { ...DEFAULT_CONFIG_SCHEMA, properties: {} },
    uiHints: { ...(config?.uiHints ?? {}) },
  };
}

function buildRuntimeFlags(options: CapabilitiesHandlerOptions): RuntimeFlags {
  return {
    ...options.runtimeFlags,
    uiEnabled: options.runtimeFlags?.uiEnabled ?? isUiEnabled(options.env),
    oidcEnabled: options.runtimeFlags?.oidcEnabled ?? getEnvBool('OIDC_ENABLED', false, options.env),
    mcpEnabled: options.runtimeFlags?.mcpEnabled ?? getEnvBool('MCP_ENABLED', true, options.env),
  };
}

/**
 * Builds the `GET /api/capabilities` payload.
 *
 * Derives `runtimeFlags.uiEnabled` via {@link isUiEnabled} when omitted, and
 * converts Zod `config.schema` / `mcpTools[].inputSchema` definitions to JSON
 * Schema automatically.
 */
export function buildCapabilitiesPayload(options: CapabilitiesHandlerOptions): CapabilitiesPayload {
  const events = normalizeEvents(options.events);
  const mcpProtocolVersions = options.mcpProtocolVersions !== undefined
    ? [...options.mcpProtocolVersions]
    : undefined;

  return {
    service: options.service,
    version: options.version,
    runtimeFlags: buildRuntimeFlags(options),
    scopes: [...(options.scopes ?? [])],
    mcpTools: normalizeMcpTools(options.mcpTools),
    ...(events !== undefined ? { events } : {}),
    ...(mcpProtocolVersions !== undefined ? { mcpProtocolVersions } : {}),
    config: normalizeConfigSection(options.config),
  };
}

/**
 * Creates a `GET`-compatible `/api/capabilities` handler returning `200` JSON
 * with `cache-control: no-store`.
 */
export function createCapabilitiesHandler(options: CapabilitiesHandlerOptions): () => Response {
  const scopes = [...(options.scopes ?? [])];
  const mcpTools = normalizeMcpTools(options.mcpTools);
  const events = normalizeEvents(options.events);
  const mcpProtocolVersions = options.mcpProtocolVersions !== undefined
    ? [...options.mcpProtocolVersions]
    : undefined;
  const config = normalizeConfigSection(options.config);

  return function capabilitiesHandler(): Response {
    const payload: CapabilitiesPayload = {
      service: options.service,
      version: options.version,
      runtimeFlags: buildRuntimeFlags(options),
      scopes,
      mcpTools,
      ...(events !== undefined ? { events } : {}),
      ...(mcpProtocolVersions !== undefined ? { mcpProtocolVersions } : {}),
      config,
    };
    return jsonResponse(payload, 200);
  };
}
