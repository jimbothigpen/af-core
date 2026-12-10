import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ADAPTER_MARKER, ADAPTER_PACKAGE, adapterCheck, findAdapterViolations, __private } from '../src/adapters.js';

const roots: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-adapters-'));
  roots.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const ADAPTER_BODY = `// ${ADAPTER_MARKER}: thin adapter over ${ADAPTER_PACKAGE}.\nexport const x = 1;\n`;
const COPY_BODY = 'export const x = 1;\n';
const SCRUB_ONLY_BODY = `// af-verify-scrub-ignore\nexport const x = 1;\n`;

describe('findAdapterViolations', () => {
  it('is a no-op for a repo without adapter-path files', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'src/lib/db'), { recursive: true });
    writeFileSync(join(dir, 'src/lib/db/schema.ts'), COPY_BODY);
    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it('flags a full private copy at an adapter path', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'src/lib/auth'), { recursive: true });
    writeFileSync(join(dir, 'src/lib/auth/oidc.ts'), COPY_BODY);
    writeFileSync(join(dir, 'src/lib/auth/session.ts'), ADAPTER_BODY);
    const findings = findAdapterViolations(dir);
    expect(findings).toEqual([{ file: 'src/lib/auth/oidc.ts', reason: expect.stringContaining('not a core adapter') }]);
  });

  it('requires BOTH the marker and a core import; the scrub marker alone is not enough', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'src/lib/config'), { recursive: true });
    writeFileSync(join(dir, 'src/lib/config/secrets.ts'), SCRUB_ONLY_BODY);
    expect(findAdapterViolations(dir)).toHaveLength(1);
    writeFileSync(join(dir, 'src/lib/config/secrets.ts'), SCRUB_ONLY_BODY.replace('af-verify-scrub-ignore', ADAPTER_MARKER));
    expect(findAdapterViolations(dir)).toHaveLength(1);
    writeFileSync(join(dir, 'src/lib/config/secrets.ts'), ADAPTER_BODY);
    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it('accepts subpath core imports', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'src/lib/db'), { recursive: true });
    writeFileSync(join(dir, 'src/lib/db/client.ts'), `// ${ADAPTER_MARKER}\nimport { createDbClient } from '${ADAPTER_PACKAGE}/db';\nexport const ok = true;\n`);
    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it('is a no-op for src/lib/models/providers until Tier 3 (4.4) activates it', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'src/lib/models/providers/openai'), { recursive: true });
    writeFileSync(join(dir, 'src/lib/models/providers/openai/openaiLLM.ts'), COPY_BODY);
    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it('checks all spec-listed adapter files, including the wiki-only ones', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'src/lib/utils'), { recursive: true });
    writeFileSync(join(dir, 'src/lib/utils/urlSecurity.ts'), COPY_BODY);
    const findings = findAdapterViolations(dir);
    expect(findings.map((finding) => finding.file)).toEqual(['src/lib/utils/urlSecurity.ts']);
  });
});

describe('adapterCheck', () => {
  const RUN_OPTIONS = { cwd: '.', timeoutMs: 60_000, verbose: false };

  it('passes when clean and reports each violation when dirty', async () => {
    const clean = await adapterCheck(scratch())(RUN_OPTIONS);
    expect(clean.ok).toBe(true);
    expect(clean.name).toBe('adapters');

    const dir = scratch();
    mkdirSync(join(dir, 'src/lib/auth'), { recursive: true });
    writeFileSync(join(dir, 'src/lib/auth/apiKeys.ts'), COPY_BODY);
    const dirty = await adapterCheck(dir)(RUN_OPTIONS);
    expect(dirty.ok).toBe(false);
    expect(dirty.detail).toContain('1 non-adapter file');
    expect(dirty.output).toContain('src/lib/auth/apiKeys.ts');
  });

  it('checks only TypeScript adapter paths (the spec list)', () => {
    expect(__private.isAdapter(`// ${ADAPTER_MARKER}\nimport { x } from '${ADAPTER_PACKAGE}'`)).toBe(true);
    expect(__private.isAdapter(`import { x } from 'other-pkg'\n// ${ADAPTER_MARKER}`)).toBe(false);
  });
});
