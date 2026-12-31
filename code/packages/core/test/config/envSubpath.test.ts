import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { catalogue } from '../../src/contract/catalogue.js';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const SUBPATH = '@agent-fabric/core/config/env';
const READERS = [
  'getEnvBool',
  'getEnvBoolStrict',
  'getEnvInt',
  'getEnvIntStrict',
  'getEnvOrFile',
  'requireEnvOrFile',
];

// Needs the built package, like test/exports.test.ts.
describe('config/env subpath', () => {
  it('bundles without the database stack and runs without node_modules', async () => {
    const result = await build({
      stdin: { contents: `export * from '${SUBPATH}';`, resolveDir: packageRoot },
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      metafile: true,
      logLevel: 'silent',
    });

    const inputs = Object.keys(result.metafile.inputs).filter((path) => path !== '<stdin>');
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatch(/dist\/config\/env\.js$/);
    const code = result.outputFiles[0]!.text;
    expect(code.length).toBeLessThan(8_000);

    const dir = mkdtempSync(join(tmpdir(), 'env-subpath-'));
    try {
      writeFileSync(join(dir, 'env.mjs'), code);
      writeFileSync(join(dir, 'secret'), 'from-file\n');
      writeFileSync(
        join(dir, 'main.mjs'),
        `import * as env from './env.mjs';
console.log(JSON.stringify({
  names: Object.keys(env).sort(),
  value: env.getEnvOrFile('TOKEN', { TOKEN_FILE: process.argv[2] }),
  port: env.getEnvInt('PORT', 1, { PORT: '8080' }),
}));`,
      );
      const output = execFileSync(process.execPath, ['main.mjs', join(dir, 'secret')], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(JSON.parse(output)).toEqual({ names: READERS, value: 'from-file', port: 8080 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is cataloged with the env readers', () => {
    const entry = catalogue.find((item) => item.id === 'env-readers');
    expect(entry?.exports[SUBPATH]).toEqual(READERS);
  });
});
