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

  it('rejects empty services, invalid roles and duplicates', () => {
    expect(() => defineServiceRoles('', ['assistant'])).toThrow(/service name/);
    expect(() => defineServiceRoles('af-x', [])).toThrow(/at least one role/);
    expect(() => defineServiceRoles('af-x', ['bad role'])).toThrow(/Invalid role name/);
    expect(() => defineServiceRoles('af-x', ['assistant', 'assistant'])).toThrow(/Duplicate role/);
  });
});