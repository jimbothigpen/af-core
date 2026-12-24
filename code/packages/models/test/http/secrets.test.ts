import { describe, expect, it } from 'vitest';
import { createSecretsPort, REDACTED } from '../../src/http/index.js';
import { field } from './fakes.js';

const port = createSecretsPort();
const fields = [field('apiKey', 'password'), field('roles.pm.apiKey', 'password'), field('roles.pm.model')];

describe('createSecretsPort', () => {
  it('redacts top-level and dot-path secrets without mutating the input', () => {
    const config = { apiKey: 'a-secret', roles: { pm: { apiKey: 'b-secret', model: 'm' } } };
    expect(port.redact(config, fields)).toEqual({
      apiKey: REDACTED,
      roles: { pm: { apiKey: REDACTED, model: 'm' } },
    });
    expect(config.apiKey).toBe('a-secret');
  });

  it('never adds a value that was absent', () => {
    expect(port.redact({}, fields)).toEqual({});
    expect(port.merge({}, {}, fields)).toEqual({});
    expect(port.merge({}, { apiKey: REDACTED }, fields)).toEqual({});
    expect(port.merge({}, { apiKey: undefined, roles: { pm: { apiKey: null } } }, fields)).toEqual({ roles: { pm: {} } });
  });

  it('keeps the stored secret on the marker, on absent and on null', () => {
    const stored = { apiKey: 'a-secret' };
    for (const incoming of [{ apiKey: REDACTED }, {}, { apiKey: null }]) {
      expect(port.merge(stored, incoming, fields)).toEqual(stored);
    }
  });

  it('replaces on a new value and clears on an explicit empty string', () => {
    expect(port.merge({ apiKey: 'old' }, { apiKey: 'new' }, fields)).toEqual({ apiKey: 'new' });
    expect(port.merge({ apiKey: 'old' }, { apiKey: '' }, fields)).toEqual({ apiKey: '' });
  });

  it('preserves unknown keys and stores nested maps unchanged', () => {
    const stored = { keep: 1, roles: { pm: { apiKey: 's', model: 'a', extra: true }, worker: { model: 'w' } }, map: { x: 1 } };
    const merged = port.merge(
      stored,
      { roles: { pm: { apiKey: REDACTED, model: 'b' } }, map: { 'y.z': { deep: [1] } } },
      fields,
    );
    expect(merged).toEqual({
      keep: 1,
      roles: { pm: { apiKey: 's', model: 'b', extra: true }, worker: { model: 'w' } },
      map: { 'y.z': { deep: [1] } },
    });
  });

  it('ignores prototype-polluting keys and paths', () => {
    port.merge({}, JSON.parse('{"__proto__":{"polluted":1}}'), [field('__proto__.polluted', 'password')]);
    port.redact({}, [field('constructor.prototype.polluted', 'password')]);
    expect(({} as any).polluted).toBeUndefined();
  });
});
