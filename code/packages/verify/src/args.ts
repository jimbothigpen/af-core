/**
 * Command-line argument parsing for `af-verify`.
 *
 * Deliberately tiny (no dependency) so the CLI stays self-contained.
 */

export type ServiceMode = 'auto' | 'next' | 'single-package' | 'non-next';
export const SERVICE_MODES = ['auto', 'next', 'single-package', 'non-next'] as const;

export interface CliOptions {
  /** Service directory to verify (defaults to `process.cwd()`). */
  dir: string;
/** Repository root for the repo check when the code root is a subfolder (defaults to `dir`). */
repoRoot?: string;
  /** Running service base URL for the HTTP contract checks. */
  url?: string;
  /** Cookie file for authenticated browser checks (`--checks shell`) and the contract probes. */
  cookieFile?: string;
  /** Directory to save `--checks shell` screenshots. */
  shellShot?: string;
  /** With `--only walk`: start the built service in `dir` with an empty database. */
  localBuild: boolean;
  /** With `--only walk`: also run the steps that leave something behind. */
  write: boolean;
  /** With `--only walk --local`: walk over the API only, with the web interface switched off. */
  api: boolean;
  /** With `--only walk`: name under which the walked service reaches this machine. */
  fakeHost?: string;
  /** Checks to skip, comma-separated: `tsc,eslint,test,build,scrub,tool-prefix,supplied,oidc-roles,settings-sections,model-roles,agent-surfaces,local-state,adapters,http,mcp-events`. */
  skip: Set<string>;
  /** Only run these checks (comma-separated; overrides `--skip`). */
  only?: Set<string>;
  /** Additional opt-in checks to enable (comma-separated), e.g. `adapters,ui`. */
  checks: Set<string>;
  /** Fail `adapters` check on R01-R25 copy findings instead of warning. */
  strictAdapters: boolean;
  /** Service layout mode for adapter copy detection (`auto`, `next`, `single-package`, `non-next`). */
  mode: ServiceMode;
  /** Fail `ui` check on raw Tailwind color or arbitrary-size classes. */
  strictUiTokens: boolean;
  /** Fail `ui` check on all strict suite UI rules. */
  strictUi: boolean;
  /** Check the service against core's contract (settings names, HTTP answers, MCP tools). */
  strictContract: boolean;
  strictDb: boolean;
  dbUrlFile?: string;
  dbFile?: string;
  /** Print the contract table: rule, kept, broken, excepted. */
  report: boolean;
  /** Check the repository's files against the service standard. */
  strictRepo: boolean;
  /** Answer every entry of core's catalogue for this service. */
  alignment: boolean;
  /** With `--alignment`: file for the JSON report. */
  alignmentReport?: string;
  /** Saved `--report` outputs to print side by side. */
  reportCompare: string[];
  /** Print unused `@agent-fabric/core` screens, settings sections, handlers, and helpers without failing. */
  reportUnused: boolean;
  /** Extra directory to scrub in addition to the service dir. */
  scrubDirs: string[];
  verbose: boolean;
  /** Per-check timeout in seconds (default 600). */
  timeoutSeconds: number;
  help: boolean;
}

export const ALL_CHECK_NAMES = ['tsc', 'eslint', 'test', 'build', 'scrub', 'tool-prefix', 'supplied', 'oidc-roles', 'settings-sections', 'model-roles', 'agent-surfaces', 'local-state', 'http', 'mcp-events'] as const;
/** Opt-in checks, excluded from the default gate until their service swaps land. */
export const OPT_IN_CHECK_NAMES = ['adapters', 'ui', 'shell', 'contract', 'alignment', 'repo', 'db', 'walk', 'standalone'] as const;
export const CHECK_NAMES = [...ALL_CHECK_NAMES, ...OPT_IN_CHECK_NAMES] as const;

