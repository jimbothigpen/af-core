import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afPreset, serviceTailwindConfig } from '../../src/tailwind/index.js';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('@agent-fabric/core/tailwind serviceTailwindConfig', () => {
  it('returns the full configuration without extra content', () => {
    const config = serviceTailwindConfig();

    expect(config.darkMode).toEqual(['class', '[data-theme="dark"]']);
    expect(config.presets).toEqual([afPreset]);
    expect(config.content).toContain('./src/**/*.{ts,tsx}');
    expect(config.content).toContain(join(packageRoot, 'dist/ui/**/*.js'));
    expect(config.content).toContain(join(packageRoot, 'dist/next/**/*.js'));
    expect(config.plugins).toEqual([]);
  });

  it('appends extra content paths while keeping defaults and core files', () => {
    const config = serviceTailwindConfig({
      content: ['./app/**/*.{ts,tsx}', './components/**/*.tsx'],
    });

    expect(config.content).toContain('./src/**/*.{ts,tsx}');
    expect(config.content).toContain('./app/**/*.{ts,tsx}');
    expect(config.content).toContain('./components/**/*.tsx');
    expect(config.content).toContain(join(packageRoot, 'dist/ui/**/*.js'));
    expect(config.content).toContain(join(packageRoot, 'dist/next/**/*.js'));
  });

  it('loads @tailwindcss/typography when installed in the service workspace', () => {
    const fakeServiceDir = mkdtempSync(join(tmpdir(), 'af-tw-typo-'));
    tempDirs.push(fakeServiceDir);

    const typoDir = join(fakeServiceDir, 'node_modules', '@tailwindcss', 'typography');
    mkdirSync(typoDir, { recursive: true });
    writeFileSync(
      join(typoDir, 'package.json'),
      JSON.stringify({ name: '@tailwindcss/typography', main: 'index.js' }),
    );
    writeFileSync(join(typoDir, 'index.js'), 'module.exports = { __fakeTypography: true };\n');

    vi.spyOn(process, 'cwd').mockReturnValue(fakeServiceDir);

    const config = serviceTailwindConfig();
    expect(config.plugins).toEqual([{ __fakeTypography: true }]);
  });
});
