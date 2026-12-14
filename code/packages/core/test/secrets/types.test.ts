import { describe, expect, it } from 'vitest';
import {
  BAO_REF_PREFIX,
  SecretStoreError,
  isBaoRef,
  parseBaoRef,
  parseRelativeSecretPath,
} from '../../src/secrets/index.js';

describe('SecretStoreError and opaque bao: refs', () => {
  it('constructs SecretStoreError with code, status, and cause', () => {
    const cause = new Error('underlying');
    const err = new SecretStoreError('auth_failed', 'auth failed', { status: 403, cause });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('SecretStoreError');
    expect(err.code).toBe('auth_failed');
    expect(err.status).toBe(403);
    expect(err.cause).toBe(cause);
  });

  it('detects bao: prefixes with isBaoRef', () => {
    expect(BAO_REF_PREFIX).toBe('bao:');
    expect(isBaoRef('bao:secret/app/db')).toBe(true);
    expect(isBaoRef('enc:v1:abc:def:ghi')).toBe(false);
    expect(isBaoRef('plain')).toBe(false);
    expect(isBaoRef(null)).toBe(false);
    expect(isBaoRef(123)).toBe(false);
  });

  it('parses valid bao:<mount>/<path>[#<field>] references', () => {
    expect(parseBaoRef('bao:secret/api-key')).toEqual({
      mount: 'secret',
      path: 'api-key',
    });
    expect(parseBaoRef('bao:kv-v2/apps/core/db#password')).toEqual({
      mount: 'kv-v2',
      path: 'apps/core/db',
      field: 'password',
    });
    expect(parseBaoRef('bao:secret/service/config#db.password')).toEqual({
      mount: 'secret',
      path: 'service/config',
      field: 'db.password',
    });
  });

  it('rejects malformed, traversal, and query-injected bao: references', () => {
    const invalidRefs = [
      'secret/foo',
      'bao:',
      'bao:secret',
      'bao:secret/',
      'bao:/secret/foo',
      'bao:secret//foo',
      'bao:secret/foo/',
      'bao:secret/foo#',
      'bao:secret/foo#a#b',
      'bao:#field',
      'bao:secret/../sys/health',
      'bao:secret/./foo',
      'bao:../secret/foo',
      'bao:secret/%2e%2e/sys',
      'bao:secret/a%2fb',
      'bao:secret/%zz',
      'bao:secret\\foo',
      'bao:secret/foo?list=true',
      'bao:secret/foo&bar=1',
      'bao:secret/foo\nbar',
      'bao:secret/foo\u0000bar',
    ];

    for (const ref of invalidRefs) {
      expect(() => parseBaoRef(ref), `expected ${JSON.stringify(ref)} to fail`).toThrow(
        SecretStoreError,
      );
      try {
        parseBaoRef(ref);
      } catch (err) {
        expect((err as SecretStoreError).code).toBe('invalid_ref');
      }
    }
  });

  it('validates relative secret paths safely', () => {
    expect(parseRelativeSecretPath('apps/api/token')).toEqual(['apps', 'api', 'token']);
    expect(parseRelativeSecretPath('', { allowEmpty: true })).toEqual([]);
    expect(parseRelativeSecretPath('apps/', { allowTrailingSlash: true })).toEqual(['apps']);

    expect(() => parseRelativeSecretPath('')).toThrow(SecretStoreError);
    expect(() => parseRelativeSecretPath('../etc/passwd')).toThrow(SecretStoreError);
    expect(() => parseRelativeSecretPath('apps//token')).toThrow(SecretStoreError);
    expect(() => parseRelativeSecretPath('apps/token?raw=1')).toThrow(SecretStoreError);
  });
});
