import { describe, expect, it } from 'vitest';
import { CHECK_NAMES, parseArgs, usage } from '../src/args.js';

describe('af-verify args', () => {
  it('defaults to the current directory with every check enabled', () => {
    const { options, errors } = parseArgs([]);
    expect(errors).toEqual([]);
    expect(options.dir).toBe(process.cwd());
    expect(options.skip.size).toBe(0);
    expect(options.only).toBeUndefined();
    expect(options.timeoutSeconds).toBe(600);
    expect(options.help).toBe(false);
  });

  it('enables strict checks by default', () => {
    const { options, errors } = parseArgs([]);
    expect(errors).toEqual([]);
    expect(options.strictUi).toBe(true);
    expect(options.strictUiTokens).toBe(true);
    expect(options.strictAdapters).toBe(true);
    expect(options.strictRepo).toBe(true);
    expect(options.strictContract).toBe(true);
  });

  it('parses a positional service directory', () => {
    const { options } = parseArgs(['./svc']);
    expect(options.dir).toBe('./svc');
  });

  it('parses --repo-root separately from the service directory', () => {
    const { options, errors } = parseArgs(['--repo-root', '/repo', '/repo/web']);
    expect(errors).toEqual([]);
    expect(options.repoRoot).toBe('/repo');
    expect(options.dir).toBe('/repo/web');
    expect(parseArgs(['--repo-root']).errors).toContain('--repo-root requires a value');
  });

  it('parses --url, --skip, --only, --scrub-dir and --timeout', () => {
    const { options, errors } = parseArgs([
      '--url', 'http://localhost:3000',
      '--skip', 'tsc,eslint',
      '--scrub-dir', '/a',
      '--scrub-dir', '/b',
      '--timeout', '120',
      '-v',
    ]);
    expect(errors).toEqual([]);
    expect(options.url).toBe('http://localhost:3000');
    expect([...options.skip].sort()).toEqual(['eslint', 'tsc']);
    expect(options.scrubDirs).toEqual(['/a', '/b']);
    expect(options.timeoutSeconds).toBe(120);
    expect(options.verbose).toBe(true);
  });

  it('parses --only', () => {
    const { options } = parseArgs(['--only', 'scrub,http']);
    expect([...(options.only ?? [])].sort()).toEqual(['http', 'scrub']);
  });

  it('rejects unknown checks in --skip/--only', () => {
    expect(parseArgs(['--skip', 'bogus']).errors[0]).toContain('Unknown check');
    expect(parseArgs(['--only', 'nope']).errors[0]).toContain('Unknown check');
  });

  it('parses the opt-in --checks flag and defaults to none', () => {
    expect(parseArgs([]).options.checks.size).toBe(0);
    const { options, errors } = parseArgs(['--checks', 'adapters']);
    expect(errors).toEqual([]);
    expect([...options.checks]).toEqual(['adapters']);
  });

  it('rejects unknown opt-in checks in --checks', () => {
    expect(parseArgs(['--checks', 'bogus']).errors[0]).toContain('Unknown opt-in check');
  });

  it('rejects an invalid --timeout and unknown options', () => {
    expect(parseArgs(['--timeout', '0']).errors[0]).toContain('positive number');
    expect(parseArgs(['--nope']).errors[0]).toContain('Unknown option');
  });

  it('rejects flags that require a value when none is given', () => {
    for (const flag of ['--url', '--skip', '--only', '--checks', '--scrub-dir', '--timeout']) {
      expect(parseArgs([flag]).errors.length, `expected error for ${flag}`).toBeGreaterThan(0);
    }
    expect(parseArgs(['--url', '--verbose']).errors.length).toBeGreaterThan(0);
    expect(parseArgs(['--only', '']).errors.length).toBeGreaterThan(0);
  });

  it('lists every check name in usage', () => {
    const text = usage();
    for (const name of CHECK_NAMES) expect(text).toContain(name);
    expect(text).toContain('--checks');
  });
});
