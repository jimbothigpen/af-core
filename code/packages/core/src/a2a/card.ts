import { z } from 'zod';
import { apiError } from '../ops/errors.js';
import { json } from '../ops/response.js';
import {
  A2A_INTERFACE_VERSION,
  type A2aAgentCard,
  type A2aHandler,
  type AgentCardHandlerOptions,
} from './types.js';

/** Zod schema validating an A2A v1.0.0 `AgentInterface` entry. */
export const agentInterfaceSchema = z.object({
  url: z.string().url(),
  protocolBinding: z.string().min(1),
  protocolVersion: z.string().min(1),
  tenant: z.string().min(1).optional(),
});

/** Zod schema validating an A2A v1.0.0 `AgentSkill` entry. */
export const agentSkillSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  tags: z.array(z.string().min(1)).min(1),
  examples: z.array(z.string().min(1)).optional(),
  inputModes: z.array(z.string().min(1)).optional(),
  outputModes: z.array(z.string().min(1)).optional(),
});

/** Zod schema validating an A2A v1.0.0 `AgentCard` manifest. */
export const agentCardSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  version: z.string().min(1),
  supportedInterfaces: z.array(agentInterfaceSchema).min(1),
  capabilities: z.object({
    streaming: z.boolean().optional(),
    pushNotifications: z.boolean().optional(),
    extendedAgentCard: z.boolean().optional(),
  }),
  defaultInputModes: z.array(z.string().min(1)).min(1),
  defaultOutputModes: z.array(z.string().min(1)).min(1),
  skills: z.array(agentSkillSchema),
  provider: z
    .object({
      organization: z.string().min(1),
      url: z.string().url(),
    })
    .optional(),
  documentationUrl: z.string().url().optional(),
  iconUrl: z.string().url().optional(),
  securitySchemes: z.record(z.string(), z.unknown()).optional(),
  securityRequirements: z.array(z.record(z.string(), z.array(z.string()))).optional(),
});

/** Validates an `AgentCard` object against the A2A v1.0.0 specification schema. */
export function validateAgentCard(
  card: unknown,
): { valid: true; card: A2aAgentCard } | { valid: false; errors: string[] } {
  const parsed = agentCardSchema.safeParse(card);
  if (parsed.success) {
    return { valid: true, card: parsed.data as A2aAgentCard };
  }
  return {
    valid: false,
    errors: parsed.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`),
  };
}

/** Builds and validates an A2A v1.0.0 `AgentCard` from service options. */
export function buildAgentCard(options: AgentCardHandlerOptions): A2aAgentCard {
  const supportedInterfaces =
    options.supportedInterfaces && options.supportedInterfaces.length > 0
      ? options.supportedInterfaces.map((iface) => ({ ...iface }))
      : options.url
        ? [
            {
              url: options.url,
              protocolBinding: 'JSONRPC',
              protocolVersion: A2A_INTERFACE_VERSION,
            },
          ]
        : [];

  if (supportedInterfaces.length === 0) {
    throw new Error('AgentCard requires either `url` or a non-empty `supportedInterfaces` array.');
  }

  const card: A2aAgentCard = {
    name: options.name,
    description: options.description,
    version: options.version,
    supportedInterfaces,
    capabilities: {
      streaming: options.capabilities?.streaming ?? true,
      pushNotifications: options.capabilities?.pushNotifications ?? false,
      extendedAgentCard: options.capabilities?.extendedAgentCard ?? false,
    },
    defaultInputModes: [...(options.defaultInputModes ?? ['text/plain', 'application/json'])],
    defaultOutputModes: [...(options.defaultOutputModes ?? ['text/plain', 'application/json'])],
    skills: options.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      tags: [...skill.tags],
      ...(skill.examples ? { examples: [...skill.examples] } : {}),
      ...(skill.inputModes ? { inputModes: [...skill.inputModes] } : {}),
      ...(skill.outputModes ? { outputModes: [...skill.outputModes] } : {}),
    })),
    ...(options.provider ? { provider: { ...options.provider } } : {}),
    ...(options.documentationUrl ? { documentationUrl: options.documentationUrl } : {}),
    ...(options.iconUrl ? { iconUrl: options.iconUrl } : {}),
    ...(options.securitySchemes ? { securitySchemes: options.securitySchemes } : {}),
    ...(options.securityRequirements ? { securityRequirements: options.securityRequirements } : {}),
  };

  const check = validateAgentCard(card);
  if (!check.valid) {
    throw new Error(`Invalid A2A AgentCard: ${check.errors.join('; ')}`);
  }

  return card;
}

/**
 * Creates a Web Standard `GET /.well-known/agent-card.json` route handler
 * serving an A2A v1.0.0 Agent Card.
 */
export function createAgentCardHandler(options: AgentCardHandlerOptions): A2aHandler {
  const card = buildAgentCard(options);
  const isEnabled =
    typeof options.enabled === 'function' ? options.enabled : () => options.enabled ?? true;
  const cacheControl = options.cacheControl ?? 'public, max-age=300';

  return async function agentCardHandler(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return json(
        { error: 'method_not_allowed', message: 'Only GET is supported on the Agent Card endpoint.' },
        { status: 405, headers: { Allow: 'GET' } },
      );
    }
    if (!isEnabled()) {
      return apiError(404, 'not_configured', 'Agent Card endpoint is disabled');
    }
    return json(card, {
      status: 200,
      headers: { 'Cache-Control': cacheControl },
    });
  };
}
