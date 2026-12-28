import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { captureSuiteGallery, runGalleryCommand } from '../src/gallery.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = process.env.AF_RUN_SCRATCH || '/tmp';
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createRouteStatusPlaywright(statusByPath: Record<string, number>) {
  return {
    chromium: {
      async launch() {
        return {
          async newPage() {
            return {
              async setViewportSize() {},
              async emulateMedia() {},
              async goto(url: string) {
                const pathname = new URL(url).pathname;
                const status = statusByPath[pathname] ?? 404;
                return { status: () => status };
              },
              async evaluate() {
                return undefined as never;
              },
              async screenshot(opts: { path: string }) {
                writeFileSync(opts.path, Buffer.from('PNG'));
                return Buffer.from('PNG');
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };
}

describe('gallery /states 404 handling', () => {
  it('tells the user how to enable /states when /states returns 404', async () => {
    const outDir = join(makeTempDir('af-verify-gallery-'), 'out');
    const playwright = createRouteStatusPlaywright({
      '/settings': 200,
      '/assistant': 200,
      '/users': 200,
      '/states': 404,
    });

    await expect(
      captureSuiteGallery({
        baseUrl: 'http://127.0.0.1:3000',
        outDir,
        playwright,
      }),
    ).rejects.toThrow(/AF_STATES_PAGE=true/);
  });

  it('prints a clear message without a stack trace when CLI hits /states 404', async () => {
    const cliPath = resolve(import.meta.dirname, '..', 'dist', 'cli.js');
    if (!existsSync(cliPath)) {
      throw new Error(`Expected built CLI at ${cliPath}`);
    }

    const server = createServer((req, res) => {
      if (req.url === '/settings' || req.url === '/assistant' || req.url === '/users') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>ok</body></html>');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('Not Found');
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const dir = makeTempDir('af-verify-gallery-cli-');
    const copiedCli = join(dir, 'cli.mjs');
    copyFileSync(cliPath, copiedCli);
    const nodeModules = join(dir, 'node_modules', 'playwright');
    mkdirSync(nodeModules, { recursive: true });
    writeFileSync(
      join(nodeModules, 'package.json'),
      JSON.stringify({ name: 'playwright', type: 'module', main: 'index.mjs' }),
    );
    writeFileSync(
      join(nodeModules, 'index.mjs'),
      `import { writeFileSync } from 'node:fs';
export const chromium = {
  async launch() {
    return {
      async newPage() {
        return {
          async setViewportSize() {},
          async emulateMedia() {},
          async goto(url) {
            const res = await fetch(url);
            return { status: () => res.status };
          },
          async evaluate() { return undefined; },
          async screenshot(opts) {
            writeFileSync(opts.path, Buffer.from('PNG'));
            return Buffer.from('PNG');
          },
          async close() {},
        };
      },
      async close() {},
    };
  },
};
`,
    );

    const outDir = join(dir, 'gallery-out');
    try {
      let exitCode = 0;
      let stderr = '';
      try {
        await execFileAsync(process.execPath, [copiedCli, 'gallery', '--url', baseUrl, '--out', outDir], {
          encoding: 'utf8',
        });
      } catch (err) {
        const execErr = err as { code?: number; stderr?: string };
        exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
        stderr = execErr.stderr ?? '';
      }
      expect(exitCode).toBe(2);
      expect(stderr).toContain('AF_STATES_PAGE=true');
      expect(stderr).not.toMatch(/^\s+at\s+/m);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('succeeds when /states returns 200', async () => {
    const outDir = join(makeTempDir('af-verify-gallery-ok-'), 'out');
    const playwright = createRouteStatusPlaywright({
      '/settings': 200,
      '/assistant': 200,
      '/users': 200,
      '/states': 200,
    });

    const code = await runGalleryCommand(['--url', 'http://127.0.0.1:3000', '--out', outDir], {
      playwright,
    });
    expect(code).toBe(0);
    expect(existsSync(join(outDir, 'index.html'))).toBe(true);
  });
});
