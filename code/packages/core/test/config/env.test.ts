import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { getEnvBool, getEnvInt, getEnvOrFile, requireEnvOrFile } from '../../src/config/env.js';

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

  it('returns the fallback when unset or unrecognized', () => {
    expect(getEnvBool('FLAG', true, {})).toBe(true);
    expect(getEnvBool('FLAG', false, { FLAG: 'maybe' })).toBe(false);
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

  it('returns the fallback for unset/invalid values', () => {
    expect(getEnvInt('N', 5, {})).toBe(5);
    expect(getEnvInt('N', 5, { N: 'abc' })).toBe(5);
    expect(getEnvInt('N', 5, { N: '' })).toBe(5);
  });

  it('honours the secret file', () => {
    const path = secretFile('int.txt', '3000\n');
    expect(getEnvInt('PORT', 80, { PORT: '80', PORT_FILE: path })).toBe(3000);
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
