#!/usr/bin/env node
/**
 * Copies the shippable base stylesheet to `dist/styles.css`, backing the
 * `@agent-fabric/core/styles.css` export. Runs as the final step of
 * `npm run build`.
 */
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/styles/styles.css', import.meta.url));
const distDir = fileURLToPath(new URL('../dist/', import.meta.url));
const target = fileURLToPath(new URL('../dist/styles.css', import.meta.url));

mkdirSync(distDir, { recursive: true });
copyFileSync(source, target);

// The font files styles.css names, with their licence.
const font = dirname(createRequire(import.meta.url).resolve('@fontsource-variable/montserrat/package.json'));
const fontsDir = join(distDir, 'fonts');
mkdirSync(fontsDir, { recursive: true });
for (const [, file] of readFileSync(source, 'utf8').matchAll(/url\('\.\/fonts\/([^']+)'\)/g)) {
  copyFileSync(join(font, 'files', file), join(fontsDir, file));
}
copyFileSync(join(font, 'LICENSE'), join(fontsDir, 'LICENSE'));
process.stdout.write('af: dist/styles.css and dist/fonts copied\n');