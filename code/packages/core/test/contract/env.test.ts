import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkLoginCsrfAndMediaType } from '../../src/auth/csrf.js';
import { createSessionManager } from '../../src/auth/session.js';
import * as configExports from '../../src/config/index.js';
import * as envModule from '../../src/config/env.js';
import { getEnvOrFile } from '../../src/config/env.js';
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
    'SQLITE_BUSY',
    'SQLITE_CONSTRAINT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'NAME_FILE',
    'WRITER_BALANCED',
    'AF_RSCH',
    'ROLE_AGENT',
    'ROLE_USER',
    'TASK_STATE_AUTH_REQUIRED',
    'TASK_STATE_CANCELED',
    'TASK_STATE_COMPLETED',
    'TASK_STATE_FAILED',
    'TASK_STATE_INPUT_REQUIRED',
    'TASK_STATE_REJECTED',
    'TASK_STATE_SUBMITTED',
    'TASK_STATE_WORKING',
    'RUN_ERROR',
    'RUN_FINISHED',
    'RUN_STARTED',
    'TEXT_MESSAGE_CONTENT',
    'TEXT_MESSAGE_END',
    'TEXT_MESSAGE_START',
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
    const known = new Set(Object.keys(table));
    expect([...source].filter((name) => !known.has(name)).sort()).toEqual([]);
  });

  it('lists nothing that the source does not read, unless it is declared for services', () => {
    const source = namesInSource();
    const unread = Object.keys(table).filter((name) => !source.has(name) && !table[name]!.declaredOnly);
    expect(unread).toEqual([]);
    const declared = Object.keys(table).filter((name) => table[name]!.declaredOnly);
    expect(declared.sort()).toEqual(['MCP_RATE_LIMIT_RPM', 'OIDC_USERNAME_CLAIM', 'PGHOST', 'PGVECTOR_DIMS']);
  });

  it('gives every entry a type and one line, and keeps clear-text admin passwords out', () => {
    for (const [name, spec] of Object.entries(table)) {
      expect(['string', 'int', 'bool'], name).toContain(spec.type);
      expect(spec.description, name).not.toMatch(/\n/);
      expect(spec.description.length, name).toBeGreaterThan(0);
    }
    expect(table).not.toHaveProperty('LOCAL_ADMIN_PASSWORD');
  });

  it('lists LOG_LEVEL, PGHOST and MCP_MAX_OUTPUT_CHARS with descriptions', () => {
    expect(table.LOG_LEVEL).toMatchObject({ type: 'string', secret: false });
    expect(table.PGHOST).toMatchObject({ type: 'string', secret: false, declaredOnly: true });
    expect(table.MCP_MAX_OUTPUT_CHARS).toMatchObject({ type: 'int', secret: false });
    for (const name of ['LOG_LEVEL', 'PGHOST', 'MCP_MAX_OUTPUT_CHARS']) expect(table[name]?.description, name).toBeTruthy();
  });

  it.each(['AF_BOOTSTRAP_PATH', 'HOME', 'XDG_CONFIG_HOME'])('declares %s as a non-secret bootstrap path setting', (name) => {
    expect(table[name]).toMatchObject({ type: 'string', secret: false });
    expect(table[name]).not.toHaveProperty('default');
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

const OTHER_NAMES: [string, string][] = [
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

describe('one name per setting', () => {
  it.each(OTHER_NAMES)('%s is not read for %s, and nothing is logged', (other, name) => {
    expect(getEnvOrFile(name, { [other]: 'value-1' })).toBeUndefined();
    expect(getEnvOrFile(name, { [`${other}_FILE`]: secretFile(other, 'filed\n') })).toBeUndefined();
    expect(warnings()).toEqual([]);
  });

  it('keeps no list of other names, in the table or in the exports', () => {
    const fields = ['type', 'default', 'secret', 'description', 'declaredOnly'];
    for (const [name, spec] of Object.entries(coreEnv)) {
      expect(Object.keys(spec).filter((key) => !fields.includes(key)), name).toEqual([]);
    }
    for (const exported of [configExports, envModule]) {
      expect(exported).not.toHaveProperty('ENV_OLD_NAMES');
      expect(exported).not.toHaveProperty('resetOldNameWarnings');
    }
  });

  it('holds for the session age, the public URL and the version', () => {
    const cookie = createSessionManager({ service: 'rsch', secret: 'k7Qv2mXr9LpZt4Nw8HbY3cJf6GsD1aEu', env: { AUTH_SESSION_TTL_SECONDS: '90' } })
      .create({ sub: 'user-1' }).setCookie;
    expect(cookie).toContain('Max-Age=604800');
    const request = new Request('http://internal:3000/api/auth/local', {
      method: 'POST',
      headers: { origin: 'https://app.example.test', 'content-type': 'application/json' },
    });
    vi.stubEnv('PUBLIC_URL', '');
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.test');
    expect(checkLoginCsrfAndMediaType(request)).not.toBeNull();
    vi.unstubAllEnvs();
    const found = resolveVersion({ env: { APP_VERSION: '1.2.3', APP_REVISION: 'abc' }, packageJsonPath: join(dir, 'none.json') });
    expect(found.version).not.toBe('1.2.3');
    expect(found.commit).not.toBe('abc');
  });
  it('returns an empty value as it is and nothing for an inherited key', () => {
    expect(getEnvOrFile('PUBLIC_URL', { PUBLIC_URL: '' })).toBe('');
    expect(getEnvOrFile('constructor', Object.create(null) as NodeJS.ProcessEnv)).toBeUndefined();
  });

  it('takes the session age from the caller first and refuses zero', () => {
    const create = (value: string, maxAgeSeconds?: number) =>
      createSessionManager({ service: 'rsch', secret: 'k7Qv2mXr9LpZt4Nw8HbY3cJf6GsD1aEu', env: { AUTH_SESSION_MAX_AGE_SECONDS: value }, maxAgeSeconds })
        .create({ sub: 'user-1' }).setCookie;
    expect(create('60')).toContain('Max-Age=60');
    expect(create('60', 30)).toContain('Max-Age=30');
    expect(() => create('0')).toThrow('AUTH_SESSION_MAX_AGE_SECONDS');
  });

  it('keeps the order of the version, build and commit names', () => {
    const env = { SERVICE_VERSION: '2.0.0', BUILD_VERSION: '1.2.3', BUILD_ID: '9', BUILD_TAG: 't7', GIT_COMMIT: 'def' };
    expect(resolveVersion({ env, packageJsonPath: join(dir, 'none.json') })).toEqual({ version: '2.0.0', build: '9', commit: 'def' });
  });
});

describe('database settings', () => {
  async function poolOptions(env: NodeJS.ProcessEnv, options: Parameters<typeof createDbClient>[0] = {}) {
    const client = await createDbClient({ ...options, env });
    if (client.backend !== 'postgres') throw new Error('expected postgres');
    const found = client.pool.options;
    await client.close();
    return found;
  }

  const parts = { DB_HOST: 'pg.example.test', DB_NAME: 'app' };

  it.each([
    ['DATABASE_URL', { DATABASE_URL: 'postgres://u:p@db.example.test/app' }, {}],
    ['databaseUrl', {}, { databaseUrl: 'postgres://u:p@db.example.test/app' }],
  ])('refuses %s together with the parts', async (_label, extra, options) => {
    await expect(poolOptions({ ...parts, ...extra }, options)).rejects.toThrow('Cannot set both');
  });

  it('treats an empty databaseUrl option as unset, and refuses the parts with SQLite', async () => {
    expect((await poolOptions(parts, { databaseUrl: '' })).host).toBe('pg.example.test');
    expect(() => resolveBackend({ ...parts, DB_BACKEND: 'sqlite' })).toThrow();
  });

  it('refuses an unknown DB_SSL', async () => {
    await expect(poolOptions({ DATABASE_URL: 'postgres://u:p@db.example.test/app', DB_SSL: 'prefer' })).rejects.toThrow('Invalid DB_SSL');
  });

  it('builds the address from the DB_ parts', async () => {
    const env = { DB_HOST: 'pg.example.test', DB_PORT: '6543', DB_NAME: 'app', DB_USER: 'svc', DB_PASSWORD: 'pw', DB_POOL_MAX: '3' };
    expect(await poolOptions(env)).toMatchObject({ host: 'pg.example.test', port: 6543, database: 'app', user: 'svc', password: 'pw', max: 3 });
  });

  it('does not read DATABASE_HOST alone', () => {
    expect(resolveBackend({ DATABASE_HOST: 'pg.example.test' })).toBe(resolveBackend({}));
    expect(getEnvOrFile('DB_HOST', { DATABASE_HOST: 'pg.example.test' })).toBeUndefined();
  });

  it('does not read DATABASE_SSL_MODE', async () => {
    const url = 'postgres://u:p@db.example.test/app';
    expect((await poolOptions({ DATABASE_URL: url, DATABASE_SSL_MODE: 'require' })).ssl).toBeUndefined();
    expect(warnings()).toEqual([]);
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
      '| Name | Type | Default | Secret | What it does |',
      '| --- | --- | --- | --- | --- |',
      '| `AF_XYZ_LIMIT` | int | `5` | no | Upper limit |',
      '| `AF_XYZ_TOKEN` | string |  | yes | Token \\| upstream |',
    ]);
    expect(markdown).not.toContain('NEXTAUTH_URL');
    expect(markdown).not.toContain('never-printed');
  });

  it('includes every core setting by default', () => {
    const { markdown } = envExample();
    for (const name of Object.keys(coreEnv)) expect(markdown).toContain(`| \`${name}\` |`);
  });
});

describe('outbound defaults in the env contract', () => {
  it('allows private addresses when OUTBOUND_ALLOW_PRIVATE is unset', () => {
    expect(coreEnv.OUTBOUND_ALLOW_PRIVATE).toMatchObject({ default: true });
  });
});
