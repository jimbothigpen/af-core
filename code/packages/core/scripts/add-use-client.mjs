#!/usr/bin/env node
/**
 * Re-adds the `"use client"` directive to the built `@agent-fabric/core/ui` entry.
 *
 * esbuild drops module-level directives when bundling, which would turn the
 * shared React components into Server Components in a Next.js App Router app.
 * Runs as the final step of `npm run build`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DIRECTIVE = "'use client';";
const targets = ['../dist/ui/index.js', '../dist/next/index.js', '../dist/next/shell-client.js'];

for (const rel of targets) {
  const target = fileURLToPath(new URL(rel, import.meta.url));
  const current = readFileSync(target, 'utf8');
  if (!current.startsWith(DIRECTIVE)) {
    writeFileSync(target, `${DIRECTIVE}\n${current}`);
  }
  process.stdout.write(`af: ${DIRECTIVE} ensured in ${rel.replace(/^\.\.\//, '')}\n`);
}
