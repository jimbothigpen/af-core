import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { catalogue, internal } from '../../src/contract/index.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const coreRoot = resolve(testDir, '../..');
const modelsRoot = resolve(coreRoot, '../models');

interface PackageJson {
  name: string;
  exports: Record<string, string | { import?: string; default?: string }>;
}

async function loadPackageExports(pkgRoot: string): Promise<Map<string, Set<string>>> {
  const pkg = JSON.parse(readFileSync(resolve(pkgRoot, 'package.json'), 'utf8')) as PackageJson;
  const result = new Map<string, Set<string>>();

  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const relFile = typeof target === 'string' ? target : (target.import ?? target.default);
    if (!relFile || !relFile.endsWith('.js')) continue;

    const importPath = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
    const absFile = resolve(pkgRoot, relFile);
    const mod = (await import(pathToFileURL(absFile).href)) as Record<string, unknown>;
    result.set(importPath, new Set(Object.keys(mod)));
  }

  return result;
}

describe('contract catalogue', () => {
  it('defines valid catalogue entries and internal exclusions', () => {
    expect(Array.isArray(catalogue)).toBe(true);
    expect(catalogue.length).toBeGreaterThan(0);
    expect(Array.isArray(internal)).toBe(true);

    const seenIds = new Set<string>();
    for (const entry of catalogue) {
      expect(entry.id.trim().length, 'entry.id must be non-empty').toBeGreaterThan(0);
      expect(seenIds.has(entry.id), `duplicate catalogue id: ${entry.id}`).toBe(false);
      seenIds.add(entry.id);

      expect(entry.area.trim().length, `${entry.id}: area must be non-empty`).toBeGreaterThan(0);
      expect(entry.title.trim().length, `${entry.id}: title must be non-empty`).toBeGreaterThan(0);
      expect(entry.appliesWhen.trim().length, `${entry.id}: appliesWhen must be non-empty`).toBeGreaterThan(0);
      expect(typeof entry.required, `${entry.id}: required must be boolean`).toBe('boolean');
      if (entry.everyService !== undefined) {
        expect(typeof entry.everyService, `${entry.id}: everyService must be boolean`).toBe('boolean');
      }
      expect(Array.isArray(entry.replaces), `${entry.id}: replaces must be an array`).toBe(true);
      for (const pattern of entry.replaces) {
        expect(pattern.trim().length, `${entry.id}: replaces item must be non-empty`).toBeGreaterThan(0);
      }

      const paths = Object.keys(entry.exports);
      expect(paths.length, `${entry.id}: exports must have at least one import path`).toBeGreaterThan(0);
      for (const path of paths) {
        const names = entry.exports[path] ?? [];
        expect(names.length, `${entry.id}: exports[${path}] must be non-empty`).toBeGreaterThan(0);
        for (const name of names) {
          expect(name.trim().length, `${entry.id}: export name under ${path} must be non-empty`).toBeGreaterThan(0);
        }
      }
    }

    for (const item of internal) {
      expect(item.path.trim().length, 'internal.path must be non-empty').toBeGreaterThan(0);
      expect(item.name.trim().length, `internal.name under ${item.path} must be non-empty`).toBeGreaterThan(0);
      expect(item.reason.trim().length, `internal.reason for ${item.path}#${item.name} must be non-empty`).toBeGreaterThan(0);
    }
  });

  it('covers every real export of @agent-fabric/core and @agent-fabric/models exactly once with no stale names', async () => {
    const coreExports = await loadPackageExports(coreRoot);
    const modelsExports = await loadPackageExports(modelsRoot);
    const realExports = new Map<string, Set<string>>([...coreExports, ...modelsExports]);

    const claimed = new Map<string, string>();
    const duplicates: string[] = [];
    const unknown: string[] = [];

    const claim = (path: string, name: string, owner: string): void => {
      const key = `${path}#${name}`;
      const existing = claimed.get(key);
      if (existing !== undefined) {
        duplicates.push(`${key} (in both ${existing} and ${owner})`);
      } else {
        claimed.set(key, owner);
      }

      const realSet = realExports.get(path);
      if (!realSet || !realSet.has(name)) {
        unknown.push(`${key} (referenced by ${owner})`);
      }
    };

    for (const entry of catalogue) {
      for (const [path, names] of Object.entries(entry.exports)) {
        for (const name of names) {
          claim(path, name, `catalogue:${entry.id}`);
        }
      }
    }

    for (const item of internal) {
      claim(item.path, item.name, 'internal');
    }

    const missing: string[] = [];
    for (const [path, names] of realExports) {
      for (const name of names) {
        const key = `${path}#${name}`;
        if (!claimed.has(key)) {
          missing.push(key);
        }
      }
    }

    expect(duplicates, `Duplicate exports:\n${duplicates.join('\n')}`).toEqual([]);
    expect(unknown, `Non-existent exports:\n${unknown.join('\n')}`).toEqual([]);
    expect(missing, `Uncatalogued exports:\n${missing.join('\n')}`).toEqual([]);
  });
});
