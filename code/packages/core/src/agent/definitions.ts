/**
 * Built-in agent definitions and per-agent settings overrides for `@agent-fabric/core/agent`.
 *
 * A service declares its built-in agents with {@link defineBuiltInAgent} and
 * validates them at startup with {@link validateBuiltInAgents} or
 * {@link createBuiltInAgentRegistry}. Stored adjustments (on/off and
 * additional instructions) live in core's settings store; additional
 * instructions always stand after the built-in ones and cannot add tools or
 * rights.
 */

import type { RoleCatalogue } from '../ai/roleSettings.js';
import type { StandardModelRoleKey } from '../ai/standardRoles.js';

export const DEFAULT_AGENT_MODEL_ROLE: StandardModelRoleKey = 'agent';
export const MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH = 4000;

const AGENT_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const AGENT_ROLES = new Set<BuiltInAgentRole>(['settings', 'data', 'maintenance']);

export type BuiltInAgentRole = 'settings' | 'data' | 'maintenance';
export type BuiltInAgentSource = 'built-in';
export type BuiltInAgentModelRole = StandardModelRoleKey | (string & {});

export interface BuiltInAgentInput {
  key: string;
  name: string;
  description: string;
  role: BuiltInAgentRole;
  /** Model role key from the service's model roles; defaults to `'agent'`. */
  modelRole?: BuiltInAgentModelRole;
  instructions: string;
  tools: readonly string[];
  requiredRight: string;
  version: number;
}

export interface BuiltInAgentDefinition {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly role: BuiltInAgentRole;
  readonly modelRole: string;
  readonly instructions: string;
  readonly tools: readonly string[];
  readonly requiredRight: string;
  readonly version: number;
}

/** Minimal persistence contract compatible with `ConfigManager`. */
export interface AgentDefinitionSettingsStore {
  get(key: string): string | undefined;
  set?(key: string, value: string): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
  load?(): Promise<void>;
}

export interface BuiltInAgentState {
  enabled: boolean;
  additionalInstructions: string;
  source: BuiltInAgentSource;
}

export interface BuiltInAgentView extends BuiltInAgentDefinition, BuiltInAgentState {}

export interface ResolvedBuiltInAgent {
  definition: BuiltInAgentDefinition;
  enabled: boolean;
  additionalInstructions: string;
  effectiveInstructions: string;
  source: BuiltInAgentSource;
}

export interface ValidateBuiltInAgentsOptions {
  /** Tool names (or tool objects with `name`) available in this service. */
  availableTools?: Iterable<string | { name: string }>;
  /** Model role catalogue; if provided, every agent's `modelRole` must exist. */
  modelRoles?: Pick<RoleCatalogue<string>, 'getDefinition'>;
}

export interface BuiltInAgentRegistryOptions extends ValidateBuiltInAgentsOptions {
  agents: readonly BuiltInAgentDefinition[];
  settings?: AgentDefinitionSettingsStore;
  settingKey?: (key: string) => string;
}

export interface BuiltInAgentUpdate {
  enabled?: boolean;
  additionalInstructions?: string | null;
}

