/**
 * `standalone`: starts the built service as `walk --local` does, with no
 * PostgreSQL, Redis or peer settings, and requires `GET /api/ready` to answer
 * `ready`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
  ...['BACKEND', 'HOST', 'PORT', 'NAME', 'USER', 'PASSWORD', 'SSL', 'SSL_CA_FILE'].map((part) => `DB_${part}`),
  ...['BACKEND', 'URL', 'SENTINELS', 'USERNAME', 'PASSWORD', 'SENTINEL_USERNAME', 'SENTINEL_PASSWORD', 'CA_FILE'].map(
    (part) => `REDIS_${part}`,
  ),
  'HA_MODE',
  'REPLICAS',
];

function aloneEnv(port: number, dataDir: string): NodeJS.ProcessEnv {
  const unset = UNSET.flatMap((name) => [[name, ''], [`${name}_FILE`, '']]);
  return { ...Object.fromEntries(unset), ...localServiceEnv(port, dataDir) };
}

/** Starts the service and waits for `ready`; throws with its last output otherwise. */
async function requireReady(root: string, timeoutMs: number): Promise<void> {
  const port = await freePort();
  const args = startArgs(root, port);
  if (!existsSync(join(root, '.next'))) throw new Error(`no build in ${root}: run npm run build first`);
  const dataDir = mkdtempSync(join(tmpdir(), 'af-standalone-data-'));
  let child: ChildProcess | undefined;
  // A check that runs out of time must not leave the service running.
  const kill = () => child?.kill('SIGKILL');
  process.once('exit', kill);
  try {
    const started = spawn(process.execPath, args, { cwd: root, env: aloneEnv(port, dataDir), stdio: ['ignore', 'pipe', 'pipe'] });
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
