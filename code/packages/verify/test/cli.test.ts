import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.js';

async function capture(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await fn();
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe('af-verify CLI', () => {
  it('prints usage with --help and exits 0', async () => {
    const { code, stdout } = await capture(() => main(['--help']));
    expect(code).toBe(0);
    expect(stdout).toContain('af-verify');
    expect(stdout).toContain('--url');
  });

  it('exits 2 on invalid arguments', async () => {
    const { code, stderr } = await capture(() => main(['--skip', 'bogus']));
    expect(code).toBe(2);
    expect(stderr).toContain('Unknown check');
  });

  it('exits 2 when the directory has no package.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    const { code, stderr } = await capture(() => main([dir]));
    expect(code).toBe(2);
    expect(stderr).toContain('no package.json');
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs only the scrub check and passes on a clean package', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    writeFileSync(join(dir, 'index.ts'), 'export const ok = 1;\n');
    const { code, stdout } = await capture(() => main(['--only', 'scrub', dir]));
    expect(code).toBe(0);
    expect(stdout).toContain('\u2713 scrub');
    expect(stdout).toContain('1/1 checks passed');
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails the scrub check on a private IP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    writeFileSync(join(dir, 'bad.ts'), `const host = "${['10', '9', '9', '9'].join('.')}";\n`);
    const { code, stdout } = await capture(() => main(['--only', 'scrub', dir]));
    expect(code).toBe(1);
    expect(stdout).toContain('\u2717 scrub');
    expect(stdout).toContain('private-lan-ip');
    rmSync(dir, { recursive: true, force: true });
  });
});