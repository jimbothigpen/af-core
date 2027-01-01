#!/usr/bin/env node
/**
 * Copies the repository's adoption and upgrade guides (`docs/adoption/*.md`) to
 * `docs/adoption/` in this package, so the published tarball carries them. The
 * copy is generated and ignored by git; edit the guides at the repository root.
 * Runs as part of `npm run build`.
 */
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../../../docs/adoption/', import.meta.url));
const target = fileURLToPath(new URL('../docs/adoption/', import.meta.url));

const guides = readdirSync(source).filter((name) => name.endsWith('.md'));
if (!guides.length) throw new Error(`no guides found in ${source}`);
// Start empty, so a renamed or removed guide does not stay in the package.
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const name of guides) copyFileSync(join(source, name), join(target, name));
process.stdout.write(`af: ${guides.length} guides copied to docs/adoption\n`);