function parseCommaSet(value: string | undefined): Set<string> | undefined {
  if (!value) return undefined;
  return new Set(
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

function takeOptionValue(
  argv: readonly string[],
  index: number,
  flag: string,
  errors: string[],
  allowLeadingDash = false,
): { value: string | undefined; nextIndex: number } {
  const next = argv[index + 1];
  if (next === undefined || next === '' || (!allowLeadingDash && next.startsWith('-'))) {
    errors.push(`${flag} requires a value`);
    return { value: undefined, nextIndex: index };
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseArgs(argv: readonly string[]): { options: CliOptions; errors: string[] } {
  const options: CliOptions = {
    dir: process.cwd(),
    skip: new Set(),
    checks: new Set(),
    strictAdapters: true,
    mode: 'auto',
    strictUiTokens: true,
    strictUi: true,
    reportUnused: false,
    strictContract: true,
    strictDb: false,
    report: false,
    alignment: false,
    strictRepo: true,
    reportCompare: [],
    scrubDirs: [],
    verbose: false,
    timeoutSeconds: 600,
    help: false,
    localBuild: false,
    write: false,
    api: false,
  };
  const errors: string[] = [];
  const positionals: string[] = [];
  // With `--alignment`, `--report` names a file; without it, it stays a switch.
  const alignment = argv.includes('--alignment');

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--verbose':
      case '-v':
        options.verbose = true;
        break;
      case '--url': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.url = res.value;
        break;
      }
      case '--cookie-file': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.cookieFile = res.value;
        break;
      }
      case '--local':
        options.localBuild = true;
        break;
      case '--write':
        options.write = true;
        break;
      case '--api':
        options.api = true;
        break;
      case '--fake-host': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.fakeHost = res.value;
        break;
      }
      case '--shell-shot': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.shellShot = res.value;
        break;
      }
      case '--skip': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) {
          const set = parseCommaSet(res.value);
          if (set && set.size > 0) options.skip = set;
          else errors.push(`${arg} requires at least one check name`);
        }
        break;
      }
      case '--only': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) {
          const set = parseCommaSet(res.value);
          if (set && set.size > 0) options.only = set;
          else errors.push(`${arg} requires at least one check name`);
        }
        break;
      }
      case '--checks': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) {
          const set = parseCommaSet(res.value);
          if (set && set.size > 0) options.checks = set;
          else errors.push(`${arg} requires at least one check name`);
        }
        break;
      }
      case '--strict-adapters':
        options.strictAdapters = true;
        break;
      case '--mode': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) {
          if ((SERVICE_MODES as readonly string[]).includes(res.value)) {
            options.mode = res.value as ServiceMode;
          } else {
            errors.push(`--mode must be one of ${SERVICE_MODES.join(', ')}, received "${res.value}"`);
          }
        }
        break;
      }
      case '--strict-ui-tokens':
        options.strictUiTokens = true;
        break;
      case '--strict-ui':
        options.strictUi = true;
        break;
      case '--strict-contract':
        options.strictContract = true;
        break;
      case '--strict-repo':
        options.strictRepo = true;
        break;
      case '--strict-db':
        options.strictDb = true;
        break;
      case '--db-url-file': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.dbUrlFile = res.value;
        break;
      }
      case '--db-file': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.dbFile = res.value;
        break;
      }
      case '--alignment':
        options.alignment = true;
        break;
      case '--report': {
        if (!alignment) {
          options.report = true;
          break;
        }
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.alignmentReport = res.value;
        if (argv.includes('--strict-contract')) options.report = true;
        break;
      }
      case '--report-compare': {
        const first = options.reportCompare.length;
        // Every following argument up to the next option is a file.
        while (argv[i + 1] !== undefined && argv[i + 1] !== '' && !argv[i + 1]!.startsWith('-')) {
          i += 1;
          options.reportCompare.push(...argv[i]!.split(',').filter(Boolean));
        }
        if (options.reportCompare.length === first) errors.push(`${arg} requires a value`);
        break;
      }
      case '--report-unused':
        options.reportUnused = true;
        break;
      case '--scrub-dir': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.scrubDirs.push(res.value);
        break;
      }
      case '--repo-root': {
        const res = takeOptionValue(argv, i, arg, errors);
        i = res.nextIndex;
        if (res.value !== undefined) options.repoRoot = res.value;
        break;
      }
      case '--timeout': {
        const res = takeOptionValue(argv, i, arg, errors, true);
        i = res.nextIndex;
        if (res.value !== undefined) {
          const value = Number(res.value);
          if (Number.isFinite(value) && value > 0) options.timeoutSeconds = value;
          else errors.push(`--timeout must be a positive number, received "${res.value}"`);
        }
        break;
      }
      default:
        if (arg.startsWith('--')) errors.push(`Unknown option: ${arg}`);
        else positionals.push(arg);
    }
  }

  if (positionals.length > 0) options.dir = positionals.join(' ');
  for (const name of options.skip) {
    if (!(CHECK_NAMES as readonly string[]).includes(name)) errors.push(`Unknown check in --skip: "${name}"`);
  }
  if (options.only) {
    for (const name of options.only) {
      if (!(CHECK_NAMES as readonly string[]).includes(name)) errors.push(`Unknown check in --only: "${name}"`);
    }
  }
  for (const name of options.checks) {
    if (!(OPT_IN_CHECK_NAMES as readonly string[]).includes(name)) {
      errors.push(`Unknown opt-in check in --checks: "${name}"`);
    }
  }
  const walkEnabled = options.only?.has('walk') || options.checks.has('walk');
  if (!walkEnabled && (options.localBuild || options.write || options.fakeHost !== undefined)) {
    errors.push('--local, --write and --fake-host require --only walk or --checks walk');
  }
  if (options.api && !walkEnabled) errors.push('--api requires --only walk or --checks walk');
  else if (options.api && (!options.localBuild || options.url !== undefined)) errors.push('--api needs --local, without --url');
  const dbEnabled = options.strictDb || options.only?.has('db') || options.checks.has('db');
  if (options.dbUrlFile !== undefined && options.dbFile !== undefined) {
    errors.push('--db-url-file and --db-file are mutually exclusive');
  }
  if (dbEnabled) {
    if (options.dbUrlFile === undefined && options.dbFile === undefined) {
      errors.push('db requires exactly one of --db-url-file <file> or --db-file <file>');
    }
  } else if (options.dbUrlFile !== undefined || options.dbFile !== undefined) {
    errors.push('--db-url-file and --db-file require --strict-db, --only db, or --checks db');
  }
  return { options, errors };
}

