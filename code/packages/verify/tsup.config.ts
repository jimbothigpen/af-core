import { cpSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: ['esm'],
  // One file: `cli.js` runs when copied alone, also with the walks loaded on demand.
  splitting: false,
  target: 'node22',
  dts: false,
  clean: true,
  sourcemap: true,
  // The template files `--strict-repo` compares with, so it needs no network.
  onSuccess: async () => {
    for (const file of ['Dockerfile', '.github/workflows/ci.yml', 'eslint.config.mjs', 'shared-versions.json']) {
      mkdirSync(dirname(`dist/standard/${file}`), { recursive: true });
      cpSync(`../../template/${file}`, `dist/standard/${file}`);
    }
  },
  banner: { js: '#!/usr/bin/env node' },
});
