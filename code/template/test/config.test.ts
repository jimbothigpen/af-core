import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadServiceConfig } from '../src/lib/config';

const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('loadServiceConfig', () => {
  it('resolves DATABASE_URL from DATABASE_URL_FILE and does not expose databaseUrlFile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-template-config-'));
    dirs.push(dir);
    const file = join(dir, 'database-url');
    writeFileSync(file, 'postgres://app:secret@db.example.test:5432/app\n');

    vi.stubEnv('DATABASE_URL', 'postgres://inline:inline@inline.example.test:5432/inline');
    vi.stubEnv('DATABASE_URL_FILE', file);

    const config = loadServiceConfig();
    expect(config.databaseUrl).toBe('postgres://app:secret@db.example.test:5432/app');
    expect(config.dbBackend).toBe('postgres');
    expect('databaseUrlFile' in config).toBe(false);
  });

  it('falls back to an inline DATABASE_URL when no file is configured', () => {
    vi.stubEnv('DATABASE_URL_FILE', '');
    vi.stubEnv('DATABASE_URL', 'postgres://inline:inline@inline.example.test:5432/inline');
    expect(loadServiceConfig().databaseUrl).toBe('postgres://inline:inline@inline.example.test:5432/inline');
  });

  it.each([
    ['postgres', 'postgres'],
    ['postgresql', 'postgres'],
    ['pg', 'postgres'],
    ['sqlite', 'sqlite'],
  ] as const)('accepts DB_BACKEND=%s as %s', (raw, expected) => {
    vi.stubEnv('DB_BACKEND', raw);
    expect(loadServiceConfig().dbBackend).toBe(expected);
  });

  it('infers dbBackend from DATABASE_URL when DB_BACKEND is unset or empty', () => {
    vi.stubEnv('DATABASE_URL', '');
    expect(loadServiceConfig().dbBackend).toBe('sqlite');

    vi.stubEnv('DB_BACKEND', '');
    expect(loadServiceConfig().dbBackend).toBe('sqlite');

    vi.stubEnv('DATABASE_URL', 'postgres://app:secret@db.example.test:5432/app');
    expect(loadServiceConfig().dbBackend).toBe('postgres');
  });

  it('throws and names the value when DB_BACKEND is misspelt', () => {
    vi.stubEnv('DB_BACKEND', 'postgre');
    expect(() => loadServiceConfig()).toThrow(/postgre/);
  });
});