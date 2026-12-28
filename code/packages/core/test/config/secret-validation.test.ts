import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  MIN_ENCRYPTION_KEY_CHARS,
  MIN_SECRET_CHARS,
  SecretValidationError,
  assertSecrets,
  isPlaceholderSecret,
  requireValidSecretEnv,
  validateSecret,
} from '../../src/config/index.js';

const dir = mkdtempSync(join(tmpdir(), 'af-core-secret-validation-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('assertSecrets', () => {
  const production = { NODE_ENV: 'production' };
  const valid = 'a'.repeat(32);

  it.each([undefined, '', '  \t\n'])('rejects missing or blank required values: %j', (value) => {
    expect(() => assertSecrets([{ name: 'SESSION_KEY', value }], { env: production }))
      .toThrow(/SESSION_KEY.*required/);
  });

  it('defaults to 32 characters without changing legacy validation', () => {
    expect(() => assertSecrets([{ name: 'SESSION_KEY', value: 'a'.repeat(31) }], { env: production }))
      .toThrow(/SESSION_KEY.*32/);
    expect(assertSecrets([{ name: 'SESSION_KEY', value: valid }], { env: production })).toBeUndefined();
    expect(validateSecret('a'.repeat(16))).toEqual({ valid: true });
    expect(assertSecrets([{ name: 'SESSION_KEY', value: 'a'.repeat(16), minLength: 16 }], { env: production }))
      .toBeUndefined();
  });

  it.each(['changeme', 'placeholder-long-development-secret', 'af-core-development-key-do-not-use-in-production'])
    ('rejects core placeholders without exposing values: %j', (value) => {
      try {
        assertSecrets([{ name: 'SESSION_KEY', value }], { env: production });
        expect.unreachable('should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(SecretValidationError);
        expect((error as Error).message).toContain('SESSION_KEY');
        expect((error as Error).message).not.toContain(value);
      }
    });

  it('skips only missing or blank optional values', () => {
    for (const value of [undefined, '', ' \t']) {
      expect(assertSecrets([{ name: 'OPTIONAL_KEY', value, optional: true }], { env: production }))
        .toBeUndefined();
    }
    for (const value of ['short', 'changeme']) {
      expect(() => assertSecrets([{ name: 'OPTIONAL_KEY', value, optional: true }], { env: production }))
        .toThrow(/OPTIONAL_KEY/);
    }
  });

  it('adds case-insensitive prefixes and substrings to core placeholders', () => {
    const extraPlaceholders = { prefixes: [' Service-Dev-'], contains: [' DEMO-ONLY '] } as const;
    for (const value of ['service-dev-' + valid, valid + '-demo-only-' + valid, 'changeme']) {
      expect(() => assertSecrets([{ name: 'SESSION_KEY', value }], { env: production, extraPlaceholders }))
        .toThrow(/SESSION_KEY.*placeholder/);
    }
    expect(assertSecrets([{ name: 'SESSION_KEY', value: valid + '-service-dev-' }], { env: production, extraPlaceholders }))
      .toBeUndefined();
  });

  it.each([
    'my-change-me-secret-1234567890abcdef',
    'PLEASE-CHANGEME-NOW-1234567890abcdef',
    'please-replace-me-with-a-real-secret',
  ])('rejects secrets that contain a placeholder fragment without exposing values: %j', (value) => {
    try {
      assertSecrets([{ name: 'SESSION_KEY', value }], { env: production });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(SecretValidationError);
      expect((error as Error).message).toContain('SESSION_KEY');
      expect((error as Error).message).not.toContain(value);
    }
  });

  it.each([{}, { NODE_ENV: 'development' }, { NODE_ENV: 'test' }])('warns outside production: %j', (env) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const value = 'private-short-value';
      expect(assertSecrets([
        { name: 'SESSION_KEY', value },
        { name: 'OTHER_KEY', value: undefined },
      ], { env })).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.flat().join(' ')).toContain('SESSION_KEY');
      expect(warn.mock.calls.flat().join(' ')).toContain('OTHER_KEY');
      expect(warn.mock.calls.flat().join(' ')).not.toContain(value);
    } finally {
      warn.mockRestore();
    }
  });

  it('supports explicit mode and SECRET_CHECK_MODE takes precedence', () => {
    const secrets = [{ name: 'SESSION_KEY', value: 'short' }];
    expect(() => assertSecrets(secrets, { env: {}, mode: 'enforce' })).toThrow(/SESSION_KEY/);
    expect(() => assertSecrets(secrets, { env: { SECRET_CHECK_MODE: 'enforce' }, mode: 'warn' }))
      .toThrow(/SESSION_KEY/);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      assertSecrets(secrets, { env: production, mode: 'warn' });
      assertSecrets(secrets, { env: { ...production, SECRET_CHECK_MODE: 'warn' }, mode: 'enforce' });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('defaults env to process.env', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SECRET_CHECK_MODE', 'enforce');
    try {
      expect(() => assertSecrets([{ name: 'SESSION_KEY', value: undefined }])).toThrow(/SESSION_KEY/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('MIN_SECRET_CHARS', () => {
  it('matches MIN_ENCRYPTION_KEY_CHARS', () => {
    expect(MIN_SECRET_CHARS).toBe(16);
    expect(MIN_ENCRYPTION_KEY_CHARS).toBe(MIN_SECRET_CHARS);
  });
});

describe('isPlaceholderSecret', () => {
  it.each([
    'changeme',
    'change-me',
    'change_me',
    'placeholder',
    'replace-me',
    'replace_me',
    'your-secret-here',
    'your_secret_here',
    'secret',
    'default',
    'example',
    'dev-secret',
    'test-secret',
    'dummy',
    'af-core-development-key-do-not-use-in-production',
  ])('detects common placeholder %j', (value) => {
    expect(isPlaceholderSecret(value)).toBe(true);
  });

  it.each([
    'CHANGEME',
    '  Your-Secret-Here  ',
    'Placeholder',
    'DEV-SECRET',
    'AF-CORE-DEVELOPMENT-KEY-DO-NOT-USE-IN-PRODUCTION',
  ])('matches case-insensitively and ignores outer whitespace: %j', (value) => {
    expect(isPlaceholderSecret(value)).toBe(true);
  });

  it.each([
    'your-jwt-secret-here',
    'insert_api_key_here',
    'replace-with-your-secret',
    'changeme-in-production',
    'placeholder_token',
    '<your-secret-here>',
    '${APP_ENCRYPTION_KEY}',
  ])('detects placeholder pattern %j', (value) => {
    expect(isPlaceholderSecret(value)).toBe(true);
  });

  it.each(['change-me', 'changeme', 'change_me', 'replace-me', 'replace_me', 'replaceme', 'placeholder'])
    ('detects a secret that only contains the placeholder fragment %j', (fragment) => {
      expect(isPlaceholderSecret(`my-${fragment}-value-1234567890`)).toBe(true);
      expect(isPlaceholderSecret(`MY-${fragment.toUpperCase()}-VALUE-1234567890`)).toBe(true);
    });

  it('refuses none of 100,000 random 32-character base64 or hex secrets', () => {
    let state = 0x9e3779b9;
    const next = () => {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state;
    };
    for (const alphabet of [
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',
      '0123456789abcdef',
    ]) {
      for (let i = 0; i < 50_000; i += 1) {
        let candidate = '';
        for (let j = 0; j < 32; j += 1) candidate += alphabet[next() % alphabet.length];
        expect(isPlaceholderSecret(candidate)).toBe(false);
      }
    }
  });

  it('supports extraPlaceholders case-insensitively', () => {
    expect(isPlaceholderSecret('my-custom-dev-token', ['My-Custom-Dev-Token'])).toBe(true);
    expect(isPlaceholderSecret('my-custom-dev-token')).toBe(false);
  });

  it('returns false for empty or whitespace-only values', () => {
    expect(isPlaceholderSecret('')).toBe(false);
    expect(isPlaceholderSecret('   \t\n ')).toBe(false);
  });

  it.each([
    'correct-horse-battery-staple',
    'a'.repeat(64),
    '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'tok-live-9876543210abcdef',
  ])('returns false for real secret %j', (value) => {
    expect(isPlaceholderSecret(value)).toBe(false);
  });
});

describe('validateSecret', () => {
  it('accepts a secret at or above MIN_SECRET_CHARS', () => {
    expect(validateSecret('a'.repeat(MIN_SECRET_CHARS))).toEqual({ valid: true });
    expect(validateSecret('correct-horse-battery-staple')).toEqual({ valid: true });
  });

  it('rejects undefined, empty, and whitespace-only values', () => {
    for (const input of [undefined, '', '   ', '\t\n']) {
      const result = validateSecret(input, { name: 'JWT_SECRET' });
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.reason).toBe('empty');
        expect(result.message).toContain('JWT_SECRET');
      }
    }
  });

  it('rejects secrets shorter than the minimum length', () => {
    const result = validateSecret('x'.repeat(MIN_SECRET_CHARS - 1), { name: 'API_KEY' });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe('too_short');
      expect(result.message).toContain('API_KEY');
      expect(result.message).toContain(`${MIN_SECRET_CHARS}`);
    }
  });

  it('respects a custom minLength', () => {
    expect(validateSecret('0123456789', { minLength: 10 })).toEqual({ valid: true });
    const result = validateSecret('012345678', { minLength: 10 });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe('too_short');
      expect(result.message).toContain('10');
    }
  });

  it('rejects placeholder values as placeholder even when shorter than minLength', () => {
    const result = validateSecret('changeme', { name: 'ADMIN_SECRET' });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe('placeholder');
      expect(result.message).toContain('ADMIN_SECRET');
    }
  });

  it('rejects long placeholder values', () => {
    const result = validateSecret('af-core-development-key-do-not-use-in-production');
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe('placeholder');
    }
  });
});

