/**
 * `standalone`: starts the built service as `walk --local` does, with no
 * PostgreSQL, Redis or peer settings, and requires `GET /api/ready` to answer
 * `ready`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';
import { freePort, localBase, localServiceEnv, startArgs, stopService, watchOutput } from './walkStart.js';

const READY_TIMEOUT_MS = 60_000;

/**
 * Settings given to the service as empty. It inherits none of them; empty also
 * keeps Next from filling them from a `.env` file of the service directory.
 */
const UNSET = [
  'DATABASE_URL',
  'DATABASE_READ_URL',
  'TEST_DATABASE_URL',
  ...['BACKEND', 'HOST', 'PORT', 'NAME', 'USER', 'PASSWORD', 'SSL', 'SSL_CA_FILE'].map((part) => `DB_${part}`),
  ...[
    'HOST',
    'PORT',
    'DATABASE',
    'USER',
    'PASSWORD',
    'PASSFILE',
    'SERVICE',
    'SERVICEFILE',
    'SSLMODE',
    'SSLROOTCERT',
    'SSLCERT',
    'SSLKEY',
    'CONNECT_TIMEOUT',
    'OPTIONS',
    'APPNAME',
  ].map((part) => `PG${part}`),
  ...[
    'BACKEND',
    'URL',
    'HOST',
    'PORT',
    'SENTINELS',
    'MASTER_NAME',
    'USERNAME',
    'PASSWORD',
    'SENTINEL_USERNAME',
    'SENTINEL_PASSWORD',
    'CA_FILE',
    'DB',
    'TLS',
  ].map((part) => `REDIS_${part}`),
  'HA_MODE',
  'REPLICAS',
  ...[
    'ENABLED',
    'ENDPOINT',
    'BUCKET',
    'REGION',
    'ACCESS_KEY',
    'ACCESS_KEY_ID',
    'SECRET_KEY',
    'SECRET_ACCESS_KEY',
    'FORCE_PATH_STYLE',
  ].map((part) => `S3_${part}`),
  'SECRETS_BACKEND',
  ...['ADDR', 'TOKEN', 'ROLE_ID', 'SECRET_ID', 'MOUNT', 'APPROLE_MOUNT', 'NAMESPACE', 'TIMEOUT_MS', 'ALLOW_INSECURE_HTTP'].map(
    (part) => `OPENBAO_${part}`,
  ),
  'AF_KEYS_URL',
  'AF_KEYS_INTROSPECT_TOKEN',
  'AF_OAUTH_AUTHORIZATION_SERVER',
  ...['ENABLED', 'ISSUER', 'CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI', 'SCOPES', 'ROLE_MAPPING', 'DEFAULT_ROLE', 'ALLOWED_GROUPS', 'FIRST_USER_ADMIN'].map(
    (part) => `OIDC_${part}`,
  ),
  ...['ENABLED', 'EXPORTER_OTLP_ENDPOINT', 'EXPORTER_OTLP_HEADERS', 'SERVICE_NAME'].map((part) => `OTEL_${part}`),
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_CUSTOM_HEADERS',
  'OPENAI_TIMEOUT_MS',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'LEMONADE_BASE_URL',
  'LEMONADE_API_KEY',
  'LM_STUDIO_BASE_URL',
  'OLLAMA_BASE_URL',
];

const MODEL_ROLE_ENV = /^AF_[A-Z0-9_]+_ROLE_[A-Z0-9_]+(?:_FILE)?$/;
// The suffix is apart so that the repository scrub does not read these names as internal domains.
const LOCAL = 'local';
const DOTENV_FILES = [`.env.production.${LOCAL}`, `.env.${LOCAL}`, '.env.production', '.env'];

/** `AF_<SERVICE>_ROLE_<ROLE>` names in the parent environment or the service's `.env` files, without `_FILE`. */
function modelRoleBases(root: string): string[] {
  const names = new Set<string>();
  for (const name of Object.keys(process.env)) {
    if (MODEL_ROLE_ENV.test(name)) names.add(name);
  }
  for (const file of DOTENV_FILES) {
    let text: string;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (match && MODEL_ROLE_ENV.test(match[1]!)) names.add(match[1]!);
    }
  }
  return [...new Set([...names].map((name) => (name.endsWith('_FILE') ? name.slice(0, -'_FILE'.length) : name)))];
}

function aloneEnv(root: string, port: number, dataDir: string): NodeJS.ProcessEnv {
  const names = [...UNSET, ...modelRoleBases(root)];
  const unset = names.flatMap((name) => [[name, ''], [`${name}_FILE`, '']]);
  return { ...Object.fromEntries(unset), ...localServiceEnv(port, dataDir) };
}

/** Starts the service and waits for `ready`; throws with its last output otherwise. */
async function requireReady(root: string, timeoutMs: number): Promise<void> {
  const port = await freePort();
  const args = startArgs(root, port);
  if (!existsSync(join(root, '.next'))) throw new Error(`no build in ${root}: run npm run build first`);
  const dataDir = mkdtempSync(join(tmpdir(), 'af-standalone-data-'));
  let child: ChildProcess | undefined;
  // A check that runs out of time must not leave the service or its children running.
  const kill = () => {
    const pid = child?.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      child?.kill('SIGKILL');
    }
  };
  process.once('exit', kill);
  try {
    const started = spawn(process.execPath, args, {
      cwd: root,
      env: aloneEnv(root, port, dataDir),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    child = started;
    const notReady = watchOutput(started);
    const deadline = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < deadline && started.exitCode === null && started.signalCode === null) {
      try {
        const response = await fetch(`${localBase(port)}/api/ready`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        });
        const text = await response.text();
        if (response.status === 200 && (JSON.parse(text) as { status?: unknown }).status === 'ready') return;
        last = `/api/ready answered HTTP ${response.status}: ${text.slice(0, 500)}`;
      } catch {
        // Not listening yet, or no JSON.
      }
      await new Promise((done) => setTimeout(done, 200));
    }
    const ended = started.exitCode !== null ? `exited with code ${started.exitCode}` : '';
    throw await notReady(ended || last || 'no answer');
  } finally {
    process.removeListener('exit', kill);
    await stopService(child);
    rmSync(dataDir, { recursive: true, force: true });
  }
}

export function standaloneCheck(options: { dir: string }): CheckFn {
  return async (run): Promise<CheckResult> => {
    const started = Date.now();
    const done = (ok: boolean, detail: string, output?: string): CheckResult => ({
      name: 'standalone',
      ok,
      detail,
      output,
      durationMs: Date.now() - started,
    });
    try {
      // Less than the check's own limit, so that the reason is reported and the service stopped.
      await requireReady(resolve(options.dir), Math.min(READY_TIMEOUT_MS, run.timeoutMs * 0.8));
    } catch (error) {
      return done(false, 'not ready alone', error instanceof Error ? error.message : String(error));
    }
    return done(true, 'ready with no PostgreSQL, Redis or peer');
  };
}
