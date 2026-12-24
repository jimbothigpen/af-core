// esbuild drops module-level directives, which would turn the settings page into
// a Server Component in a Next.js App Router app.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DIRECTIVE = "'use client';";
const target = fileURLToPath(new URL('../dist/ui/index.js', import.meta.url));
const current = readFileSync(target, 'utf8');
if (!current.startsWith(DIRECTIVE)) writeFileSync(target, `${DIRECTIVE}\n${current}`);