export function usage(): string {
  return [
    'af-verify — pre-release verification gate for Agent Fabric services',
    '',
    'Usage: af-verify [options] <serviceDir>',
    '',
    'Options:',
    '  --url <base-url>       Running service URL for the HTTP contract checks.',
    '  --cookie-file <file>   Cookie file for authenticated checks (--checks shell, --strict-contract).',
    '  --shell-shot <dir>     Save --checks shell screenshots into <dir>.',
    '  --local                With --only walk: start the built service in <serviceDir> with an empty database.',
    '  --api                  With --only walk --local: walk over the API alone (UI_ENABLED=false, no browser).',
    '  --write                With --only walk --url: also run the steps that leave something behind.',
    '  --fake-host <name>     With --only walk: name under which the service reaches this machine.',
    '  --skip <names>         Comma-separated checks to skip (tsc,eslint,test,build,scrub,tool-prefix,supplied,oidc-roles,settings-sections,model-roles,agent-surfaces,local-state,http,mcp-events,ui,contract,repo).',
    '  --only <names>         Only run these checks (overrides --skip).',
    '  --checks <names>       Enable opt-in checks (adapters, ui, shell, contract, alignment, repo, db, walk, standalone).',
    '  --strict-adapters      Fail adapters check on R01-R25 copy findings instead of warning (default).',
    '  --mode <mode>          Service layout mode (auto, next, single-package, non-next).',
    '  --strict-ui-tokens     Fail ui check on raw Tailwind color or arbitrary size classes (default).',
    '  --strict-ui            Enable strict suite UI contract checks (layout, components, tailwind, css; default).',
    '  --strict-contract      Check settings names, error answers and, with --url, HTTP and MCP against core (default).',
    '  --strict-db            Enable the db check; requires exactly one database file source.',
    '  --db-url-file <file>   Read the database URL from <file> (relative to serviceDir).',
    '  --db-file <file>       SQLite database file (relative to serviceDir); excludes --db-url-file.',
    '  --report               Print the contract table: rule, kept, broken, excepted (implies --strict-contract).',
    '  --strict-repo          Check the repository files against the service standard (rules 1-4, 9, 11; default).',
    '  --repo-root <dir>      Repository root for repository files and CI when <serviceDir> is a subfolder (mixed-language).',
    '  --alignment            Answer every entry of core\'s catalogue: used, own version, no place (af-verify.json).',
    '  --report <file>        With --alignment: write the report as JSON.',
    '  --report-compare <files>  Print saved --report outputs of several services side by side.',
    '  --report-unused        Print unused @agent-fabric/core screens, settings sections, and helpers without failing.',
    '  --scrub-dir <dir>      Extra directory to scrub (repeatable).',
    '  --timeout <seconds>    Per-check timeout (default 600).',
    '  -v, --verbose          Print command output on success.',
    '  -h, --help             Show this help.',
    '',
  ].join('\n');
}
