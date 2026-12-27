import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  getEnvBool,
  getEnvBoolStrict,
  getEnvInt,
  getEnvIntStrict,
  getEnvOrFile,
  requireEnvOrFile,
} from '../../src/config/env.js';

const dir = mkdtempSync(join(tmpdir(), 'af-core-env-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function secretFile(name: string, contents: string): string {
  const path = join(dir, name);
  writeFileSync(path, contents, 'utf8');
  return path;
}

describe('getEnvOrFile', () => {
  it('reads an inline value', () => {
    expect(getEnvOrFile('FOO', { FOO: 'bar' })).toBe('bar');
  });

  it('returns undefined when unset', () => {
    expect(getEnvOrFile('FOO', {})).toBeUndefined();
  });

  it('prefers <NAME>_FILE over the inline value', () => {
    const path = secretFile('preferred.txt', 'from-file\n');
    expect(getEnvOrFile('FOO', { FOO: 'inline', FOO_FILE: path })).toBe('from-file');
  });

  it('trims trailing newlines (LF and CRLF) from file contents', () => {
    const path = secretFile('trailing.txt', 'value\r\n\n');
    expect(getEnvOrFile('FOO', { FOO_FILE: path })).toBe('value');
  });

  it('trims trailing newlines from inline values', () => {
    expect(getEnvOrFile('FOO', { FOO: 'inline\n' })).toBe('inline');
  });

  it('preserves internal whitespace and leading spaces', () => {
    const path = secretFile('spaces.txt', '  a b \n');
    expect(getEnvOrFile('FOO', { FOO_FILE: path })).toBe('  a b ');
  });

  it('falls back to inline when <NAME>_FILE is an empty string', () => {
    expect(getEnvOrFile('FOO', { FOO: 'inline', FOO_FILE: '' })).toBe('inline');
  });

  it('redacts the path and OS error when a secret file cannot be read', () => {
    const secretPath = join(dir, 'secret-path-must-not-leak');
    let thrown: unknown;
    try {
      getEnvOrFile('FOO', { FOO_FILE: secretPath });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toBe('Failed to read FOO_FILE');
    expect(error.message).not.toContain(secretPath);
    expect(error.message).not.toMatch(/ENOENT|no such file/i);
    expect(String(error.cause ?? '')).not.toContain(secretPath);
    expect(String(error.cause ?? '')).not.toMatch(/ENOENT|no such file/i);
  });
});

describe('getEnvBool', () => {
  it.each(['1', 'true', 'TRUE', 'yes', 'on', ' On '])('parses truthy %s', (value) => {
    expect(getEnvBool('FLAG', false, { FLAG: value })).toBe(true);
  });

  it.each(['0', 'false', 'no', 'off'])('parses falsy %s', (value) => {
    expect(getEnvBool('FLAG', true, { FLAG: value })).toBe(false);
  });

  it('returns the fallback when unset or empty', () => {
    expect(getEnvBool('FLAG', true, {})).toBe(true);
    expect(getEnvBool('FLAG', true, { FLAG: '' })).toBe(true);
  });

  it.each(['disabled', 'maybe'])('rejects %j without exposing the value', (value) => {
    expect(() => getEnvBool('LOCAL_LOGIN_ENABLED', true, { LOCAL_LOGIN_ENABLED: value })).toThrow(
      'Invalid boolean for LOCAL_LOGIN_ENABLED: expected 1/0, true/false, yes/no or on/off',
    );
  });

  it('rejects an invalid secret file value', () => {
    const path = secretFile('invalid-flag.txt', 'disabled\n');
    expect(() => getEnvBool('LOCAL_LOGIN_ENABLED', true, { LOCAL_LOGIN_ENABLED_FILE: path })).toThrow(
      /LOCAL_LOGIN_ENABLED.*expected/,
    );
  });

  it('honours the secret file', () => {
    const path = secretFile('flag.txt', 'true\n');
    expect(getEnvBool('FLAG', false, { FLAG: 'false', FLAG_FILE: path })).toBe(true);
  });
});

describe('getEnvInt', () => {
  it('parses integers', () => {
    expect(getEnvInt('N', 1, { N: '42' })).toBe(42);
    expect(getEnvInt('N', 1, { N: ' -7 ' })).toBe(-7);
  });

  it.each(['0', '-1', '+5', ' 42 '])('parses whole number %j', (value) => {
    expect(getEnvInt('N', 1, { N: value })).toBe(Number(value));
  });

  it('returns the fallback for unset or empty values', () => {
    expect(getEnvInt('N', 5, {})).toBe(5);
    expect(getEnvInt('N', 5, { N: '' })).toBe(5);
    expect(getEnvInt('N', 5, { N: '  ' })).toBe(5);
    expect(getEnvBool('N', true, { N: '  ' })).toBe(true);
  });

  it.each([
    ['DB_STATEMENT_TIMEOUT_MS', '30s'],
    ['DB_POOL_MAX', '5O'],
    ['N', 'abc'],
    ['N', '1.5'],
    ['N', '1e3'],
    ['N', '0x10'],
    ['N', 'Infinity'],
    ['N', '9'.repeat(400)],
  ])('rejects invalid %s without exposing the value', (name, value) => {
    expect(() => getEnvInt(name, 5, { [name]: value })).toThrow(
      `Invalid integer for ${name}: expected a whole number`,
    );
  });

  it('rejects an invalid secret file value', () => {
    const path = secretFile('invalid-int.txt', '30s\n');
    expect(() => getEnvInt('DB_STATEMENT_TIMEOUT_MS', 0, { DB_STATEMENT_TIMEOUT_MS_FILE: path })).toThrow(
      /DB_STATEMENT_TIMEOUT_MS.*expected a whole number/,
    );
  });

  it('honours the secret file', () => {
    const path = secretFile('int.txt', '3000\n');
    expect(getEnvInt('PORT', 80, { PORT: '80', PORT_FILE: path })).toBe(3000);
  });
});

describe('getEnvIntStrict', () => {
  it('parses digits inside the bounds', () => {
    expect(getEnvIntStrict('N', { fallback: 1, min: 0, max: 10 }, { N: '4' })).toBe(4);
    expect(getEnvIntStrict('N', { fallback: 1, min: 0, max: 100 }, { N: ' 42 ' })).toBe(42);
    expect(getEnvIntStrict('N', { fallback: 1, min: 0, max: 10 }, { N: '0' })).toBe(0);
    expect(getEnvIntStrict('N', { fallback: 1, min: 0, max: 10 }, { N: '10' })).toBe(10);
  });

  it('returns the fallback when unset', () => {
    expect(getEnvIntStrict('N', { fallback: 5, min: 0, max: 10 }, {})).toBe(5);
  });

  it.each(['12abc', '-1', '', 'maybe', '1.5', '+5', '  '])('throws naming the setting for %j', (value) => {
    expect(() => getEnvIntStrict('MY_SETTING', { fallback: 5, min: 0, max: 100 }, { MY_SETTING: value })).toThrow(/MY_SETTING/);
  });

  it('throws outside the bounds and names the setting', () => {
    expect(() => getEnvIntStrict('MY_SETTING', { fallback: 5, min: 1, max: 10 }, { MY_SETTING: '0' })).toThrow(/MY_SETTING/);
    expect(() => getEnvIntStrict('MY_SETTING', { fallback: 5, min: 1, max: 10 }, { MY_SETTING: '11' })).toThrow(/MY_SETTING/);
  });

  it('throws for values that are not safe integers', () => {
    expect(() =>
      getEnvIntStrict('MY_SETTING', { fallback: 5, min: 0, max: Number.MAX_SAFE_INTEGER }, { MY_SETTING: '9007199254740993' }),
    ).toThrow(/MY_SETTING/);
  });

  it('honours the secret file and rejects an invalid file value', () => {
    const good = secretFile('strict-int.txt', '3000\n');
    expect(getEnvIntStrict('PORT', { fallback: 80, min: 1, max: 65535 }, { PORT: '80', PORT_FILE: good })).toBe(3000);
    const bad = secretFile('strict-int-bad.txt', '12abc\n');
    expect(() => getEnvIntStrict('PORT', { fallback: 80, min: 1, max: 65535 }, { PORT_FILE: bad })).toThrow(/PORT/);
  });
});

describe('getEnvBoolStrict', () => {
  it.each(['1', 'true', 'TRUE', 'yes', 'on', ' On '])('parses truthy %s', (value) => {
    expect(getEnvBoolStrict('FLAG', { fallback: false }, { FLAG: value })).toBe(true);
  });

  it.each(['0', 'false', 'no', 'off'])('parses falsy %s', (value) => {
    expect(getEnvBoolStrict('FLAG', { fallback: true }, { FLAG: value })).toBe(false);
  });

  it('returns the fallback when unset', () => {
    expect(getEnvBoolStrict('FLAG', { fallback: true }, {})).toBe(true);
    expect(getEnvBoolStrict('FLAG', { fallback: false }, {})).toBe(false);
  });

  it.each(['maybe', '', '2', 'y', 'n', '  '])('throws naming the setting for %j', (value) => {
    expect(() => getEnvBoolStrict('MY_FLAG', { fallback: false }, { MY_FLAG: value })).toThrow(/MY_FLAG/);
  });

  it('honours the secret file and rejects an invalid file value', () => {
    const good = secretFile('strict-bool.txt', 'off\n');
    expect(getEnvBoolStrict('FLAG', { fallback: false }, { FLAG: 'on', FLAG_FILE: good })).toBe(false);
    const bad = secretFile('strict-bool-bad.txt', 'maybe\n');
    expect(() => getEnvBoolStrict('FLAG', { fallback: false }, { FLAG_FILE: bad })).toThrow(/FLAG/);
  });
});

describe('requireEnvOrFile', () => {
  it('returns the value when present', () => {
    expect(requireEnvOrFile('FOO', { FOO: 'bar' })).toBe('bar');
  });

  it('throws when missing or empty', () => {
    expect(() => requireEnvOrFile('FOO', {})).toThrow(/FOO/);
    expect(() => requireEnvOrFile('FOO', { FOO: '' })).toThrow(/FOO/);
  });
});
