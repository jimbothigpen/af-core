import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface PackageManifest {
  name: string;
  exports: Record<string, unknown>;
}

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const workspaceRoot = resolve(packageRoot, '../..');

function readJsExportSpecifiers(manifestPath: string): string[] {
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest;
  return Object.entries(pkg.exports)
    .filter(
      ([subpath, target]) =>
        !subpath.endsWith('.css') && !(typeof target === 'string' && target.endsWith('.css')),
    )
    .map(([subpath]) => (subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`));
}

function loadAllExportsInCjsChild(specifiers: string[]): void {
  const tempDir = mkdtempSync(join(workspaceRoot, '.tmp-exports-test-'));
  const scriptPath = join(tempDir, 'load-exports.cjs');

  const script = `
const specifiers = JSON.parse(process.argv[2]);

(async () => {
  for (const spec of specifiers) {
    const cjsMod = require(spec);
    if (!cjsMod || typeof cjsMod !== 'object') {
      throw new Error(\`require(\${spec}) did not return a module object\`);
    }
    const esmMod = spec.endsWith('.json')
      ? await import(spec, { with: { type: 'json' } })
      : await import(spec);
    if (!esmMod || typeof esmMod !== 'object') {
      throw new Error(\`import(\${spec}) did not return a module object\`);
    }
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

  try {
    writeFileSync(scriptPath, script, 'utf8');
    execFileSync(process.execPath, [scriptPath, JSON.stringify(specifiers)], {
      cwd: workspaceRoot,
      encoding: 'utf8',
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('package exports ESM + CJS compatibility', () => {
  it.each([
    { name: '@agent-fabric/core', manifestPath: join(packageRoot, 'package.json') },
    { name: '@agent-fabric/models', manifestPath: resolve(packageRoot, '../models/package.json') },
  ])('loads every $name export via import and require from a CommonJS file', ({ manifestPath }) => {
    const specifiers = readJsExportSpecifiers(manifestPath);
    expect(specifiers.length).toBeGreaterThan(0);
    loadAllExportsInCjsChild(specifiers);
  });
});
