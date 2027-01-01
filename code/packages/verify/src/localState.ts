/** A service needs no persistent disk, and no deployment file sets the test switch that allows one. */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

const NAME = 'AF_TEST_ALLOW_LOCAL_STATE(?:_FILE)?';
/** `NAME=value`, also after `export`, `env`, `-e` or in a list item; `$NAME = x` only compares. */
const ASSIGN_RE = new RegExp(`(?<![\\w$])${NAME}["']?\\+?=(?!=)|\\$\\{${NAME}:?=`);
/** Env, TOML and HCL files allow spaces before the `=`. */
const SPACED_ASSIGN_RE = new RegExp(`(?<![\\w$])${NAME}["']?\\s*=(?!=)`);
/** A mapping or object key. */
const KEY_RE = new RegExp(`(?:^\\s*(?:-\\s+)?|(?<!\\$)\\{\\s*|,\\s*)(["']?)${NAME}\\1\\s*:`);
/** The `name: NAME` (or `key: NAME`) of an env entry. */
const ENTRY_RE = new RegExp(`(?:^\\s*(?:-\\s+)?|[{,]\\s*)["']?(?:name|key)["']?\\s*[:=]\\s*(["']?)${NAME}\\1\\s*(?=$|[,}\\]#])`);
/** The old `ENV NAME value` form of a Dockerfile. */
const ENV_SPACE_RE = new RegExp(`^\\s*(?:ONBUILD\\s+)?ENV\\s+["']?${NAME}["']?\\s+\\S`, 'i');
const SKIPPED_DIRS = new Set(['.git', '.next', '.venv', 'build', 'coverage', 'dist', 'node_modules', 'out', 'vendor', 'venv', '__pycache__']);
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$/;
const DOCKERFILE_RE = /^(Dockerfile|Containerfile)([.-][\w.-]+)?$|\.(Dockerfile|Containerfile)$/i;
/** Compose files, service specs and env examples. */
const SPEC_RE = /\.(ya?ml|json|toml|hcl|nomad)$/i;
/** `.env`, `.env.*` and `*.env.example`. */
const ENV_RE = /^\.env(\..+)?$|\.env\.example$/i;
const SHELL_RE = /\.sh$/i;
/** Of `.github`, only the workflows can set a variable. */
const WORKFLOW_RE = /^\.github\/workflows\/[^/]+\.(ya?ml|sh)$/i;
const GITHUB_RE = /(^|\/)\.github\//;
/** A key whose value is prose, with the value's first character. */
const PROSE_RE = /^(\s*(?:-\s+)?)(["']?(?:description|title|summary|\$?comment)["']?\s*:\s*)([^\s{[].*)$/;
const QUOTED_PROSE_RE = /(["'](?:description|title|summary|\$?comment)["']\s*:\s*)"(?:[^"\\]|\\.)*"/g;

export interface LocalStateFinding {
  file: string;
  line: number;
  message: string;
}

export interface LocalStateReport {
  /** Dockerfiles, env files, shell scripts, workflows, compose files and specs that were read. */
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

type Line = { line: number; text: string };

/** Lines without comments. */
const uncommented = (text: string): Line[] =>
  text.split('\n')
    .map((raw, i) => ({ line: i + 1, text: raw.replace(/\r$/, '') }))
    .filter(({ text }) => !/^\s*(#|\/\/)/.test(text))
    // A trailing `# …` outside quotes.
    .map(({ line, text }) => ({ line, text: text.replace(/^((?:"[^"]*"|'[^']*'|[^"'#]|(?<!\s)#)*)\s#.*$/, '$1') }));

/** YAML and JSON lines without the text of descriptions, including its continuation lines. */
function withoutProse(lines: Line[]): Line[] {
  let column: number | undefined;
  return lines.map(({ line, text }) => {
    if (column !== undefined) {
      if (!text.trim() || text.search(/\S/) > column) return { line, text: '' };
      column = undefined;
    }
    const prose = PROSE_RE.exec(text);
    if (prose) column = prose[1]!.length;
    const rest = text.replace(QUOTED_PROSE_RE, '$1""');
    // An unquoted or unclosed value runs to the end of the line.
    return { line, text: prose && rest === text && !/^(["'])(?:(?!\1).)*\1/.test(prose[3]!) ? `${prose[1]}${prose[2]}` : rest };
  });
}

export function checkLocalState(dir: string): LocalStateReport {
  const report: LocalStateReport = { files: 0, findings: [] };
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return report;
  for (const file of files(dir)) {
    const name = basename(file);
    const docker = isDockerfile(file);
    const env = ENV_RE.test(name);
    const shell = SHELL_RE.test(name);
    const spec = !env && SPEC_RE.test(name);
    if ((!docker && !env && !shell && !spec) || TEST_PATH_RE.test(file)) continue;
    if (GITHUB_RE.test(file) && !WORKFLOW_RE.test(file)) continue;
    report.files += 1;
    const content = readFileSync(join(dir, file), 'utf8');
    const prose = spec && /\.(ya?ml|json)$/i.test(name);
    const lines = docker ? instructions(content) : prose ? withoutProse(uncommented(content)) : uncommented(content);
    const patterns = docker ? [ASSIGN_RE, ENV_SPACE_RE]
      : shell ? [ASSIGN_RE]
        : env ? [SPACED_ASSIGN_RE, KEY_RE]
          : [prose ? ASSIGN_RE : SPACED_ASSIGN_RE, KEY_RE, ENTRY_RE];
    for (const { line, text } of lines) {
      if (docker && /^\s*(ONBUILD\s+)?VOLUME\b/i.test(text)) {
        report.findings.push({ file, line, message: 'VOLUME: a service needs no persistent disk; remove it and keep data in PostgreSQL or S3' });
      }
      if (patterns.some((pattern) => pattern.test(text))) {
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