describe('requireValidSecretEnv', () => {
  it('returns a valid inline secret', () => {
    const secret = 'super-secure-production-secret-value';
    expect(requireValidSecretEnv('MY_SECRET', { env: { MY_SECRET: secret } })).toBe(secret);
  });

  it('reads and validates a secret from <NAME>_FILE', () => {
    const file = join(dir, 'secret.txt');
    writeFileSync(file, 'file-based-production-secret-123\n', 'utf8');
    expect(requireValidSecretEnv('MY_SECRET', { env: { MY_SECRET_FILE: file } })).toBe(
      'file-based-production-secret-123',
    );
  });

  it('throws SecretValidationError with reason empty when missing or whitespace', () => {
    expect(() => requireValidSecretEnv('MY_SECRET', { env: {} })).toThrow(SecretValidationError);
    try {
      requireValidSecretEnv('MY_SECRET', { env: { MY_SECRET: '   ' } });
    } catch (error) {
      expect(error).toBeInstanceOf(SecretValidationError);
      expect((error as SecretValidationError).reason).toBe('empty');
      expect((error as SecretValidationError).message).toContain('MY_SECRET_FILE');
    }
  });

  it('throws SecretValidationError with reason placeholder for placeholder values', () => {
    for (const candidate of ['Your-Secret-Here', 'Change-Me-Please-123']) {
      try {
        requireValidSecretEnv('MY_SECRET', { env: { MY_SECRET: candidate } });
        expect.unreachable('should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(SecretValidationError);
        expect((error as SecretValidationError).reason).toBe('placeholder');
      }
    }
  });

  it('throws SecretValidationError with reason too_short for short values', () => {
    try {
      requireValidSecretEnv('MY_SECRET', { env: { MY_SECRET: 'too-short' }, label: 'Custom Secret' });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(SecretValidationError);
      expect((error as SecretValidationError).reason).toBe('too_short');
      expect((error as SecretValidationError).message).toContain('Custom Secret');
    }
  });

  it('assertSecrets ignores blank extraPlaceholders, validates SECRET_CHECK_MODE case-insensitively, and reports all invalid secrets', () => {
    const validSecret = 'x'.repeat(40);
    expect(() =>
      assertSecrets([{ name: 'GOOD_KEY', value: validSecret }], {
        mode: 'enforce',
        extraPlaceholders: { prefixes: [''], contains: ['   '] },
      }),
    ).not.toThrow();

    expect(() =>
      assertSecrets([{ name: 'SHORT_KEY', value: 'abc' }], {
        env: { NODE_ENV: 'development', SECRET_CHECK_MODE: 'Enforce' },
      }),
    ).toThrow(SecretValidationError);

    expect(() =>
      assertSecrets([{ name: 'GOOD_KEY', value: validSecret }], {
        env: { SECRET_CHECK_MODE: 'enforced' },
      }),
    ).toThrow(/SECRET_CHECK_MODE.*enforce.*warn/i);

    let multiError: unknown;
    try {
      assertSecrets(
        [
          { name: 'FIRST_SECRET', value: 'secret-val-1' },
          { name: 'SECOND_SECRET', value: '   ' },
        ],
        { mode: 'enforce' },
      );
    } catch (error) {
      multiError = error;
    }
    expect(multiError).toBeInstanceOf(SecretValidationError);
    expect((multiError as SecretValidationError).reason).toBe('too_short');
    expect((multiError as SecretValidationError).message).toContain('FIRST_SECRET');
    expect((multiError as SecretValidationError).message).toContain('SECOND_SECRET');
    expect((multiError as SecretValidationError).message).not.toContain('secret-val-1');
  });
});
