import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

describe('@agent-fabric/core manifest', () => {
  it.each(['react', 'react-dom'])('accepts %s 18 and 19 as an optional peer', (name) => {
    expect(pkg.peerDependencies[name]).toBe('^18.0.0 || ^19.0.0');
    expect(pkg.peerDependenciesMeta[name]).toEqual({ optional: true });
  });
});
