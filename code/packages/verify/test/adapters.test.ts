import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ADAPTER_MARKER,
  ADAPTER_PACKAGE,
  MAX_ADAPTER_LINES,
  adapterCheck,
  findAdapterViolations,
  importsCore,
  isCoreSpecifier,
  __private,
} from '../src/adapters.js';

const roots: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-adapters-'));
  roots.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function adapterBody(extra = ''): string {
  return [
    `// ${ADAPTER_MARKER}: thin adapter over ${ADAPTER_PACKAGE}.`,
    `import { createDbClient } from '${ADAPTER_PACKAGE}/db';`,
    'export const ok = true;',
    extra,
  ].join('\n') + '\n';
}

const COPY_BODY = 'export const x = 1;\n';
const SCRUB_ONLY_BODY = '// af-verify-scrub-ignore\nexport const x = 1;\n';

/** Writes a file and returns its repo relative path. */
function write(dir: string, rel: string, body: string): void {
  mkdirSync(join(dir, rel, '..'), { recursive: true });
  writeFileSync(join(dir, rel), body);
}

describe('H3 import detection', () => {
  it('accepts the package and its subpaths', () => {
    expect(isCoreSpecifier(ADAPTER_PACKAGE)).toBe(true);
    expect(isCoreSpecifier(`${ADAPTER_PACKAGE}/db`)).toBe(true);
    expect(isCoreSpecifier(`${ADAPTER_PACKAGE}-foo`)).toBe(false);
    expect(isCoreSpecifier('@agent-fabric/coreutils')).toBe(false);
    expect(isCoreSpecifier('other-pkg')).toBe(false);
  });

  it('detects real import, side-effect import and export-from', () => {
    expect(importsCore(`import { a } from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`import { a } from '${ADAPTER_PACKAGE}/auth';`)).toBe(true);
    expect(importsCore(`import '${ADAPTER_PACKAGE}/styles.css';`)).toBe(true);
    expect(importsCore(`export { a } from '${ADAPTER_PACKAGE}/ui';`)).toBe(true);
  });

  it('ignores mentions inside comments and strings', () => {
    expect(importsCore(`// import { a } from '${ADAPTER_PACKAGE}';`)).toBe(false);
    expect(importsCore(`/* import { a } from '${ADAPTER_PACKAGE}'; */`)).toBe(false);
    expect(importsCore(`const s = "from '${ADAPTER_PACKAGE}'";`)).toBe(false);
    expect(importsCore(`const p = '@agent-fabric/core/db';`)).toBe(false);
  });

  it('rejects lookalike package names', () => {
    expect(importsCore(`import { a } from '${ADAPTER_PACKAGE}-foo';`)).toBe(false);
    expect(importsCore(`import { a } from '@agent-fabric/coreutils';`)).toBe(false);
    expect(importsCore(`import { a } from '@agent-fabric/corex/db';`)).toBe(false);
  });
});

describe('findAdapterViolations', () => {
  it('is a no-op for a repo without adapter-path files', () => {
    const dir = scratch();
    write(dir, 'src/lib/db/schema.ts', COPY_BODY);
    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it('flags a full private copy at an adapter path', () => {
    const dir = scratch();
    write(dir, 'src/lib/auth/oidc.ts', COPY_BODY);
    write(dir, 'src/lib/auth/session.ts', adapterBody());
    expect(findAdapterViolations(dir)).toEqual([
      { file: 'src/lib/auth/oidc.ts', reason: expect.stringContaining('not a core adapter') },
    ]);
  });

  it('requires BOTH the marker and a real core import', () => {
    const dir = scratch();
    write(dir, 'src/lib/config/secrets.ts', SCRUB_ONLY_BODY);
    expect(findAdapterViolations(dir)).toHaveLength(1);
    write(dir, 'src/lib/config/secrets.ts', SCRUB_ONLY_BODY.replace('af-verify-scrub-ignore', ADAPTER_MARKER));
    expect(findAdapterViolations(dir)).toHaveLength(1);
    write(dir, 'src/lib/config/secrets.ts', `// ${ADAPTER_MARKER}\n// import { a } from '${ADAPTER_PACKAGE}';\nexport const x = 1;\n`);
    expect(findAdapterViolations(dir)).toHaveLength(1);
    write(dir, 'src/lib/config/secrets.ts', adapterBody());
    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it('rejects a lookalike package import', () => {
    const dir = scratch();
    write(
      dir,
      'src/lib/auth/apiKeys.ts',
      `// ${ADAPTER_MARKER}\nimport { a } from '${ADAPTER_PACKAGE}-foo';\nexport const x = 1;\n`,
    );
    expect(findAdapterViolations(dir)).toHaveLength(1);
  });

  it(`enforces the <=${MAX_ADAPTER_LINES}-line adapter limit`, () => {
    const dir = scratch();
    const padding = Array.from({ length: MAX_ADAPTER_LINES }, (_, i) => `// pad ${i}`).join('\n');
    write(dir, 'src/lib/db/client.ts', adapterBody(padding));
    const findings = findAdapterViolations(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.reason).toContain('max 50');
  });

  it('is a no-op for src/lib/models/providers until Tier 3 (4.4) activates it', () => {
    const dir = scratch();
    write(dir, 'src/lib/models/providers/openai/openaiLLM.ts', COPY_BODY);
    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it('checks all spec-listed adapter files, including the wiki-only ones', () => {
    const dir = scratch();
    write(dir, 'src/lib/utils/urlSecurity.ts', COPY_BODY);
    expect(findAdapterViolations(dir).map((finding) => finding.file)).toEqual(['src/lib/utils/urlSecurity.ts']);
  });
});

describe('adapterCheck', () => {
  const RUN_OPTIONS = { cwd: '.', timeoutMs: 60_000, verbose: false };

  it('passes when clean and reports each violation when dirty', async () => {
    const clean = await adapterCheck(scratch())(RUN_OPTIONS);
    expect(clean.ok).toBe(true);
    expect(clean.name).toBe('adapters');

    const dir = scratch();
    write(dir, 'src/lib/auth/apiKeys.ts', COPY_BODY);
    const dirty = await adapterCheck(dir)(RUN_OPTIONS);
    expect(dirty.ok).toBe(false);
    expect(dirty.detail).toContain('1 non-adapter file');
    expect(dirty.output).toContain('src/lib/auth/apiKeys.ts');
  });

  it('treats the spec fixture (marker + real import) as an adapter', () => {
    expect(__private.maskSource(`import { x } from '${ADAPTER_PACKAGE}'`).strings).toEqual([ADAPTER_PACKAGE]);
  });
});