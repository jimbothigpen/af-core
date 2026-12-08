import { beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsup';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const builtCjs = join(packageRoot, 'dist/tailwind/index.cjs');
const builtDcts = join(packageRoot, 'dist/tailwind/index.d.cts');
const builtEsm = join(packageRoot, 'dist/tailwind/index.js');

// Tailwind/PostCSS configs are frequently CommonJS, so the subpath must be `require`-able.
// Build the tailwind entry on demand when `dist/` is absent (e.g. tests before `npm run build`).
beforeAll(async () => {
  if (existsSync(builtCjs)) return;
  await build({
    entry: { 'tailwind/index': join(packageRoot, 'src/tailwind/index.ts') },
    outDir: join(packageRoot, 'dist'),
    format: ['esm', 'cjs'],
    target: 'node22',
    dts: true,
    splitting: false,
    treeshake: true,
    silent: true,
  });
}, 60_000);

describe('@agent-fabric/core/tailwind CommonJS build', () => {
  const require = createRequire(import.meta.url);

  it('emits ESM, CJS, and both declaration flavours', () => {
    expect(existsSync(builtEsm)).toBe(true);
    expect(existsSync(builtCjs)).toBe(true);
    expect(existsSync(builtDcts)).toBe(true);
  });

  it('exposes tokens and the preset through require()', () => {
    const cjs = require('@agent-fabric/core/tailwind') as Record<string, unknown>;
    const preset = cjs.afPreset as { theme: { extend: unknown } };
    expect(preset.theme.extend).toBe(cjs.afTheme);
    expect(cjs.afColors).toMatchObject({
      light: cjs.lightColors,
      dark: cjs.darkColors,
      accent: cjs.accentColors,
      status: cjs.statusColors,
    });
    expect((cjs.fontFamily as { sans: string[] }).sans[0]).toBe('var(--font-montserrat)');
    expect(cjs.iconPalette).toBeTypeOf('object');
  });
});