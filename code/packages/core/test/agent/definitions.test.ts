import { describe, expect, it } from 'vitest';
import { defineModelRoles } from '../../src/ai/index.js';
import {
  MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH,
  composeAgentInstructions,
  createBuiltInAgentRegistry,
  defineBuiltInAgent,
  validateBuiltInAgents,
} from '../../src/agent/index.js';

describe('defineBuiltInAgent', () => {
  it('defines a built-in agent with default modelRole "agent"', () => {
    const agent = defineBuiltInAgent({
      key: 'settings',
      name: 'Settings',
      description: 'Reads and updates service settings for administrators.',
      role: 'settings',
      instructions: 'Always ask for confirmation before changing settings.',
      tools: ['settings_read', 'settings_update'],
      requiredRight: 'wiki:admin',
      version: 1,
    });

    expect(agent).toEqual({
      key: 'settings',
      name: 'Settings',
      description: 'Reads and updates service settings for administrators.',
      role: 'settings',
      modelRole: 'agent',
      instructions: 'Always ask for confirmation before changing settings.',
      tools: ['settings_read', 'settings_update'],
      requiredRight: 'wiki:admin',
      version: 1,
    });
    expect(Object.isFrozen(agent)).toBe(true);
    expect(Object.isFrozen(agent.tools)).toBe(true);
  });

  it('preserves an explicit modelRole and supports data and maintenance roles', () => {
    const dataAgent = defineBuiltInAgent({
      key: 'data',
      name: 'Data',
      description: 'Works with user data.',
      role: 'data',
      modelRole: 'utility',
      instructions: 'Never access settings.',
      tools: ['search'],
      requiredRight: 'wiki:read',
      version: 2,
    });
    const maintenanceAgent = defineBuiltInAgent({
      key: 'maintenance',
      name: 'Maintenance',
      description: 'Finds broken links.',
      role: 'maintenance',
      modelRole: 'decision',
      instructions: 'Propose fixes only.',
      tools: ['find_broken_links'],
      requiredRight: 'wiki:write',
      version: 1,
    });

    expect(dataAgent.modelRole).toBe('utility');
    expect(maintenanceAgent.role).toBe('maintenance');
  });

  it('rejects invalid definition fields', () => {
    const base = {
      key: 'settings',
      name: 'Settings',
      description: 'Manage settings',
      role: 'settings' as const,
      instructions: 'Be careful.',
      tools: ['settings_read'],
      requiredRight: 'wiki:admin',
      version: 1,
    };

    expect(() => defineBuiltInAgent({ ...base, key: '' })).toThrow(/key/i);
    expect(() => defineBuiltInAgent({ ...base, key: 'bad/key' })).toThrow(/key/i);
    expect(() => defineBuiltInAgent({ ...base, name: '   ' })).toThrow(/name/i);
    expect(() => defineBuiltInAgent({ ...base, role: 'other' as never })).toThrow(/role/i);
    expect(() => defineBuiltInAgent({ ...base, modelRole: '  ' })).toThrow(/modelRole/i);
    expect(() => defineBuiltInAgent({ ...base, instructions: '' })).toThrow(/instructions/i);
    expect(() => defineBuiltInAgent({ ...base, requiredRight: '' })).toThrow(/requiredRight/i);
    expect(() => defineBuiltInAgent({ ...base, tools: [''] })).toThrow(/tool/i);
    expect(() => defineBuiltInAgent({ ...base, version: 0 })).toThrow(/version/i);
    expect(() => defineBuiltInAgent({ ...base, version: 1.5 })).toThrow(/version/i);
  });
});

describe('validateBuiltInAgents and createBuiltInAgentRegistry', () => {
  const settingsAgent = defineBuiltInAgent({
    key: 'settings',
    name: 'Settings',
    description: 'Manage settings.',
    role: 'settings',
    instructions: 'Built-in instructions.',
    tools: ['settings_read', 'settings_update'],
    requiredRight: 'wiki:admin',
    version: 1,
  });

  it('throws at start when an agent references a tool name that does not exist', () => {
    expect(() =>
      validateBuiltInAgents([settingsAgent], {
        availableTools: ['settings_read'],
      }),
    ).toThrow(/settings_update/);

    expect(() =>
      createBuiltInAgentRegistry({
        agents: [settingsAgent],
        availableTools: [{ name: 'settings_read' }],
      }),
    ).toThrow(/settings_update/);
  });

  it('throws at start on duplicate agent keys or unknown modelRole', () => {
    expect(() => validateBuiltInAgents([settingsAgent, settingsAgent])).toThrow(/duplicate/i);

    const modelRoles = defineModelRoles('wiki', { env: {} });
    const badModelRole = defineBuiltInAgent({
      key: 'custom',
      name: 'Custom',
      description: 'Desc',
      role: 'data',
      modelRole: 'nonexistent_role',
      instructions: 'Hi',
      tools: [],
      requiredRight: 'wiki:read',
      version: 1,
    });
    expect(() =>
      validateBuiltInAgents([badModelRole], {
        modelRoles,
      }),
    ).toThrow(/nonexistent_role/);
  });

  it('places additional instructions after built-in instructions without adding tools or rights', () => {
    expect(composeAgentInstructions('Built-in rules.', '')).toBe('Built-in rules.');
    expect(composeAgentInstructions('Built-in rules.', '   ')).toBe('Built-in rules.');
    expect(composeAgentInstructions('Built-in rules.', 'Always reply in German.')).toBe(
      'Built-in rules.\n\nAlways reply in German.',
    );

    const registry = createBuiltInAgentRegistry({
      agents: [settingsAgent],
      availableTools: ['settings_read', 'settings_update'],
    });

    const resolved = registry.resolve('settings');
    expect(resolved.definition).toBe(settingsAgent);
    expect(resolved.enabled).toBe(true);
    expect(resolved.additionalInstructions).toBe('');
    expect(resolved.effectiveInstructions).toBe('Built-in instructions.');
    expect(resolved.source).toBe('built-in');
    expect(MAX_AGENT_ADDITIONAL_INSTRUCTIONS_LENGTH).toBe(4000);
  });
});
