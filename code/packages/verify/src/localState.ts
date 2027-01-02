/** An image needs no persistent volume; data lives in PostgreSQL, S3 or a mounted `DATA_DIR`. */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

const SKIPPED_DIRS = new Set(['.git', '.next', '.venv', 'build', 'coverage', 'dist', 'node_modules', 'out', 'vendor', 'venv', '__pycache__']);
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$/;
const DOCKERFILE_RE = /^(Dockerfile|Containerfile)([.-][\w.-]+)?$|\.(Dockerfile|Containerfile)$/i;

export interface LocalStateFinding {
  file: string;
  line: number;
  message: string;
}

export interface LocalStateReport {
  /** Dockerfiles that were read. */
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

export interface LocalStateOptions {
  repoRoot?: string;
}

export function checkLocalState(dir: string, options: LocalStateOptions = {}): LocalStateReport {
  const report: LocalStateReport = { files: 0, findings: [] };
  const roots = options.repoRoot && resolve(options.repoRoot) !== resolve(dir) ? [dir, options.repoRoot] : [dir];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const file of files(root)) {
      const full = resolve(root, file);
      if (seen.has(full)) continue;
      seen.add(full);
      if (!isDockerfile(file) || TEST_PATH_RE.test(file)) continue;
      report.files += 1;
      for (const { line, text } of instructions(readFileSync(full, 'utf8'))) {
        if (/^\s*(ONBUILD\s+)?VOLUME\b/i.test(text)) {
          report.findings.push({
            file,
            line,
            message: 'VOLUME: an image needs no volume; remove it and keep data in PostgreSQL, S3 or a mounted DATA_DIR',
          });
        }
      }
    }
  }
  return report;
}

export function localStateCheck(dir: string, options: LocalStateOptions = {}): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const result = (ok: boolean, detail: string | undefined, output: string): CheckResult => ({
      name: 'local-state', ok, detail, output, durationMs: Date.now() - started,
    });
    try {
      const { findings } = checkLocalState(dir, options);
      const output = findings.map((f) => `FAIL ${f.file}:${f.line}: ${f.message}`).join('\n');
      return result(findings.length === 0, findings.length ? `${findings.length} finding(s)` : undefined, output);
    } catch (error) {
      return result(false, 'could not read the service files', error instanceof Error ? error.message : String(error));
    }
  };
}
