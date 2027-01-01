import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageDir = fileURLToPath(new URL('../../', import.meta.url));
const adoptionDir = fileURLToPath(new URL('../../../../../docs/adoption/', import.meta.url));

// Needs `npm run build`, which copies the guides into the package.
describe('published @agent-fabric/core', () => {
  it('packs every docs/adoption/*.md, unchanged', () => {
    const guides = readdirSync(adoptionDir).filter((name) => name.endsWith('.md')).sort();
    expect(guides.length).toBeGreaterThan(0);

    const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: packageDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    // npm 11 prints an array, npm 12 an object keyed by package name.
    const [result] = Object.values(JSON.parse(output) as Record<string, { files: { path: string }[] }>);
    const packed = result!.files.map((file) => file.path).filter((path) => path.startsWith('docs/adoption/'));

    expect(packed.sort()).toEqual(guides.map((name) => `docs/adoption/${name}`));
    for (const name of guides) {
      expect(readFileSync(`${packageDir}docs/adoption/${name}`, 'utf8')).toBe(
        readFileSync(`${adoptionDir}${name}`, 'utf8'),
      );
    }
  });
});
