#!/usr/bin/env node
/**
 * Copies the shippable base stylesheet to `dist/styles.css`, backing the
 * `@agent-fabric/core/styles.css` export. Runs as the final step of
 * `npm run build`.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src/styles/styles.css', import.meta.url));
const distDir = fileURLToPath(new URL('../dist/', import.meta.url));
const target = fileURLToPath(new URL('../dist/styles.css', import.meta.url));

mkdirSync(distDir, { recursive: true });
copyFileSync(source, target);
process.stdout.write('af: dist/styles.css copied\n');