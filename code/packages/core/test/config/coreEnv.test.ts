import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_REQUEST_TIMEOUT_MS, resolveProviderConfig } from '../../src/ai/client.js';
import { assertCoreEnv, CORE_BOOL_ENV_VARS, CORE_INT_ENV_VARS } from '../../src/config/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CORE_SRC_DIR = resolve(__dirname, '../../src');

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

function findEnvNamesInCoreSrc(): Set<string> {
  const names = new Set<string>();
  const callRe = /\bgetEnv(?:Bool|Int)(?:Strict)?\s*\(\s*(['"`]([A-Z0-9_]+)['"`]|([A-Z0-9_]+))/g;

  for (const file of collectSourceFiles(CORE_SRC_DIR)) {
    const normalized = file.replace(/\\/g, '/');
    if (
      normalized.endsWith('/config/env.ts') ||
      normalized.endsWith('/config/index.ts') ||
      normalized.endsWith('/config/coreEnv.ts')
    ) {
      continue;
    }

    const content = readFileSync(file, 'utf8');
    const consts = new Map<string, string>();
    const constRe = /\bconst\s+([A-Z0-9_]+)\s*=\s*['"`]([A-Z0-9_]+)['"`]/g;
    let constMatch: RegExpExecArray | null;
    while ((constMatch = constRe.exec(content)) !== null) {
      consts.set(constMatch[1]!, constMatch[2]!);
    }

    let match: RegExpExecArray | null;
    while ((match = callRe.exec(content)) !== null) {
      if (match[2]) {
        names.add(match[2]);
      } else if (match[3]) {
        const resolved = consts.get(match[3]);
        if (!resolved) {
          throw new Error(`Could not resolve env constant ${match[3]} in ${file}`);
        }
        names.add(resolved);
      }
    }
  }

  return names;
}

describe('assertCoreEnv', () => {
  it('passes for an empty environment', () => {
    expect(() => assertCoreEnv({})).not.toThrow();
  });

  it('passes for a valid environment with boolean and integer settings', () => {
    expect(() =>
      assertCoreEnv({
        LOCAL_LOGIN_ENABLED: 'true',
        MCP_ENABLED: '0',
        OIDC_ENABLED: 'yes',
        REDIS_TLS: 'off',
        S3_ENABLED: 'on',
        DB_POOL_MAX: '25',
        DB_STATEMENT_TIMEOUT_MS: '5000',
        REDIS_DB: '2',
        REPLICAS: '3',
      }),
    ).not.toThrow();
  });

  it('treats blank values as unset', () => {
    expect(() =>
      assertCoreEnv({
        LOCAL_LOGIN_ENABLED: '',
        DB_POOL_MAX: '   ',
      }),
    ).not.toThrow();
  });

  it('throws one error naming all wrong settings when multiple settings are mistyped', () => {
    let thrown: unknown;
    try {
      assertCoreEnv({
        LOCAL_LOGIN_ENABLED: 'disabled',
        DB_POOL_MAX: '5O',
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain('LOCAL_LOGIN_ENABLED');
    expect(message).toContain('DB_POOL_MAX');
  });

  it.each(['0', '-5'])('rejects OPENAI_TIMEOUT_MS=%s with the provider validation message', (value) => {
    const env = { OPENAI_TIMEOUT_MS: value };
    const message = 'Invalid integer for OPENAI_TIMEOUT_MS: expected at least 1';
    expect(() => resolveProviderConfig(env)).toThrow(message);
    expect(() => assertCoreEnv(env)).toThrow(`Invalid core environment settings: ${message}`);
  });

  it.each(['1', '', '   '])('accepts OPENAI_TIMEOUT_MS=%j', (value) => {
    const env = { OPENAI_TIMEOUT_MS: value };
    expect(() => assertCoreEnv(env)).not.toThrow();
    expect(resolveProviderConfig(env).timeoutMs).toBe(value === '1' ? 1 : DEFAULT_REQUEST_TIMEOUT_MS);
  });

  it('preserves provider timeout overrides and other integer rules', () => {
    expect(resolveProviderConfig({ OPENAI_TIMEOUT_MS: '-5' }, { timeoutMs: 0 }).timeoutMs).toBe(0);
    expect(() => assertCoreEnv({ REDIS_DB: '0', DB_POOL_MAX: '-5' })).not.toThrow();
  });

  it('covers every boolean and integer env var read in packages/core/src', () => {
    const discovered = findEnvNamesInCoreSrc();
    expect(discovered.size).toBeGreaterThan(0);

    const listed = new Set<string>([...CORE_BOOL_ENV_VARS, ...CORE_INT_ENV_VARS]);
    for (const name of discovered) {
      expect(listed.has(name), `Missing ${name} from CORE_BOOL_ENV_VARS / CORE_INT_ENV_VARS`).toBe(true);
      expect(() => assertCoreEnv({ [name]: 'not-a-valid-value' })).toThrow(name);
    }
  });
});
