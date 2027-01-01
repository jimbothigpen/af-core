/**
 * `af-verify` — pre-release verification gate for Agent Fabric services
 * (docs/ARCHITECTURE.md §3).
 *
 * Runs the standard gate against a service directory:
 *   tsc --noEmit · eslint · tests · build · public-repo scrub · MCP tool prefix ·
 *   what core supplies (font, shown version, package versions) ·
 *   standard settings sections and their routes · the standard model roles ·
*   HTTP/MCP contract
 *
 * Opt-in: adapters, ui, shell, contract (`--strict-contract`),
 * alignment (`--alignment`) and repo (`--strict-repo`).
 *
 * Each check is independent; all run (unless `--only`/`--skip`) so one failure
 * never hides another. Exits non-zero if any check fails.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs, usage, ALL_CHECK_NAMES } from './args.js';
import { commandCheck, type CheckFn, type CheckResult, type RunCommandOptions } from './exec.js';
import { httpCheck } from './http.js';
import { mcpEventsCheck } from './mcpEvents.js';
import { scrubCheck } from './scrub.js';
import { checkLocalState, localStateCheck } from './localState.js';
import { settingsSectionsCheck } from './settingsSections.js';
import { modelRolesCheck } from './modelRoles.js';
import { agentSurfacesCheck } from './agentSurfaces.js';
import { oidcRolesCheck, scanOidcRoles } from './oidcRoles.js';
import { suppliedCheck } from './supplied.js';
import { toolPrefixCheck } from './toolPrefix.js';
import { adapterCheck } from './adapters.js';
import { alignmentCheck, compareAlignmentReportFiles } from './alignment.js';
import { compareContractReportFiles, contractCheck } from './contract.js';
import { dbCheck } from './db.js';
import { runGalleryCommand } from './gallery.js';
import { repoCheck } from './repo.js';
import { runShellReferenceCommand, shellCheck } from './shell.js';
import { reportUnusedCoreParts, uiCheck } from './ui.js';
import { walkCheck } from './walk.js';

interface NamedCheck {
  name: string;
  check: CheckFn;
}

function hasScript(dir: string, script: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    return typeof pkg.scripts?.[script] === 'string';
  } catch {
    return false;
  }
}

function buildChecks(options: ReturnType<typeof parseArgs>['options']): NamedCheck[] {
  const { dir } = options;
  const checks: NamedCheck[] = [];

  // tsc: only when a tsconfig exists.
  if (existsSync(join(dir, 'tsconfig.json'))) {
    checks.push({ name: 'tsc', check: commandCheck('tsc', ['npx', '--no-install', 'tsc', '--noEmit']) });
  }
  // eslint: only when a config exists.
  if (['eslint.config.mjs', 'eslint.config.js', '.eslintrc', '.eslintrc.cjs', '.eslintrc.json'].some((f) => existsSync(join(dir, f)))) {
    checks.push({ name: 'eslint', check: commandCheck('eslint', ['npx', '--no-install', 'eslint', '.']) });
  }
  // tests: only when a test script is defined.
  if (hasScript(dir, 'test')) {
    checks.push({ name: 'test', check: commandCheck('test', ['npm', 'run', 'test', '--silent']) });
  }
  // build: only when a build script is defined.
  if (hasScript(dir, 'build')) {
    checks.push({ name: 'build', check: commandCheck('build', ['npm', 'run', 'build', '--silent']) });
  }

  const repoRoot = options.repoRoot === undefined ? undefined : resolve(options.repoRoot);
  const absDir = resolve(dir);
  const dirInRepoRoot = repoRoot !== undefined && repoRoot !== absDir && (() => {
    const rel = relative(repoRoot, absDir);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  })();
  const scrubDirs = repoRoot === undefined || repoRoot === absDir
    ? [dir, ...options.scrubDirs]
    : dirInRepoRoot
      ? [repoRoot, ...options.scrubDirs]
      : [dir, repoRoot, ...options.scrubDirs];

  checks.push({ name: 'scrub', check: scrubCheck(scrubDirs) });
  checks.push({ name: 'tool-prefix', check: toolPrefixCheck(dir) });
  checks.push({ name: 'supplied', check: suppliedCheck(dir) });
  checks.push({ name: 'oidc-roles', check: oidcRolesCheck(dir, { baseUrl: options.url }) });
  checks.push({ name: 'settings-sections', check: settingsSectionsCheck(dir) });
  checks.push({ name: 'model-roles', check: modelRolesCheck(dir) });
  checks.push({ name: 'agent-surfaces', check: agentSurfacesCheck(dir) });
  checks.push({ name: 'local-state', check: localStateCheck(dir, { repoRoot }) });
  // Opt-in: `adapters` is enabled with `--checks adapters` (and `--only adapters`).
  if (options.checks.has('adapters') || options.only?.has('adapters')) {
    checks.push({
      name: 'adapters',
      check: adapterCheck(dir, { strictAdapters: options.strictAdapters, mode: options.mode }),
    });
  }
  // Opt-in: `ui` is enabled with `--checks ui`, `--only ui`, or `--strict-ui`.
  if (
    options.checks.has('ui') ||
    options.only?.has('ui') ||
    (options.strictUi && !options.only && !options.skip.has('ui'))
  ) {
    checks.push({
      name: 'ui',
      check: uiCheck(dir, {
        strictUiTokens: options.strictUiTokens,
        strictUi: options.strictUi,
        strictAdapters: options.strictAdapters,
      }),
    });
  }
  // Opt-in: `shell` is enabled with `--checks shell` (and `--only shell`).
  if (options.checks.has('shell') || options.only?.has('shell')) {
    if (options.url) {
      checks.push({
        name: 'shell',
        check: shellCheck({
          baseUrl: options.url,
          cookieFile: options.cookieFile,
          shotDir: options.shellShot,
        }),
      });
    } else if (options.checks.has('shell')) {
      checks.push({
        name: 'shell',
        check: async () => ({
          name: 'shell',
          ok: false,
          detail: '--checks shell requires --url <base-url>',
          durationMs: 0,
        }),
      });
    }
  }

  // Opt-in: `contract` is enabled with `--strict-contract`, `--report` or by name.
  if (
    options.checks.has('contract') ||
    options.only?.has('contract') ||
    ((options.strictContract || options.report) && !options.only && !options.skip.has('contract'))
  ) {
    checks.push({
      name: 'contract',
      check: (runOptions) =>
        contractCheck(dir, {
          baseUrl: options.url,
          cookieFile: options.cookieFile,
          mcpToken: process.env.AF_VERIFY_MCP_TOKEN,
          report: options.report,
        })(runOptions),
    });
  }

  // Opt-in: `alignment` is enabled with `--alignment` or by name.
  if (
    options.checks.has('alignment') ||
    options.only?.has('alignment') ||
    (options.alignment && !options.only && !options.skip.has('alignment'))
  ) {
    checks.push({ name: 'alignment', check: alignmentCheck(dir, { reportFile: options.alignmentReport }) });
  }

  // Opt-in: `repo` is enabled with `--strict-repo` or by name.
  if (
    options.checks.has('repo') ||
    options.only?.has('repo') ||
    (options.strictRepo && !options.only && !options.skip.has('repo'))
  ) {
    checks.push({
      name: 'repo',
      check: repoCheck(dir, { repoRoot: options.repoRoot === undefined ? undefined : resolve(options.repoRoot) }),
    });
  }

  if (
    options.checks.has('db') ||
    options.only?.has('db') ||
    (options.strictDb && !options.only && !options.skip.has('db'))
  ) {
    checks.push({
      name: 'db',
      check: dbCheck(dir, {
        dbUrlFile: options.dbUrlFile === undefined ? undefined : resolve(dir, options.dbUrlFile),
        dbFile: options.dbFile === undefined ? undefined : resolve(dir, options.dbFile),
      }),
    });
  }

  // Opt-in: `walk` is enabled with `--only walk` or `--checks walk`.
  if (options.checks.has('walk') || options.only?.has('walk')) {
    checks.push({
      name: 'walk',
      check: walkCheck({
        dir,
        baseUrl: options.url,
        cookieFile: options.cookieFile,
        localBuild: options.localBuild,
        write: options.write,
        fakeHost: options.fakeHost,
        api: options.api,
      }),
    });
  }

  if (options.url) {
    const baseUrl = options.url;
    checks.push({
      name: 'http',
      check: (runOptions) =>
        httpCheck({
          baseUrl,
          mcpToken: process.env.AF_VERIFY_MCP_TOKEN,
          timeoutMs: runOptions.timeoutMs,
        })(runOptions),
    });
    checks.push({
      name: 'mcp-events',
      check: (runOptions) =>
        mcpEventsCheck({
          baseUrl,
          mcpToken: process.env.AF_VERIFY_MCP_TOKEN,
          timeoutMs: runOptions.timeoutMs,
        })(runOptions),
    });
  }
  return checks;
}

async function runCheckWithDeadline(entry: NamedCheck, baseOptions: RunCommandOptions): Promise<CheckResult> {
  const started = Date.now();
  const deadline = started + baseOptions.timeoutMs;
  const remainingMs = Math.max(1, deadline - Date.now());
  const checkOptions: RunCommandOptions = { ...baseOptions, timeoutMs: remainingMs };

  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<CheckResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          name: entry.name,
          ok: false,
          detail: 'timed out',
          durationMs: Date.now() - started,
        });
      }, remainingMs);
    });
    return await Promise.race([Promise.resolve(entry.check(checkOptions)), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function selectedNames(options: ReturnType<typeof parseArgs>['options']): Set<string> {
  if (options.only) return options.only;
  const all = new Set<string>([...ALL_CHECK_NAMES, ...options.checks]);
  if (options.strictUi) all.add('ui');
  if (options.strictContract || options.report) all.add('contract');
  if (options.alignment) all.add('alignment');
  if (options.strictRepo) all.add('repo');
  if (options.strictDb) all.add('db');
  for (const name of options.skip) all.delete(name);
  return all;
}

function printResult(result: CheckResult, verbose: boolean): void {
  const icon = result.ok ? '\u2713' : '\u2717';
  const seconds = (result.durationMs / 1000).toFixed(1);
  const suffix = result.detail ? ` — ${result.detail}` : result.ok ? '' : ' — failed';
  process.stdout.write(`${icon} ${result.name} (${seconds}s)${suffix}\n`);
  if (!result.ok || verbose || (result.detail && result.output) || ((result.name === 'contract' || result.name === 'alignment' || result.name === 'db' || result.name === 'walk') && result.output)) {
    if (result.output) {
      const indented = result.output.split('\n').map((line) => `    ${line}`).join('\n');
      process.stdout.write(`${indented}\n`);
    }
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === 'gallery') {
    return runGalleryCommand(argv.slice(1));
  }
  if (argv[0] === 'shell-ref') {
    return runShellReferenceCommand(argv.slice(1));
  }

  const { options, errors } = parseArgs(argv);

  if (options.help) {
    process.stdout.write(usage());
    return 0;
  }
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`af-verify: ${error}\n`);
    process.stderr.write(`\n${usage()}`);
    return 2;
  }
  if (options.reportCompare.length > 0) {
    try {
      const compared = compareAlignmentReportFiles(options.reportCompare) ??
        compareContractReportFiles(options.reportCompare);
      process.stdout.write(`${compared}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`af-verify: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  let wanted = selectedNames(options);
  // A Go or Python service has no package.json; only its catalogue answers, repository files, DB, and live URL checks can run.
  if (!existsSync(join(options.dir, 'package.json'))) {
    const allowed = new Set(['alignment', 'repo', 'db', 'oidc-roles', 'local-state', ...(options.url ? ['contract', 'http', 'mcp-events', 'shell', 'walk'] : [])]);
    const readsFiles = new Set([...wanted].filter((name) => allowed.has(name)));
    // `oidc-roles` and `local-state` run by default, so they alone have something to check only in a
    // service that uses OIDC or has a Dockerfile, compose file or spec.
    const repoRoot = options.repoRoot === undefined ? undefined : resolve(options.repoRoot);
    const nothing = !options.only && existsSync(options.dir) && [...readsFiles].every((name) =>
      (name === 'oidc-roles' && !scanOidcRoles(options.dir).oidc) ||
      (name === 'local-state' && checkLocalState(options.dir, { repoRoot }).files === 0));
    if (existsSync(options.dir) && readsFiles.size > 0 && !nothing) wanted = readsFiles;
    else {
      process.stderr.write(`af-verify: no package.json in ${options.dir}\n`);
      return 2;
    }
  }

  const runOptions: RunCommandOptions = {
    cwd: options.dir,
    timeoutMs: options.timeoutSeconds * 1000,
    verbose: options.verbose,
  };

  const built = buildChecks(options);
  const builtNames = new Set(built.map((entry) => entry.name));
  if (options.only) {
    for (const name of options.only) {
      if (builtNames.has(name)) continue;
      if (name === 'http' && !options.url) {
        process.stderr.write('af-verify: --only http requires --url <base-url>\n');
      } else if (name === 'mcp-events' && !options.url) {
        process.stderr.write('af-verify: --only mcp-events requires --url <base-url>\n');
      } else if (name === 'shell' && !options.url) {
        process.stderr.write('af-verify: --only shell requires --url <base-url>\n');
      } else if (name === 'tsc' && !existsSync(join(options.dir, 'tsconfig.json'))) {
        process.stderr.write(`af-verify: --only tsc requested, but no tsconfig.json in ${options.dir}\n`);
      } else {
        process.stderr.write(`af-verify: --only ${name} requested, but ${name} is not configured in ${options.dir}\n`);
      }
      return 2;
    }
  }

  const toRun = built.filter((entry) => wanted.has(entry.name));
  if (toRun.length === 0) {
    process.stderr.write('af-verify: no checks selected to run\n');
    return 2;
  }

  process.stdout.write(`af-verify: ${options.dir}\n`);
  const results: CheckResult[] = [];
  for (const entry of toRun) {
    const result = await runCheckWithDeadline(entry, runOptions);
    results.push(result);
    printResult(result, options.verbose);
  }

  const failed = results.filter((result) => !result.ok);
  const passed = results.length - failed.length;
  if (options.reportUnused) {
    const unusedReport = reportUnusedCoreParts(options.dir);
    if (unusedReport) process.stdout.write(`\n${unusedReport}\n`);
  }
  process.stdout.write(`\naf-verify: ${passed}/${results.length} checks passed\n`);
  return failed.length === 0 ? 0 : 1;
}

const invokedDirectly = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error) => {
      process.stderr.write(`af-verify: fatal: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(2);
    });
}
