import { afterEach, describe, expect, it } from 'vitest';
import {
  RoleNotConfiguredError,
  defineServiceRoles,
  roleEnvSuffix,
  roleEnvVar,
  serviceEnvPrefix,
} from '../../src/ai/roles.js';

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('role/env name normalization', () => {
  it('derives the AF_<SVC>_ROLE_<ROLE> env var', () => {
    expect(serviceEnvPrefix('af-rsch')).toBe('AF_RSCH');
    expect(serviceEnvPrefix('rsch')).toBe('AF_RSCH');
    expect(serviceEnvPrefix('af-construction-crew')).toBe('AF_CONSTRUCTION_CREW');
    expect(roleEnvSuffix('writerBalanced')).toBe('WRITER_BALANCED');
    expect(roleEnvSuffix('reranker')).toBe('RERANKER');
    expect(roleEnvVar('af-rsch', 'writerBalanced')).toBe('AF_RSCH_ROLE_WRITER_BALANCED');
  });
});

describe('defineServiceRoles', () => {
  it('resolves roles from env vars', () => {
    const env = {
      AF_RSCH_ROLE_ASSISTANT: 'llama-70b',
      AF_RSCH_ROLE_EMBEDDING: 'bge-large',
    };
    const roles = defineServiceRoles('af-rsch', ['assistant', 'embedding', 'reranker'], { env });
    expect(roles.resolve('assistant')).toBe('llama-70b');
    expect(roles.resolve('embedding')).toBe('bge-large');
    expect(roles.has('assistant')).toBe(true);
    expect(roles.has('reranker')).toBe(false);
    expect(roles.tryResolve('reranker')).toBeUndefined();
    expect(roles.envVar('reranker')).toBe('AF_RSCH_ROLE_RERANKER');
  });

  it('throws a descriptive error for unbound roles in strict mode', () => {
    const roles = defineServiceRoles('af-rsch', ['assistant'], { env: {} });
    expect(() => roles.resolve('assistant')).toThrow(RoleNotConfiguredError);
    try {
      roles.resolve('assistant');
    } catch (error) {
      const err = error as RoleNotConfiguredError;
      expect(err.service).toBe('af-rsch');
      expect(err.role).toBe('assistant');
      expect(err.envVar).toBe('AF_RSCH_ROLE_ASSISTANT');
      expect(err.message).toContain('AF_RSCH_ROLE_ASSISTANT');
    }
  });

  it('falls back to a config store when env is absent', () => {
    const store = new Map<string, string>([['ai.roles.assistant', 'config-model']]);
    const roles = defineServiceRoles('af-wiki', ['assistant'], {
      env: {},
      config: { get: (key) => store.get(key) },
    });
    expect(roles.resolve('assistant')).toBe('config-model');
  });

  it('prefers env over config', () => {
    const roles = defineServiceRoles('af-wiki', ['assistant'], {
      env: { AF_WIKI_ROLE_ASSISTANT: 'env-model' },
      config: { get: () => 'config-model' },
    });
    expect(roles.resolve('assistant')).toBe('env-model');
  });

  it('resolveAll returns every declared role', () => {
    const roles = defineServiceRoles('af-mmry', ['assistant', 'embedding'], {
      env: { AF_MMRY_ROLE_ASSISTANT: 'a', AF_MMRY_ROLE_EMBEDDING: 'b' },
    });
    expect(roles.resolveAll()).toEqual({ assistant: 'a', embedding: 'b' });
  });

  it('can be non-strict for optional roles', () => {
    const roles = defineServiceRoles('af-mmry', ['optional'], { env: {}, strict: false });
    expect(roles.tryResolve('optional')).toBeUndefined();
  });

  it('resolves ordered provider-qualified and unqualified targets', () => {
    const binding = ' primary::model-a , model-b , backup::model-c ';
    const roles = defineServiceRoles('af-rsch', ['assistant'], {
      env: { AF_RSCH_ROLE_ASSISTANT: binding },
    });
    expect(roles.resolveTargets('assistant')).toEqual([
      { providerId: 'primary', modelKey: 'model-a' },
      { modelKey: 'model-b' },
      { providerId: 'backup', modelKey: 'model-c' },
    ]);
    expect(roles.resolve('assistant')).toBe(binding.trim());
    expect(roles.tryResolve('assistant')).toBe(binding.trim());
    expect(roles.resolveAll()).toEqual({ assistant: binding.trim() });
    expect(roles.has('assistant')).toBe(true);
  });

  it('resolves a single unqualified target', () => {
    const roles = defineServiceRoles('af-rsch', ['assistant'], {
      env: { AF_RSCH_ROLE_ASSISTANT: 'model-a' },
    });
    expect(roles.resolveTargets('assistant')).toEqual([{ modelKey: 'model-a' }]);
  });

  it('prefers the env target chain over the config target chain', () => {
    const roles = defineServiceRoles('af-rsch', ['assistant'], {
      env: { AF_RSCH_ROLE_ASSISTANT: 'env-provider::env-model, fallback-model' },
      config: { get: () => 'config-provider::config-model' },
    });
    expect(roles.resolveTargets('assistant')).toEqual([
      { providerId: 'env-provider', modelKey: 'env-model' },
      { modelKey: 'fallback-model' },
    ]);
  });

  it('resolves config target chains with custom keys when env is blank', () => {
    const store = new Map<string, string>([['custom.assistant', 'config-provider::model-a, model-b']]);
    const roles = defineServiceRoles('af-rsch', ['assistant'], {
      env: { AF_RSCH_ROLE_ASSISTANT: '   ' },
      config: { get: (key) => store.get(key) },
      configKey: (role) => `custom.${role}`,
    });
    expect(roles.resolveTargets('assistant')).toEqual([
      { providerId: 'config-provider', modelKey: 'model-a' },
      { modelKey: 'model-b' },
    ]);
  });

  it('throws for unbound target chains in strict mode', () => {
    const roles = defineServiceRoles('af-rsch', ['assistant'], { env: {} });
    expect(() => roles.resolveTargets('assistant')).toThrow(RoleNotConfiguredError);
  });

  it('skips empty entries, empty models, and normalizes empty providerId in resolveTargets', () => {
    const roles = defineServiceRoles('af-rsch', ['assistant', 'empty', 'noProvider'], {
      env: {
        AF_RSCH_ROLE_ASSISTANT: 'a, p::b ,',
        AF_RSCH_ROLE_EMPTY: 'p:: , ,',
        AF_RSCH_ROLE_NO_PROVIDER: '::x, a,,b',
      },
      strict: false,
    });
    expect(roles.resolveTargets('assistant')).toEqual([
      { modelKey: 'a' },
      { providerId: 'p', modelKey: 'b' },
    ]);
    expect(roles.resolveTargets('empty')).toEqual([]);
    expect(roles.resolveTargets('noProvider')).toEqual([
      { modelKey: 'x' },
      { modelKey: 'a' },
      { modelKey: 'b' },
    ]);

    const strictRoles = defineServiceRoles('af-rsch', ['empty'], {
      env: { AF_RSCH_ROLE_EMPTY: 'p::' },
    });
    expect(() => strictRoles.resolveTargets('empty')).toThrow(RoleNotConfiguredError);
  });

  it('rejects empty services, invalid roles and duplicates', () => {
    expect(() => defineServiceRoles('', ['assistant'])).toThrow(/service name/);
    expect(() => defineServiceRoles('af-x', [])).toThrow(/at least one role/);
    expect(() => defineServiceRoles('af-x', ['bad role'])).toThrow(/Invalid role name/);
    expect(() => defineServiceRoles('af-x', ['assistant', 'assistant'])).toThrow(/Duplicate role/);
  });
});
