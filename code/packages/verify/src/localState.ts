/** A service needs no persistent disk, and no deployment file sets the test switch that allows one. */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

const TEST_SWITCH_RE = /\bAF_TEST_ALLOW_LOCAL_STATE(?:_FILE)?\b/;
const SKIPPED_DIRS = new Set(['.git', '.github', '.next', '.venv', 'build', 'coverage', 'dist', 'node_modules', 'out', 'vendor', 'venv', '__pycache__']);
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$/;
const DOCKERFILE_RE = /^(Dockerfile|Containerfile)([.-][\w.-]+)?$|\.(Dockerfile|Containerfile)$/i;
/** Compose files, service specs and env examples. */
const SPEC_RE = /\.(ya?ml|json|toml|hcl|nomad)$|^\.env\.(example|sample|template)$|\.env\.example$/i;

export interface LocalStateFinding {
  file: string;
  line: number;
  message: string;
}

export interface LocalStateReport {
  /** Dockerfiles, compose files and specs that were read. */
  files: number;
  findings: LocalStateFinding[];
}

function files(dir: string, under = ''): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap((entry) => {
    const path = under ? `${under}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : files(dir, path);
    return entry.isFile() ? [path] : [];
  }).sort();
}

const isDockerfile = (file: string): boolean =>
  DOCKERFILE_RE.test(basename(file)) && !/\.(dockerignore|md|[cm]?[jt]s)$/i.test(file);

/** Instructions of a Dockerfile with the line each starts on; comments are left out. */
function instructions(text: string): { line: number; text: string }[] {
  const result: { line: number; text: string }[] = [];
  let open: { line: number; text: string } | undefined;
  text.split('\n').forEach((raw, i) => {
    if (/^\s*#/.test(raw)) return;
    const continued = /\\\s*$/.test(raw);
    const part = raw.replace(/\\\s*$/, '');
    if (open) open.text += ` ${part}`;
    else open = { line: i + 1, text: part };
    if (!continued) {
      result.push(open);
      open = undefined;
    }
  });
  if (open) result.push(open);
  return result;
}

export function checkLocalState(dir: string): LocalStateReport {
  const report: LocalStateReport = { files: 0, findings: [] };
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return report;
  for (const file of files(dir)) {
    const docker = isDockerfile(file);
    if ((!docker && !SPEC_RE.test(basename(file))) || TEST_PATH_RE.test(file)) continue;
    report.files += 1;
    const lines = docker
      ? instructions(readFileSync(join(dir, file), 'utf8'))
      : readFileSync(join(dir, file), 'utf8').split('\n').map((text, i) => ({ line: i + 1, text })).filter(({ text }) => !/^\s*(#|\/\/)/.test(text));
    for (const { line, text } of lines) {
      if (docker && /^\s*(ONBUILD\s+)?VOLUME\b/i.test(text)) {
        report.findings.push({ file, line, message: 'VOLUME: a service needs no persistent disk; remove it and keep data in PostgreSQL or S3' });
      }
      if (TEST_SWITCH_RE.test(text)) {
        report.findings.push({ file, line, message: 'AF_TEST_ALLOW_LOCAL_STATE is for tests only; remove it' });
      }
    }
  }
  return report;
}

export function localStateCheck(dir: string): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'local-state', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const { findings } = checkLocalState(dir);
      const output = findings.map((f) => `FAIL ${f.file}:${f.line}: ${f.message}`).join('\n');
      return result(findings.length === 0, findings.length ? `${findings.length} finding(s)` : undefined, output);
    } catch (error) {
      return result(false, 'could not read the service files', error instanceof Error ? error.message : String(error));
    }
  };
}
