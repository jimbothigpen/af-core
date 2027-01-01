import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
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
  it('executes a symlinked CLI entrypoint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-link-'));
    try {
      const source = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
      const bundle = join(dir, 'cli.mjs');
      const build = spawnSync(fileURLToPath(import.meta.resolve('esbuild/bin/esbuild')), [source, '--bundle', '--platform=node', '--format=esm', `--outfile=${bundle}`], { encoding: 'utf8' });
      expect(build.status, build.stderr).toBe(0);
      const link = join(dir, 'af-verify');
      symlinkSync(bundle, link);
      const help = spawnSync(process.execPath, [link, '--help'], { encoding: 'utf8' });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('--url');
      const invalid = spawnSync(process.execPath, [link, '--skip', 'bogus'], { encoding: 'utf8' });
      expect(invalid.status).toBe(2);
      expect(invalid.stderr).toContain('Unknown check');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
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
    const { code, stderr } = await capture(() => main(['--skip', 'repo', dir]));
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

  it('scrubs the repository root when --repo-root is passed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'af-verify-cli-root-'));
    const web = join(root, 'web');
    try {
      mkdirSync(join(root, '.github/workflows'), { recursive: true });
      mkdirSync(web, { recursive: true });
      writeFileSync(join(web, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      writeFileSync(join(web, 'index.ts'), 'export const ok = 1;\n');
      writeFileSync(join(root, '.github/workflows/ci.yml'), `env:\n  HOST: "${['10', '9', '9', '9'].join('.')}"\n`);
      const { code, stdout } = await capture(() => main(['--only', 'scrub', '--repo-root', root, web]));
      expect(code).toBe(1);
      expect(stdout).toContain('\u2717 scrub');
      expect(stdout).toContain('private-lan-ip');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scrubs a nested git service as well as its repository root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'af-verify-cli-nested-'));
  const web = join(root, 'web');
  try {
    mkdirSync(join(web, 'src'), { recursive: true });
    writeFileSync(join(web, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    for (const cwd of [root, web]) {
      expect(spawnSync('git', ['init', '--quiet'], { cwd }).status).toBe(0);
    }
    writeFileSync(join(web, 'src/bad.ts'), `const host = "${['10', '9', '9', '9'].join('.')}";\n`);
    const serviceOnly = await capture(() => main([web, '--only', 'scrub']));
    expect(serviceOnly.code).toBe(1);
    const both = await capture(() => main([web, '--repo-root', root, '--only', 'scrub']));
    expect(both.code).toBe(1);
    expect(both.stdout).toContain('private-lan-ip');
    writeFileSync(join(web, 'src/bad.ts'), 'export const ok = 1;\n');
    writeFileSync(join(root, 'bad.ts'), `const host = "${['10', '9', '9', '9'].join('.')}";\n`);
    const rootOnly = await capture(() => main([web, '--repo-root', root, '--only', 'scrub']));
    expect(rootOnly.code).toBe(1);
    expect(rootOnly.stdout).toContain('private-lan-ip');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not run the adapters check by default (opt-in until swaps land)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    mkdirSync(join(dir, 'src/lib/auth'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    writeFileSync(join(dir, 'src/lib/auth/oidc.ts'), 'export const x = 1;\n');
    const { code, stdout } = await capture(() => main(['--skip', 'ui,contract,repo', dir]));
    expect(code).toBe(0);
    expect(stdout).not.toContain('adapters');
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs ui, contract, and repo checks by default unless skipped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      const { code, stdout } = await capture(() => main([dir]));
      expect(code).toBe(1);
      expect(stdout).toContain('ui (');
      expect(stdout).toContain('contract (');
      expect(stdout).toContain('repo (');

      const skipped = await capture(() => main(['--skip', 'ui,contract,repo', dir]));
      expect(skipped.code).toBe(0);
      expect(skipped.stdout).not.toContain('ui (');
      expect(skipped.stdout).not.toContain('contract (');
      expect(skipped.stdout).not.toContain('repo (');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the adapters check with --checks adapters and fails on a private copy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    mkdirSync(join(dir, 'src/lib/auth'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    writeFileSync(join(dir, 'src/lib/auth/oidc.ts'), 'export const x = 1;\n');
    const { code, stdout } = await capture(() => main(['--checks', 'adapters', dir]));
    expect(code).toBe(1);
    expect(stdout).toContain('\u2717 adapters');
    expect(stdout).toContain('src/lib/auth/oidc.ts');
    rmSync(dir, { recursive: true, force: true });
  });

  it('exits 2 when --only http is passed without --url', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      const { code, stderr } = await capture(() => main(['--only', 'http', dir]));
      expect(code).toBe(2);
      expect(stderr).toContain('--url');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 when --only tsc is passed without tsconfig.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      const { code, stderr } = await capture(() => main(['--only', 'tsc', dir]));
      expect(code).toBe(2);
      expect(stderr).toContain('tsconfig');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 when a flag is passed without a value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      const { code, stderr } = await capture(() => main([dir, '--url']));
      expect(code).toBe(2);
      expect(stderr.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 2 on an empty run when all checks are skipped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      const { code, stderr } = await capture(() =>
        main(['--skip', 'tsc,eslint,test,build,scrub,tool-prefix,supplied,oidc-roles,settings-sections,model-roles,agent-surfaces,local-state,http,ui,contract,repo', dir]),
      );
      expect(code).toBe(2);
      expect(stderr.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails --timeout 1 against an unresponsive server in under 3s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-verify-cli-'));
    const server = createServer((_req, _res) => {
      // Intentionally never respond.
    });
    server.unref();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const url = `http://127.0.0.1:${address.port}`;

    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      const started = Date.now();
      const { code } = await capture(() => main(['--only', 'http', '--url', url, '--timeout', '1', dir]));
      const elapsedMs = Date.now() - started;
      expect(code).toBe(1);
      expect(elapsedMs).toBeLessThan(3000);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});