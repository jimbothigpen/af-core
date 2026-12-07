#!/usr/bin/env node
/**
 * Emits the suite icon set for this service into `public/` (build-time).
 *
 * - public/icon.svg                (any-size, crisp)
 * - public/icons/icon-{192,512}.png (manifest / maskable)
 *
 * Uses `@agent-fabric/core/icons` (server-only helpers) and writes nothing outside
 * `public/`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createIconPng, createIconSvg, createManifest } from '@agent-fabric/core/icons';

const SERVICE = process.env.SERVICE_NAME || 'af-template';
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
mkdirSync(`${publicDir}/icons`, { recursive: true });

writeFileSync(`${publicDir}/icon.svg`, createIconSvg(SERVICE, { size: 32 }));
for (const size of [192, 512]) {
  writeFileSync(`${publicDir}/icons/icon-${size}.png`, createIconPng(size));
}
writeFileSync(`${publicDir}/manifest.json`, JSON.stringify(createManifest(SERVICE), null, 2));
process.stdout.write(`af: icons written for ${SERVICE}\n`);
