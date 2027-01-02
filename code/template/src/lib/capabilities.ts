/**
 * Shared service capabilities, config schema, `uiHints`, and MCP tool metadata
 * for `/api/capabilities` and `/api/openapi.json`.
 */

import { getEnvBool } from '@agent-fabric/core/config';
import {
  createCapabilitiesHandler,
  isUiEnabled,
  type CapabilityMcpToolInput,
  type CapabilitiesScope,
  type ConfigUiHint,
} from '@agent-fabric/core/ops';
import { isLocalAdminEnabled, isLocalLoginEnabled } from '@agent-fabric/core/auth';
import { z } from 'zod';
import { isTemplateOidcEnabled } from './auth';
import { config } from './server';

export const TEMPLATE_SCOPES: readonly CapabilitiesScope[] = [
  { name: 'template:admin', description: 'Read and change settings, providers, model roles and MCP servers (admin).' },
  { name: 'template:data:read', description: 'Use the Assistant and let it read examples.' },
  { name: 'template:data:write', description: 'Let the Assistant create examples.' },
  { name: 'template:data:delete', description: 'Let the Assistant delete examples, after confirmation.' },
  { name: 'template:capabilities:read', description: 'Read template health, capabilities, and status metadata.' },
  { name: 'template:mcp:run', description: 'Invoke template MCP tools over POST /api/mcp.' },
  { name: 'template:preferences:read', description: 'Read the own preferences of the key owner.' },
  { name: 'template:preferences:write', description: 'Change the own preferences of the key owner.' },
  { name: 'template:users:write', description: 'Create, update, disable, and reset local user accounts (admin).' },
];

/** Every MCP tool name starts with the service's short name (`af-msgs` → `msgs_…`). */
export const MCP_TOOL_PREFIX = config.service.replace(/^af-/, '');
export const ECHO_TOOL_NAME = `${MCP_TOOL_PREFIX}_echo`;
export const EXAMPLE_CREATE_TOOL_NAME = `${MCP_TOOL_PREFIX}_example_create`;
export const EXAMPLE_CREATED_EVENT = 'example.created';

export const echoToolInputSchema = z.object({ message: z.string().min(1).max(500) }).strict();
export const exampleCreateInputSchema = z.object({ title: z.string().min(1).max(200) }).strict();

export const TEMPLATE_MCP_TOOLS: readonly CapabilityMcpToolInput[] = [
  {
    name: ECHO_TOOL_NAME,
    description: 'Returns the supplied message. Read-only; used to verify the MCP contract.',
    scopes: ['template:mcp:run'],
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: echoToolInputSchema,
  },
  {
    name: EXAMPLE_CREATE_TOOL_NAME,
    description: 'Saves an example and reports the event example.created.',
    scopes: ['template:mcp:run'],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: exampleCreateInputSchema,
  },
];

export const TEMPLATE_EVENTS = [
  {
    name: EXAMPLE_CREATED_EVENT,
    description: 'An example was created.',
    scopes: ['template:mcp:run'],
  },
] as const;

export const templateConfigSchema = z
  .object({
    publicUrl: z.string().url().describe('Canonical external base URL used for cookies and OIDC redirects.'),
    uiEnabled: z.boolean().default(true).describe('Serve browser UI pages; false leaves API and MCP active.'),
    localLoginEnabled: z.boolean().default(true).describe('Allow local username/password authentication.'),
    localAdminEnabled: z.boolean().default(true).describe('Allow LOCAL_ADMIN_* env break-glass login.'),
    oidcEnabled: z.boolean().default(false).describe('Enable OIDC single sign-on.'),
    oidcIssuer: z.string().optional().describe('OIDC provider issuer URL.'),
    aiBaseUrl: z.string().optional().describe('OpenAI-compatible inference base URL.'),
    aiApiKey: z.string().optional().describe('Bearer API key for the inference endpoint.'),
    assistantModel: z.string().optional().describe('Model of the agent role.'),
  })
  .strict();

export const templateConfigUiHints: Record<string, ConfigUiHint> = {
  publicUrl: {
    label: 'Public URL',
    description: 'Canonical external base URL used for cookies and OIDC redirects.',
    section: 'General',
    widgetHint: 'text',
    envVar: 'PUBLIC_URL',
    restartRequired: true,
    order: 1,
  },
  uiEnabled: {
    label: 'Web UI Enabled',
    description: 'Serve browser UI pages; disable for API/MCP-only operation.',
    section: 'General',
    widgetHint: 'boolean',
    envVar: 'UI_ENABLED',
    order: 2,
  },
  localLoginEnabled: {
    label: 'Local Login Enabled',
    description: 'Enable local username/password login and local user management routes.',
    section: 'Authentication',
    widgetHint: 'boolean',
    envVar: 'LOCAL_LOGIN_ENABLED',
    order: 1,
  },
  localAdminEnabled: {
    label: 'Break-Glass Local Admin',
    description: 'Allow env-configured LOCAL_ADMIN_* break-glass login.',
    section: 'Authentication',
    widgetHint: 'boolean',
    envVar: 'LOCAL_ADMIN_ENABLED',
    order: 2,
  },
  oidcEnabled: {
    label: 'OIDC SSO Enabled',
    description: 'Enable OpenID Connect single sign-on.',
    section: 'Authentication',
    widgetHint: 'boolean',
    envVar: 'OIDC_ENABLED',
    restartRequired: true,
    order: 3,
  },
  oidcIssuer: {
    label: 'OIDC Issuer URL',
    description: 'OpenID Connect provider discovery issuer URL.',
    section: 'Authentication',
    widgetHint: 'text',
    envVar: 'OIDC_ISSUER',
    restartRequired: true,
    order: 4,
  },
  aiBaseUrl: {
    label: 'AI Base URL',
    description: 'OpenAI-compatible inference base URL.',
    section: 'AI & Models',
    widgetHint: 'text',
    envVar: 'OPENAI_BASE_URL',
    order: 1,
  },
  aiApiKey: {
    label: 'AI API Key',
    description: 'Bearer API key for the configured inference endpoint.',
    section: 'AI & Models',
    widgetHint: 'secret',
    secret: true,
    sensitive: true,
    envVar: 'OPENAI_API_KEY',
    order: 2,
  },
  assistantModel: {
    label: 'Agent Model',
    description: 'Model of the agent role until one is chosen under Settings > Models.',
    section: 'AI & Models',
    widgetHint: 'text',
    envVar: 'AF_TEMPLATE_ROLE_AGENT',
    order: 3,
  },
};

export function buildTemplateCapabilitiesHandler(env: NodeJS.ProcessEnv = process.env): () => Response {
  const runtimeFlags = {
    get ui() {
      return isUiEnabled(env);
    },
    get localLogin() {
      return isLocalLoginEnabled(env);
    },
    get localAdmin() {
      return isLocalAdminEnabled(env);
    },
    get oidc() {
      return isTemplateOidcEnabled(env);
    },
    get oidcEnabled() {
      return isTemplateOidcEnabled(env);
    },
    get mcpEnabled() {
      return getEnvBool('MCP_ENABLED', true, env);
    },
  };

  return createCapabilitiesHandler({
    service: config.service,
    version: config.version,
    env,
    runtimeFlags,
    scopes: TEMPLATE_SCOPES,
    mcpTools: TEMPLATE_MCP_TOOLS,
    events: TEMPLATE_EVENTS,
    config: {
      schema: templateConfigSchema,
      uiHints: templateConfigUiHints,
    },
  });
}
