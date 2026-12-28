import { describe, expect, it } from 'vitest';
import {
  MODEL_ROLE_CATEGORY_LABELS,
  STANDARD_MODEL_ROLES,
  defineModelRoles,
} from '../../src/ai/index.js';
import { ConfigManager } from '../../src/config/manager.js';

const STANDARD = [
  ['agent', 'chat', false],
  ['utility', 'chat', false],
  ['embedding', 'retrieval', false],
  ['reranker', 'retrieval', true],
  ['decision', 'decision', true],
  ['stt', 'speech', false],
  ['tts', 'speech', false],
  ['ocr', 'document', false],
  ['pii_guard', 'document', false],
] as const;

const WRITER = { key: 'writer', name: 'Writer', category: 'chat', description: 'Writes pages' } as const;

describe('STANDARD_MODEL_ROLES', () => {
  it('has the nine roles with their category and fail-open default', () => {
    expect(STANDARD_MODEL_ROLES.map((r) => [r.key, r.category, r.defaultFailOpen])).toEqual(STANDARD);
    for (const role of STANDARD_MODEL_ROLES) {
      expect(role.name).toBeTruthy();
      expect(role.description).toBeTruthy();
    }
  });

  it('has a label for every category', () => {
    expect(Object.keys(MODEL_ROLE_CATEGORY_LABELS)).toEqual(['chat', 'retrieval', 'decision', 'speech', 'document']);
  });

  it('cannot be changed by a service', () => {
    expect(Object.isFrozen(STANDARD_MODEL_ROLES)).toBe(true);
    expect(STANDARD_MODEL_ROLES.every((r) => Object.isFrozen(r))).toBe(true);
    expect(Object.isFrozen(MODEL_ROLE_CATEGORY_LABELS)).toBe(true);
  });
});

describe('defineModelRoles', () => {
  it('declares the nine roles', () => {
    const roles = defineModelRoles('af-wiki', { env: {} });
    expect(roles.service).toBe('af-wiki');
    expect(roles.definitions.map((r) => r.key)).toEqual(STANDARD.map(([key]) => key));
    expect(roles.envVar('pii_guard')).toBe('AF_WIKI_ROLE_PII_GUARD');
  });

  it('works without options', () => {
    expect(defineModelRoles('af-wiki').definitions).toHaveLength(9);
  });

  it("adds the service's own roles after the nine", () => {
    const roles = defineModelRoles('af-wiki', { own: [WRITER], env: {} });
    expect(roles.definitions.map((r) => r.key)).toEqual([...STANDARD.map(([key]) => key), 'writer']);
    expect(roles.getDefinition('writer')).toEqual(WRITER);
  });

  it('throws at start when an own role has a standard key', () => {
    expect(() => defineModelRoles('af-wiki', { own: [{ ...WRITER, key: 'agent' }], env: {} })).toThrow(
      'Duplicate role "agent"',
    );
  });

  it('throws at start when two own roles share a key', () => {
    expect(() => defineModelRoles('af-wiki', { own: [WRITER, WRITER], env: {} })).toThrow('Duplicate role "writer"');
  });

  it('counts a role without a model as not set', () => {
    const roles = defineModelRoles('af-wiki', { env: {} });
    for (const [key, , failOpen] of STANDARD) {
      expect(roles.getSlot(key)).toEqual({ enabled: true, targets: [], failOpen });
      expect(roles.resolveRole(key)).toBeUndefined();
    }
  });

  it('prefers a saved value over the environment', async () => {
    const settings = new ConfigManager({ env: {} });
    const env = { AF_WIKI_ROLE_AGENT: 'env-model', AF_WIKI_ROLE_UTILITY: 'env-small' };
    await settings.set('ai.roles.agent', 'saved::saved-model');
    const roles = defineModelRoles('af-wiki', { settings, env });
    expect(roles.getSlot('agent').targets).toEqual([{ providerId: 'saved', modelKey: 'saved-model' }]);
    expect(roles.getSlot('utility').targets).toEqual([{ modelKey: 'env-small' }]);
  });
});
