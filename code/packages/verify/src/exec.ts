/**
 * Check execution helpers for `af-verify`.
 *
 * Each check runs as a subprocess so a hung tool cannot block the gate. Output
 * is captured and only shown on failure (or with `--verbose`).
 */

import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptionsWithStringEncoding } from 'node:child_process';

export interface CheckResult {
  name: string;
  ok: boolean;
  /** Short reason shown on failure. */
  detail?: string;
  /** Full captured output (stdout+stderr). */
  output?: string;
  durationMs: number;
}

export interface RunCommandOptions {
  cwd: string;
  timeoutMs: number;
  verbose: boolean;
}

/** Runs a command, capturing output. Returns the exit code or -1 on timeout. */
export function runCommand(args: readonly string[], options: RunCommandOptions): { status: number; output: string; timedOut: boolean } {
  const [command, ...rest] = args;
  if (command === undefined) throw new Error('runCommand: empty command');
  const result = spawnSync(command, rest, {
    cwd: options.cwd,
    timeout: options.timeoutMs,
    encoding: 'utf8',
    env: { ...process.env, CI: '1' },
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32',
  } satisfies SpawnSyncOptionsWithStringEncoding);
  const timedOut = result.signal === 'SIGTERM' || (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  return { status: result.status ?? -1, output, timedOut };
}

/** A named check function. May be synchronous or asynchronous. */
export type CheckFn = (options: RunCommandOptions) => CheckResult | Promise<CheckResult>;

/** Wraps a raw command into a named check. */
export function commandCheck(name: string, command: readonly string[]): CheckFn {
  return (options) => {
    const started = Date.now();
    const { status, output, timedOut } = runCommand(command, options);
    const durationMs = Date.now() - started;
    if (timedOut) {
      return { name, ok: false, detail: 'timed out', output, durationMs };
    }
    if (status === 0) {
      return { name, ok: true, durationMs, output: options.verbose ? output : undefined };
    }
    return { name, ok: false, detail: `exit ${status}`, output, durationMs };
  };
}