export interface BuiltInAgentRegistry {
  readonly definitions: readonly BuiltInAgentDefinition[];
  settingKey(key: string): string;
  getDefinition(key: string): BuiltInAgentDefinition | undefined;
  getState(key: string): BuiltInAgentState;
  resolve(key: string): ResolvedBuiltInAgent;
  list(): BuiltInAgentView[];
  load(): Promise<void>;
  update(key: string, patch: BuiltInAgentUpdate): Promise<BuiltInAgentView>;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Built-in agent "${field}" must be a non-empty string`);
  }
  return value.trim();
}

/** Declares one built-in agent for a service. */
export function defineBuiltInAgent(input: BuiltInAgentInput): BuiltInAgentDefinition {
  const key = requireNonEmptyString(input.key, 'key');
  if (!AGENT_KEY_PATTERN.test(key)) {
    throw new Error(
      `Built-in agent key "${key}" must start with an alphanumeric character and contain only letters, digits, ".", "_" or "-"`,
    );
  }
  const name = requireNonEmptyString(input.name, 'name');
  const description = requireNonEmptyString(input.description, 'description');
  if (!AGENT_ROLES.has(input.role)) {
    throw new Error(`Built-in agent role must be one of "settings", "data", or "maintenance"`);
  }
  const modelRole =
    input.modelRole === undefined
      ? DEFAULT_AGENT_MODEL_ROLE
      : requireNonEmptyString(input.modelRole, 'modelRole');
  const instructions = requireNonEmptyString(input.instructions, 'instructions');
  const requiredRight = requireNonEmptyString(input.requiredRight, 'requiredRight');
  if (typeof input.version !== 'number' || !Number.isInteger(input.version) || input.version < 1) {
    throw new Error(`Built-in agent version must be an integer >= 1`);
  }
  if (!Array.isArray(input.tools)) {
    throw new Error(`Built-in agent tools must be an array of tool names`);
  }
  const seenTools = new Set<string>();
  const tools: string[] = [];
  for (const rawTool of input.tools) {
    const tool = requireNonEmptyString(rawTool, 'tool');
    if (!seenTools.has(tool)) {
      seenTools.add(tool);
      tools.push(tool);
    }
  }

  return Object.freeze({
    key,
    name,
    description,
    role: input.role,
    modelRole,
    instructions,
    tools: Object.freeze(tools),
    requiredRight,
    version: input.version,
  });
}

/**
 * Combines built-in instructions with admin-provided additional instructions.
 * Additional instructions always stand after the built-in ones.
 */
export function composeAgentInstructions(
  builtInInstructions: string,
  additionalInstructions?: string,
): string {
  const extra = additionalInstructions?.trim();
  if (!extra) return builtInInstructions;
  return `${builtInInstructions}\n\n${extra}`;
}

function collectToolNames(availableTools: Iterable<string | { name: string }>): Set<string> {
  const names = new Set<string>();
  for (const entry of availableTools) {
    const name = typeof entry === 'string' ? entry.trim() : entry.name.trim();
    if (name) names.add(name);
  }
  return names;
}

/**
 * Validates built-in agent definitions at service startup.
 * Throws if keys are duplicated, a tool name does not exist, or a model role is unknown.
 */
export function validateBuiltInAgents(
  agents: readonly BuiltInAgentDefinition[],
  options: ValidateBuiltInAgentsOptions = {},
): void {
  const seenKeys = new Set<string>();
  const knownTools = options.availableTools ? collectToolNames(options.availableTools) : undefined;

  for (const agent of agents) {
    if (seenKeys.has(agent.key)) {
      throw new Error(`Duplicate built-in agent key "${agent.key}"`);
    }
    seenKeys.add(agent.key);

    if (knownTools) {
      for (const toolName of agent.tools) {
        if (!knownTools.has(toolName)) {
          throw new Error(`Built-in agent "${agent.key}" references unknown tool "${toolName}"`);
        }
      }
    }

    if (options.modelRoles) {
      options.modelRoles.getDefinition(agent.modelRole);
    }
  }
}

function defaultAgentSettingKey(key: string): string {
  return `agent.builtin.${key}`;
}

function parseSavedState(raw: string | undefined): BuiltInAgentState {
  if (!raw) {
    return { enabled: true, additionalInstructions: '', source: 'built-in' };
  }
  try {
    const parsed = JSON.parse(raw) as { enabled?: unknown; additionalInstructions?: unknown } | null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const enabled = typeof parsed.enabled === 'boolean' ? parsed.enabled : true;
      const additionalInstructions =
        typeof parsed.additionalInstructions === 'string'
          ? parsed.additionalInstructions.slice(0, MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH)
          : '';
      return { enabled, additionalInstructions, source: 'built-in' };
    }
  } catch {
    // Malformed stored entry falls back to safe built-in defaults.
  }
  return { enabled: true, additionalInstructions: '', source: 'built-in' };
}

function toView(definition: BuiltInAgentDefinition, state: BuiltInAgentState): BuiltInAgentView {
  return {
    ...definition,
    tools: [...definition.tools],
    enabled: state.enabled,
    additionalInstructions: state.additionalInstructions,
    source: state.source,
  };
}

/** Creates a startup-validated registry backed by core's settings store. */
export function createBuiltInAgentRegistry(options: BuiltInAgentRegistryOptions): BuiltInAgentRegistry {
  validateBuiltInAgents(options.agents, {
    availableTools: options.availableTools,
    modelRoles: options.modelRoles,
  });

  const definitions = Object.freeze([...options.agents]);
  const byKey = new Map(definitions.map((agent) => [agent.key, agent]));
  const settingKey = options.settingKey ?? defaultAgentSettingKey;
  const settings = options.settings;

  const getState = (key: string): BuiltInAgentState => {
    if (!byKey.has(key)) {
      throw new Error(`Unknown built-in agent "${key}"`);
    }
    return parseSavedState(settings?.get(settingKey(key)));
  };

  return {
    definitions,
    settingKey,
    getDefinition(key) {
      return byKey.get(key);
    },
    getState,
    resolve(key) {
      const definition = byKey.get(key);
      if (!definition) {
        throw new Error(`Unknown built-in agent "${key}"`);
      }
      const state = getState(key);
      return {
        definition,
        enabled: state.enabled,
        additionalInstructions: state.additionalInstructions,
        effectiveInstructions: composeAgentInstructions(
          definition.instructions,
          state.additionalInstructions,
        ),
        source: state.source,
      };
    },
    list() {
      return definitions.map((definition) => toView(definition, getState(definition.key)));
    },
    async load() {
      await settings?.load?.();
    },
    async update(key, patch) {
      const definition = byKey.get(key);
      if (!definition) {
        throw new Error(`Unknown built-in agent "${key}"`);
      }
      const current = getState(key);
      const nextEnabled = patch.enabled !== undefined ? patch.enabled : current.enabled;
      const nextInstructions =
        patch.additionalInstructions === undefined
          ? current.additionalInstructions
          : patch.additionalInstructions === null
            ? ''
            : patch.additionalInstructions;

      if (nextInstructions.length > MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH) {
        throw new Error(
          `additionalInstructions must be at most ${MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH} characters`,
        );
      }

      const storageKey = settingKey(key);
      if (nextEnabled === true && nextInstructions === '') {
        await settings?.delete?.(storageKey);
      } else {
        if (!settings?.set) {
          throw new Error('Agent settings store does not support writes');
        }
        await settings.set(
          storageKey,
          JSON.stringify({ enabled: nextEnabled, additionalInstructions: nextInstructions }),
        );
      }

      return toView(definition, {
        enabled: nextEnabled,
        additionalInstructions: nextInstructions,
        source: 'built-in',
      });
    },
  };
}
