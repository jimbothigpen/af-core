import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readJson(relative: string) {
  return JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
}

// A consumer on the current core must end up with one copy of it, not a second
// older one nested under models.
describe('@agent-fabric/models manifest', () => {
  const models = readJson('../package.json');
  const core = readJson('../../core/package.json');

  it('depends on the current core minor, as a dependency and not a peer', () => {
    const [major, minor] = core.version.split('.');
    expect(models.dependencies['@agent-fabric/core']).toBe(`^${major}.${minor}.0`);
    expect(models.peerDependencies?.['@agent-fabric/core']).toBeUndefined();
  });

  it('has no nested core in the workspace lockfile', () => {
    const lock = readJson('../../../package-lock.json');
    expect(lock.packages['packages/models/node_modules/@agent-fabric/core']).toBeUndefined();
  });

  it('resolves core from the workspace, not from a nested registry copy', () => {
    // The same upward node_modules walk that Node does for an import from models.
    let dir = fileURLToPath(new URL('..', import.meta.url));
    while (!existsSync(join(dir, 'node_modules/@agent-fabric/core'))) dir = dirname(dir);
    expect(realpathSync(join(dir, 'node_modules/@agent-fabric/core'))).toBe(
      realpathSync(fileURLToPath(new URL('../../core', import.meta.url))),
    );
  });

  it('exports ./ui and ./http, with react as optional peers ^18 || ^19', () => {
    expect(Object.keys(models.exports)).toEqual(expect.arrayContaining(['./ui', './http']));
    for (const name of ['react', 'react-dom']) {
      expect(models.peerDependencies[name]).toBe('^18.0.0 || ^19.0.0');
      expect(models.peerDependenciesMeta[name]).toEqual({ optional: true });
    }
  });

  it('ships the ui entry as a client module', () => {
    const built = new URL('../dist/ui/index.js', import.meta.url);
    if (existsSync(built)) expect(readFileSync(built, 'utf8').startsWith("'use client';")).toBe(true);
  });
});
