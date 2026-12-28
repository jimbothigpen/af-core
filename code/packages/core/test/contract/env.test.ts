import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkLoginCsrfAndMediaType } from '../../src/auth/csrf.js';
import { createSessionManager } from '../../src/auth/session.js';
import { ENV_OLD_NAMES, getEnvOrFile, resetOldNameWarnings } from '../../src/config/env.js';
import { coreEnv, defineServiceEnv, envExample, readCoreEnv } from '../../src/contract/index.js';
import { createDbClient, resolveBackend } from '../../src/db/client.js';
import { resolveVersion } from '../../src/ops/version.js';

const dir = mkdtempSync(join(tmpdir(), 'af-env-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function secretFile(name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetOldNameWarnings();
});

const warnings = (): string[] => warn.mock.calls.map((call: unknown[]) => String(call[0]));

/** Every environment variable name written in the source of core and models. */
function namesInSource(): Set<string> {
  const names = new Set<string>();
  const roots = ['../../src', '../../../models/src'].map((p) => fileURLToPath(new URL(p, import.meta.url)));
  // Upper-case literals that are error codes or constants, not environment variables.
  const notEnv = new Set([
    'EAI_AGAIN',
    'ERR_STREAM_DESTROYED',
    'HTTP_ERROR',
    'INVALID_CONFIG',
    'INVALID_REQUEST',
    'INVALID_RESPONSE',
    'NETWORK_ERROR',
    'SQLITE_CONSTRAINT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'NAME_FILE',
    'WRITER_BALANCED',
    'AF_RSCH',
  ]);
  const patterns = [
    /['"`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"`]/g,
    /\b(?:getEnv\w*|requireEnvOrFile|requireValidSecretEnv|readCoreEnv)\(\s*['"]([A-Z0-9_]+)['"]/g,
    /\benv\??\.([A-Z][A-Z0-9_]+)\b/g,
    /\benv:\s*['"]([A-Z0-9_]+)['"]/g,
  ];
  for (const root of roots) {
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      const path = join(root, file).replace(/\\/g, '/');
      if (!/\.tsx?$/.test(path) || path.includes('/src/contract/') || path.endsWith('/config/env.ts')) continue;
      const code = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      for (const pattern of patterns) {
        for (const match of code.matchAll(pattern)) {
          const name = match[1]!;
          if (notEnv.has(name) || name.startsWith('DEFAULT_') || /^(MAX|MIN|RERANK|PUBLIC_ERROR)_/.test(name)) continue;
          names.add(name.replace(/(?<!_CA)_FILE$/, ''));
        }
      }
    }
  }
  return names;
}

describe('coreEnv', () => {
  const table: Record<string, { type: string; description: string; secret: boolean; declaredOnly?: boolean }> = coreEnv;

  it('lists every variable the source of core and models reads', () => {
    const source = namesInSource();
    expect(source.size).toBeGreaterThan(80);
    const known = new Set([...Object.keys(table), ...Object.values(ENV_OLD_NAMES).flat()]);
    expect([...source].filter((name) => !known.has(name)).sort()).toEqual([]);
  });

  it('lists nothing that the source does not read, unless it is declared for services', () => {
    const source = namesInSource();
    const unread = Object.keys(table).filter((name) => !source.has(name) && !table[name]!.declaredOnly);
    expect(unread).toEqual([]);
    const declared = Object.keys(table).filter((name) => table[name]!.declaredOnly);
    expect(declared.sort()).toEqual(['MCP_RATE_LIMIT_RPM', 'OIDC_USERNAME_CLAIM', 'PGVECTOR_DIMS']);
  });

  it('gives every entry a type and one line, and keeps clear-text admin passwords out', () => {
    for (const [name, spec] of Object.entries(table)) {
      expect(['string', 'int', 'bool'], name).toContain(spec.type);
      expect(spec.description, name).not.toMatch(/\n/);
      expect(spec.description.length, name).toBeGreaterThan(0);
    }
    expect(table).not.toHaveProperty('LOCAL_ADMIN_PASSWORD');
    expect(Object.values(ENV_OLD_NAMES).flat()).not.toContain('LOCAL_ADMIN_PASSWORD');
  });

  it('reads typed values with the default from the table', () => {
    expect(readCoreEnv('MCP_RATE_LIMIT_RPM', {})).toBe(120);
    expect(readCoreEnv('MCP_RATE_LIMIT_RPM', { MCP_RATE_LIMIT_RPM: '0' })).toBe(0);
    expect(readCoreEnv('OIDC_USERNAME_CLAIM', {})).toBe('preferred_username');
    expect(readCoreEnv('UI_ENABLED', { UI_ENABLED: 'off' })).toBe(false);
    expect(readCoreEnv('PGVECTOR_DIMS', {})).toBeUndefined();
    expect(() => readCoreEnv('PGVECTOR_DIMS', { PGVECTOR_DIMS: 'many' })).toThrow('PGVECTOR_DIMS');
  });
});

const OLD_NAMES: [string, string][] = [
  ['AUTH_SESSION_TTL_SECONDS', 'AUTH_SESSION_MAX_AGE_SECONDS'],
  ['DATABASE_SSL_MODE', 'DB_SSL'],
  ['OIDC_ISSUER_URL', 'OIDC_ISSUER'],
  ['NEXTAUTH_URL', 'PUBLIC_URL'],
  ['APP_VERSION', 'BUILD_VERSION'],
  ['NEXT_PUBLIC_VERSION', 'BUILD_VERSION'],
  ['COMMIT_SHA', 'GIT_COMMIT'],
  ['GIT_SHA', 'GIT_COMMIT'],
  ['APP_REVISION', 'GIT_COMMIT'],
  ['REDIS_SENTINEL_HOSTS', 'REDIS_SENTINELS'],
  ['REDIS_SENTINEL_NODES', 'REDIS_SENTINELS'],
  ['DATABASE_HOST', 'DB_HOST'],
  ['DATABASE_PORT', 'DB_PORT'],
  ['DATABASE_NAME', 'DB_NAME'],
  ['DATABASE_USER', 'DB_USER'],
  ['DATABASE_PASSWORD', 'DB_PASSWORD'],
  ['DATABASE_POOL_MAX', 'DB_POOL_MAX'],
];

describe('old names', () => {
  it.each(OLD_NAMES)('%s is read as %s, with one log line', (old, name) => {
    expect(getEnvOrFile(name, { [old]: 'value-1' })).toBe('value-1');
    expect(getEnvOrFile(name, { [old]: 'value-1' })).toBe('value-1');
    expect(warnings().filter((line) => line.includes(old))).toHaveLength(1);
    expect(warnings().join()).not.toContain('value-1');
    expect((coreEnv as Record<string, { oldNames?: readonly string[] }>)[name]!.oldNames).toContain(old);
  });

  it.each(OLD_NAMES)('%s loses against %s when both are set', (old, name) => {
    expect(getEnvOrFile(name, { [old]: 'old', [name]: 'new' })).toBe('new');
    expect(getEnvOrFile(name, { [old]: 'old', [`${name}_FILE`]: secretFile(name, 'filed\n') })).toBe('filed');
    expect(warnings()).toHaveLength(1);
  });

  it('works as _FILE and treats an empty core name as unset', () => {
    const path = secretFile('old-issuer', 'https://id.example.test\n');
    expect(getEnvOrFile('OIDC_ISSUER', { OIDC_ISSUER: '', OIDC_ISSUER_URL_FILE: path })).toBe('https://id.example.test');
  });

  it('leaves names without an old name alone', () => {
    expect(getEnvOrFile('constructor', Object.create(null) as NodeJS.ProcessEnv)).toBeUndefined();
    expect(getEnvOrFile('PUBLIC_URL', { PUBLIC_URL: '' })).toBe('');
  });

  it('applies to the session age, after the option of the caller', () => {
    const maxAge = (env: NodeJS.ProcessEnv, maxAgeSeconds?: number): string =>
      createSessionManager({ service: 'rsch', secret: 'k7Qv2mXr9LpZt4Nw8HbY3cJf6GsD1aEu', env, maxAgeSeconds })
        .create({ sub: 'user-1' })
        .setCookie.match(/Max-Age=(\d+)/)![1]!;
    expect(maxAge({})).toBe('604800');
    expect(maxAge({ AUTH_SESSION_MAX_AGE_SECONDS: '60' })).toBe('60');
    expect(maxAge({ AUTH_SESSION_TTL_SECONDS: '90' })).toBe('90');
    expect(maxAge({ AUTH_SESSION_MAX_AGE_SECONDS: '60' }, 30)).toBe('30');
    expect(() => maxAge({ AUTH_SESSION_MAX_AGE_SECONDS: '0' })).toThrow('AUTH_SESSION_MAX_AGE_SECONDS');
  });

  it('applies to the public URL of the login guard', () => {
    const request = new Request('http://internal:3000/api/auth/local', {
      method: 'POST',
      headers: { origin: 'https://app.example.test', 'content-type': 'application/json' },
    });
    vi.stubEnv('PUBLIC_URL', '');
    expect(checkLoginCsrfAndMediaType(request)).not.toBeNull();
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.test');
    expect(checkLoginCsrfAndMediaType(request)).toBeNull();
    vi.unstubAllEnvs();
  });

  it('applies to version, build and commit, and keeps the existing names first', () => {
    const at = (env: NodeJS.ProcessEnv) => resolveVersion({ env, packageJsonPath: join(dir, 'none.json') });
    expect(at({ APP_VERSION: '1.2.3', BUILD_TAG: 't7', APP_REVISION: 'abc' })).toEqual({ version: '1.2.3', build: 't7', commit: 'abc' });
    expect(
      at({ SERVICE_VERSION: '2.0.0', BUILD_VERSION: '1.2.3', BUILD_ID: '9', BUILD_TAG: 't7', GIT_COMMIT: 'def', GIT_SHA: 'abc' }),
    ).toEqual({ version: '2.0.0', build: '9', commit: 'def' });
  });
});

describe('database address parts', () => {
  const parts = {
    DATABASE_HOST: 'pg.example.test',
    DATABASE_PORT: '6543',
    DATABASE_NAME: 'app',
    DATABASE_USER: 'svc',
    DATABASE_PASSWORD: 'pw',
    DATABASE_POOL_MAX: '3',
  };

  async function poolOptions(env: NodeJS.ProcessEnv, options: Parameters<typeof createDbClient>[0] = {}) {
    const client = await createDbClient({ ...options, env });
    if (client.backend !== 'postgres') throw new Error('expected postgres');
    const found = client.pool.options;
    await client.close();
    return found;
  }

  it('builds the address when no URL is set', async () => {
    expect(await poolOptions(parts)).toMatchObject({ host: 'pg.example.test', port: 6543, database: 'app', user: 'svc', password: 'pw', max: 3 });
  });

  it.each([
    ['DATABASE_URL', { DATABASE_URL: 'postgres://u:p@db.example.test/app' }, {}],
    ['databaseUrl', {}, { databaseUrl: 'postgres://u:p@db.example.test/app' }],
  ])('ignores the parts when %s is set', async (_label, extra, options) => {
    const found = await poolOptions({ ...parts, ...extra }, options);
    expect(found.connectionString).toContain('db.example.test');
    expect(found.host).toBeUndefined();
  });

  it('treats an empty databaseUrl option as unset', async () => {
    expect((await poolOptions(parts, { databaseUrl: '' })).host).toBe('pg.example.test');
  });

  it('ignores the parts with DB_BACKEND=sqlite or the backend option', () => {
    expect(resolveBackend({ ...parts, DB_BACKEND: 'sqlite' })).toBe('sqlite');
    expect(resolveBackend(parts, { backend: 'sqlite' })).toBe('sqlite');
  });

  it('takes DATABASE_SSL_MODE, but never fails where 0.4.1 did not', async () => {
    const url = 'postgres://u:p@db.example.test/app';
    expect((await poolOptions({ DATABASE_URL: url, DATABASE_SSL_MODE: 'require' })).ssl).toEqual({ rejectUnauthorized: false });
    expect((await poolOptions({ DATABASE_URL: `${url}?sslmode=disable`, DATABASE_SSL_MODE: 'require' })).ssl).toBeUndefined();
    expect((await poolOptions({ DATABASE_URL: url, DATABASE_SSL_MODE: 'prefer' })).ssl).toBeUndefined();
    await expect(poolOptions({ DATABASE_URL: url, DB_SSL: 'prefer' })).rejects.toThrow('Invalid DB_SSL');
  });
});

describe('defineServiceEnv', () => {
  const table = {
    AF_XYZ_LIMIT: { type: 'int', default: 5, secret: false, description: 'Upper limit' },
    AF_XYZ_ON: { type: 'bool', default: false, secret: false, description: 'Switch' },
    AF_XYZ_TOKEN: { type: 'string', secret: true, description: 'Token | for the upstream' },
  } as const;

  it('gives typed values and defaults', () => {
    expect(defineServiceEnv('af-xyz', table, { env: {} }).values).toEqual({ AF_XYZ_LIMIT: 5, AF_XYZ_ON: false, AF_XYZ_TOKEN: undefined });
    expect(defineServiceEnv('af-xyz', table, { env: { AF_XYZ_LIMIT: '8', AF_XYZ_ON: '1' } }).values).toMatchObject({
      AF_XYZ_LIMIT: 8,
      AF_XYZ_ON: true,
    });
    expect(() => defineServiceEnv('af-xyz', table, { env: { AF_XYZ_LIMIT: 'x' } })).toThrow('AF_XYZ_LIMIT');
  });

  it('always reads NAME_FILE', () => {
    const env = { AF_XYZ_TOKEN_FILE: secretFile('token', 's3\n'), AF_XYZ_LIMIT_FILE: secretFile('limit', '9\n') };
    expect(defineServiceEnv('af-xyz', table, { env }).values).toMatchObject({ AF_XYZ_TOKEN: 's3', AF_XYZ_LIMIT: 9 });
    expect(warnings()).toEqual([]);
  });

  it.each(['LIMIT', 'AF_ABC_LIMIT', 'AF_XYZLIMIT', 'DATABASE_URL'])('refuses the name %s', (name) => {
    expect(() => defineServiceEnv('af-xyz', { [name]: table.AF_XYZ_LIMIT }, { env: {} })).toThrow('AF_XYZ_');
  });

  it('warns about unknown names of its own prefix, not about roles or names declared as known', () => {
    defineServiceEnv('af-xyz', table, {
      env: { AF_XYZ_LIMTI: '1', AF_XYZ_ROLE_ASSISTANT: 'm', AF_XYZ_OTHER: '1', AF_ABC_X: '1' },
      alsoKnown: ['AF_XYZ_OTHER'],
    });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('AF_XYZ_LIMTI');
  });
});

describe('defineServiceEnv old names', () => {
  const table = {
    AF_XYZ_URL: { type: 'string', secret: false, description: 'Address', oldNames: ['XYZ_URL', 'LEGACY_URL'] },
    AF_XYZ_LIMIT: { type: 'int', default: 5, secret: false, description: 'Upper limit', oldNames: ['XYZ_LIMIT'] },
    AF_XYZ_ON: { type: 'bool', default: false, secret: false, description: 'Switch', oldNames: ['XYZ_ON'] },
  } as const;
  const read = (env: NodeJS.ProcessEnv) => defineServiceEnv('af-xyz', table, { env }).values;

  it('reads an old name and writes one log line per process and name, without the value', () => {
    expect(read({ XYZ_URL: 'https://old.example' }).AF_XYZ_URL).toBe('https://old.example');
    expect(read({ XYZ_URL: 'https://old.example' }).AF_XYZ_URL).toBe('https://old.example');
    expect(warnings()).toEqual(['[env] XYZ_URL is an old name; use AF_XYZ_URL']);
  });

  it('reads an old name as a file', () => {
    expect(read({ XYZ_URL_FILE: secretFile('old-url', 'from-file\n') }).AF_XYZ_URL).toBe('from-file');
    expect(warnings()).toEqual(['[env] XYZ_URL is an old name; use AF_XYZ_URL']);
  });

  it('lets the new name win', () => {
    expect(read({ AF_XYZ_URL: 'new', XYZ_URL: 'old' }).AF_XYZ_URL).toBe('new');
    expect(warnings()).toEqual(['[env] XYZ_URL is ignored because AF_XYZ_URL is set']);
  });

  it('takes two old names in their order', () => {
    expect(read({ LEGACY_URL: 'second', XYZ_URL: 'first' }).AF_XYZ_URL).toBe('first');
    expect(warnings()).toEqual([
      '[env] XYZ_URL is an old name; use AF_XYZ_URL',
      '[env] LEGACY_URL is ignored because XYZ_URL is set',
    ]);
    expect(read({ LEGACY_URL: 'second' }).AF_XYZ_URL).toBe('second');
  });

  it('converts int and bool found under an old name', () => {
    expect(read({ XYZ_LIMIT: '8', XYZ_ON: 'yes' })).toMatchObject({ AF_XYZ_LIMIT: 8, AF_XYZ_ON: true });
    expect(read({ XYZ_LIMIT_FILE: secretFile('old-limit', '9\n') }).AF_XYZ_LIMIT).toBe(9);
  });

  it.each([
    ['XYZ_LIMIT', 'Invalid integer for XYZ_LIMIT: expected a whole number'],
    ['XYZ_ON', 'Invalid boolean for XYZ_ON: expected 1/0, true/false, yes/no or on/off'],
  ])('names the old name %s when its value is unreadable', (name, message) => {
    expect(() => read({ [name]: 'sesame' })).toThrow(new Error(message));
  });

  it('does not report an old name with the service prefix as unknown', () => {
    const renamed = { AF_XYZ_LIMIT: { ...table.AF_XYZ_LIMIT, oldNames: ['AF_XYZ_MAX'] } };
    const unknown: string[] = [];
    const warnUnknown = (message: string) => unknown.push(message);
    defineServiceEnv('af-xyz', renamed, { env: { AF_XYZ_MAX: '3' }, warn: warnUnknown });
    defineServiceEnv('af-xyz', renamed, { env: { AF_XYZ_MAX_FILE: secretFile('max', '3') }, warn: warnUnknown });
    expect(unknown).toEqual([]);
  });

  it('leaves the shared list of core unchanged', () => {
    const before = structuredClone(ENV_OLD_NAMES);
    read({ XYZ_URL: 'x' });
    expect(ENV_OLD_NAMES).toEqual(before);
  });
});

describe('envExample', () => {
  const service = defineServiceEnv(
    'af-xyz',
    {
      AF_XYZ_LIMIT: { type: 'int', default: 5, secret: false, description: 'Upper limit' },
      AF_XYZ_TOKEN: { type: 'string', default: 'never-printed', secret: true, description: 'Token | upstream' },
    },
    { env: {} },
  );

  it('writes .env.example and the README table from both tables', () => {
    const { dotenv, markdown } = envExample(service, { core: ['PUBLIC_URL', 'MCP_RATE_LIMIT_RPM'] });
    expect(dotenv).toBe(
      [
        '# Upper limit',
        '# AF_XYZ_LIMIT=5',
        '',
        '# Token | upstream (secret; AF_XYZ_TOKEN_FILE reads it from a file)',
        '# AF_XYZ_TOKEN=',
        '',
        `# ${coreEnv.PUBLIC_URL.description}`,
        '# PUBLIC_URL=',
        '',
        `# ${coreEnv.MCP_RATE_LIMIT_RPM.description}`,
        '# MCP_RATE_LIMIT_RPM=120',
        '',
      ].join('\n'),
    );
    expect(markdown.split('\n').slice(0, 4)).toEqual([
      '| Name | Type | Default | Secret | What it does | Old names |',
      '| --- | --- | --- | --- | --- | --- |',
      '| `AF_XYZ_LIMIT` | int | `5` | no | Upper limit |  |',
      '| `AF_XYZ_TOKEN` | string |  | yes | Token \\| upstream |  |',
    ]);
    expect(markdown).toContain('`NEXTAUTH_URL`');
    expect(markdown).not.toContain('never-printed');
  });

  it('includes every core setting by default', () => {
    const { markdown } = envExample();
    for (const name of Object.keys(coreEnv)) expect(markdown).toContain(`| \`${name}\` |`);
  });
});
