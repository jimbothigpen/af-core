import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { blockedAddressRanges } from '../../src/net/index.js';

interface RangeEntry {
  cidr: string;
  reason: string;
}

interface BlockedAddressRangesFile {
  version: string;
  ipv4: RangeEntry[];
  ipv6: RangeEntry[];
}

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const workspaceRoot = resolve(packageRoot, '../..');
const distFile = join(packageRoot, 'dist/net/blocked-address-ranges.json');
const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  version: string;
  exports: Record<string, unknown>;
};

beforeAll(() => {
  if (existsSync(distFile)) return;
  execFileSync(process.execPath, [join(packageRoot, 'scripts/write-address-ranges.mjs')], {
    stdio: 'ignore',
  });
}, 30_000);

describe('@agent-fabric/core/net/blocked-address-ranges.json', () => {
  it('exports ./net/blocked-address-ranges.json from package.json', () => {
    expect(packageJson.exports['./net/blocked-address-ranges.json']).toBe(
      './dist/net/blocked-address-ranges.json',
    );
  });

  it('ships dist/net/blocked-address-ranges.json with version, reasons, and exact blockedAddressRanges', () => {
    expect(existsSync(distFile)).toBe(true);
    const parsed = JSON.parse(readFileSync(distFile, 'utf8')) as BlockedAddressRangesFile;

    expect(parsed.version).toBe(packageJson.version);
    expect(Array.isArray(parsed.ipv4)).toBe(true);
    expect(Array.isArray(parsed.ipv6)).toBe(true);

    for (const entry of [...parsed.ipv4, ...parsed.ipv6]) {
      expect(typeof entry.cidr).toBe('string');
      expect(entry.cidr.length).toBeGreaterThan(0);
      expect(typeof entry.reason).toBe('string');
      expect(entry.reason.trim().length).toBeGreaterThan(0);
    }

    for (const entry of parsed.ipv4) {
      expect(entry.cidr).not.toContain(':');
    }
    for (const entry of parsed.ipv6) {
      expect(entry.cidr).toContain(':');
    }

    const fileRanges = [...parsed.ipv4, ...parsed.ipv6].map((entry) => entry.cidr);
    expect(fileRanges).toEqual([...blockedAddressRanges]);
  });

  it('resolves and imports by package path in plain Node (ESM and CJS)', () => {
    const esmOutput = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "import data from '@agent-fabric/core/net/blocked-address-ranges.json' with { type: 'json' };",
          'const resolved = import.meta.resolve("@agent-fabric/core/net/blocked-address-ranges.json");',
          'process.stdout.write(JSON.stringify({ resolved, count: data.ipv4.length + data.ipv6.length, version: data.version }));',
        ].join('\n'),
      ],
      { cwd: workspaceRoot, encoding: 'utf8' },
    );
    const esm = JSON.parse(esmOutput) as { resolved: string; count: number; version: string };
    expect(esm.resolved.endsWith('/dist/net/blocked-address-ranges.json')).toBe(true);
    expect(esm.count).toBe(blockedAddressRanges.length);
    expect(esm.version).toBe(packageJson.version);

    const cjsOutput = execFileSync(
      process.execPath,
      [
        '-e',
        [
          "const data = require('@agent-fabric/core/net/blocked-address-ranges.json');",
          "const resolved = require.resolve('@agent-fabric/core/net/blocked-address-ranges.json');",
          'process.stdout.write(JSON.stringify({ resolved, count: data.ipv4.length + data.ipv6.length, version: data.version }));',
        ].join('\n'),
      ],
      { cwd: workspaceRoot, encoding: 'utf8' },
    );
    const cjs = JSON.parse(cjsOutput) as { resolved: string; count: number; version: string };
    expect(cjs.resolved.endsWith('/dist/net/blocked-address-ranges.json')).toBe(true);
    expect(cjs.count).toBe(blockedAddressRanges.length);
    expect(cjs.version).toBe(packageJson.version);
  });
});
