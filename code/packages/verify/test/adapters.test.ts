import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ADAPTER_MARKER,
  ADAPTER_PACKAGE,
  COPY_RULES,
  MAX_ADAPTER_LINES,
  adapterCheck,
  findAdapterViolations,
  importsCore,
  isAdapter,
  isCoreSpecifier,
  __private,
} from '../src/adapters.js';
import { parseArgs } from '../src/args.js';
import { main } from '../src/cli.js';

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
    'export const ok = createDbClient;',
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

  it('masks regex literals containing comment/string characters before a real import', () => {
    const sameLineRegexes = [
      String.raw`const r1 = /[//]/;`,
      String.raw`const r2 = /[/*]/;`,
      String.raw`const r3 = /a\/*b/;`,
      String.raw`const r4 = /'/;`,
      String.raw`const r5 = /"/;`,
      'const r6 = /`/;',
      String.raw`const r7 = /a\/b/;`,
      String.raw`const r8 = /[/]a[\/\]/]b/gi;`,
      String.raw`function f() { return /[//][/*]'"` + '`' + String.raw`\/[/]/m; }`,
    ];
    for (const prefix of sameLineRegexes) {
      expect(importsCore(`${prefix} import { a } from '${ADAPTER_PACKAGE}';`)).toBe(true);
      expect(importsCore(`${prefix}\nimport { a } from '${ADAPTER_PACKAGE}';`)).toBe(true);
    }
  });

  it('masks regex literals after a real import and ignores core mentions inside regex literals', () => {
    const afterImport = [
      `import { a } from '${ADAPTER_PACKAGE}';`,
      String.raw`const r1 = /[//][/*]'"/;`,
      'const r2 = /`[/]`/g;',
      String.raw`const r3 = /a\/b[\/]/i;`,
    ].join('\n');
    expect(importsCore(afterImport)).toBe(true);

    const escapedPkg = ADAPTER_PACKAGE.replace('/', String.raw`\/`);
    const fakeInRegex =
      `const r = /import { a } from '${escapedPkg}'; ` +
      String.raw`[//] [/*] \/ ' " ` +
      '`' +
      String.raw` [/]/gi;`;
    expect(importsCore(fakeInRegex)).toBe(false);
    expect(__private.maskSource(fakeInRegex).strings).toEqual([]);
  });

  it('treats division after expressions as division and still strips trailing comments', () => {
    const divCases = [
      `const x = a / b // import { a } from '${ADAPTER_PACKAGE}';`,
      `const x = (a + b) / c // import { a } from '${ADAPTER_PACKAGE}';`,
      `const x = arr[0] / 2 // import { a } from '${ADAPTER_PACKAGE}';`,
      `const x = fn() / 2 // import { a } from '${ADAPTER_PACKAGE}';`,
      `const x = i++ / 2 // import { a } from '${ADAPTER_PACKAGE}';`,
      `const x = obj.return / 2 // import { a } from '${ADAPTER_PACKAGE}';`,
    ];
    for (const source of divCases) {
      expect(importsCore(source)).toBe(false);
      expect(__private.maskSource(source).text).not.toContain('import');
    }
  });

  it('handles JSX/TSX tags and fragments without treating closing tags as regex literals', () => {
    const jsxAndLeftPad = "const a = <b>x</b>; import y from 'left-pad';";
    const masked = __private.maskSource(jsxAndLeftPad);
    expect(masked.strings).toEqual(['left-pad']);
    expect(masked.text).toContain('import y from \u00010\u0002');
    expect(importsCore(jsxAndLeftPad)).toBe(false);

    expect(importsCore(`const a = <b>x</b>; import y from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`const a = <>x</>; import y from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`const a = <div />; import y from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`const a = <b>' " // /*</b>; import y from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`const a = <Comp re={/['"]/.source} />; import y from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`const a = <div>import y from '${ADAPTER_PACKAGE}';</div>;`)).toBe(false);
  });

  it('disambiguates regex literals after block statements without corrupting subsequent strings', () => {
    const regexAfterBlock = "if (x) {}\n/['\"]/.test(s); const z = 'q';";
    const masked = __private.maskSource(regexAfterBlock);
    expect(masked.strings).toEqual(['q']);
    expect(masked.text).not.toContain("'");
    expect(importsCore(regexAfterBlock)).toBe(false);

    expect(importsCore(`if (x) {}\n/['"]/.test(s); import y from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`const a = <b>x</b>;\n/['"]/.test(s); import y from '${ADAPTER_PACKAGE}';`)).toBe(true);
  });

  it('handles TypeScript generics, angle-bracket assertions, and chained division', () => {
    const generics = [
      'function foo<T>(x: T) { return x; }',
      'const r = foo<number>(1) / 2;',
      `import y from '${ADAPTER_PACKAGE}';`,
    ].join('\n');
    expect(importsCore(generics)).toBe(true);

    expect(importsCore(`const x = <number>y; import a from '${ADAPTER_PACKAGE}';`, 'src/a.ts')).toBe(true);
    expect(importsCore(`const x = <number>y; import a from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`const fn = <T>(x: T) => x / 2; import a from '${ADAPTER_PACKAGE}';`)).toBe(true);
    expect(importsCore(`const x = a / b / c; // import a from '${ADAPTER_PACKAGE}';`)).toBe(false);
  });

  it('masks template literal text while scanning embedded expressions and preserving braces', () => {
    const withExpr = [
      `const t = \`a \${x / 2 /* import a from '${ADAPTER_PACKAGE}' */} mid \${\`nested\`} b\`;`,
      `import y from '${ADAPTER_PACKAGE}';`,
    ].join('\n');
    const masked = __private.maskSource(withExpr);
    expect(masked.strings).toEqual([ADAPTER_PACKAGE]);
    expect(importsCore(withExpr)).toBe(true);

    expect(importsCore(`const t = \`import a from '${ADAPTER_PACKAGE}'\`;`)).toBe(false);
    expect(importsCore(`import \`${ADAPTER_PACKAGE}\`;`)).toBe(false);
  });

  it('masks comments and JSDoc while preserving line and column positions', () => {
    const src = [
      '/**',
      ` * @import { x } from '${ADAPTER_PACKAGE}'`,
      ` * import y from '${ADAPTER_PACKAGE}';`,
      ' */',
      `const r = /a\\/b/; // import z from '${ADAPTER_PACKAGE}'`,
      `import { real } from '${ADAPTER_PACKAGE}';`,
    ].join('\n');
    const masked = __private.maskSource(src);
    expect(masked.strings).toEqual([ADAPTER_PACKAGE]);
    expect(masked.text.split('\n')).toHaveLength(src.split('\n').length);
    expect(masked.text.indexOf('import { real }')).toBe(src.indexOf('import { real }'));
    expect(importsCore(src)).toBe(true);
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

describe('R01-R25 copy detection, exceptions, and service modes', () => {
  const RUN_OPTIONS = { cwd: '.', timeoutMs: 60_000, verbose: false };

  it('defines copy rules covering every topic from R01 to R25', () => {
    const topics = new Set(COPY_RULES.map((rule) => rule.topic));
    for (let i = 1; i <= 25; i += 1) {
      const topic = `R${String(i).padStart(2, '0')}`;
      expect(topics.has(topic), `missing rule for ${topic}`).toBe(true);
    }
    for (const rule of COPY_RULES) {
      expect(rule.filePatterns.length).toBeGreaterThan(0);
      expect(rule.exportedNames.length).toBeGreaterThan(0);
      expect(rule.coreReplacement.length).toBeGreaterThan(0);
    }
  });

  it('finds a copy as a warning by default and as an error with --strict-adapters', async () => {
    const dir = scratch();
    write(dir, 'package.json', JSON.stringify({ name: 'svc', version: '1.0.0', dependencies: { next: '16.0.0' } }));
    write(dir, 'src/lib/security/csrf.ts', 'export function assertCsrf() { return true; }\n');

    const findings = findAdapterViolations(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: 'src/lib/security/csrf.ts',
      topic: 'R01',
      severity: 'warning',
    });
    expect(findings[0]?.reason).toContain('@agent-fabric/core/auth');

    const warnResult = await adapterCheck(dir)(RUN_OPTIONS);
    expect(warnResult.ok).toBe(true);
    expect(warnResult.output).toContain('[warning]');
    expect(warnResult.output).toContain('src/lib/security/csrf.ts');

    const strictResult = await adapterCheck(dir, { strictAdapters: true })(RUN_OPTIONS);
    expect(strictResult.ok).toBe(false);
    expect(strictResult.output).toContain('[error]');
    expect(strictResult.output).toContain('src/lib/security/csrf.ts');

    expect(parseArgs(['--strict-adapters']).options.strictAdapters).toBe(true);
    const exitStrict = await main(['--checks', 'adapters', '--strict-adapters', dir]);
    expect(exitStrict).toBe(1);
  });

  it('accepts an allowed exception with a reason in af-verify.json and rejects one without a reason', () => {
    const dir = scratch();
    write(dir, 'package.json', JSON.stringify({ name: 'svc', version: '1.0.0' }));
    write(dir, 'src/lib/auth/csrf.ts', 'export function assertCsrf() { return true; }\n');
    write(dir, 'src/lib/ops/logger.ts', 'export function createLogger() { return console; }\n');
    write(
      dir,
      'af-verify.json',
      JSON.stringify({
        adapters: {
          exceptions: [
            { file: 'src/lib/auth/csrf.ts', reason: 'Webhook route requires custom header bypass' },
            { file: 'src/lib/ops/logger.ts', reason: '   ' },
          ],
        },
      }),
    );

    const findings = findAdapterViolations(dir);
    expect(findings.map((f) => f.file)).toEqual(['src/lib/ops/logger.ts']);
  });

  it('does not report a thin adapter that matches a copy rule pattern and export', () => {
    const dir = scratch();
    write(dir, 'package.json', JSON.stringify({ name: 'svc', version: '1.0.0' }));
    write(
      dir,
      'src/lib/auth/csrf.ts',
      [
        `// ${ADAPTER_MARKER}: thin re-export`,
        `export { assertCsrf } from '${ADAPTER_PACKAGE}/auth';`,
      ].join('\n') + '\n',
    );

    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it('finds copies in single-package and non-Next services outside src/lib', async () => {
    const dir = scratch();
    write(dir, 'package.json', JSON.stringify({ name: 'worker-svc', version: '1.0.0' }));
    write(dir, 'src/csrf.ts', 'export const assertCsrf = () => true;\n');

    const autoFindings = findAdapterViolations(dir);
    expect(autoFindings.map((f) => f.file)).toEqual(['src/csrf.ts']);

    const explicitFindings = findAdapterViolations(dir, { mode: 'non-next', strictAdapters: true });
    expect(explicitFindings).toHaveLength(1);
    expect(explicitFindings[0]?.severity).toBe('error');

    expect(parseArgs(['--mode', 'single-package']).options.mode).toBe('single-package');
    expect(parseArgs(['--mode', 'non-next']).options.mode).toBe('non-next');
    expect(parseArgs(['--mode', 'bogus']).errors[0]).toContain('--mode');

    const exitSingle = await main(['--only', 'adapters', '--mode', 'single-package', '--strict-adapters', dir]);
    expect(exitSingle).toBe(1);
  });
});
describe('own password hashing and custom session stores', () => {
  function findings(rel: string, body: string, strictAdapters = false) {
    const dir = scratch();
    write(dir, rel, body);
    return findAdapterViolations(dir, { strictAdapters });
  }

  it.each([
    ['named import', "import { scrypt } from 'node:crypto';\nexport const hash = scrypt;\n"],
    ['renamed sync import', "import { scryptSync as kdf } from 'crypto';\nexport const hash = () => kdf('a', 'b', 64);\n"],
    ['namespace access', "import * as crypto from 'node:crypto';\nexport const hash = () => crypto.scryptSync('a', 'b', 64);\n"],
    ['default access', "import crypto from 'node:crypto';\nexport const hash = () => crypto.scryptSync('a', 'b', 64);\n"],
    ['require', "const { scrypt } = require('node:crypto');\nmodule.exports = { scrypt };\n"],
    ['scrypt package', "import { scrypt } from '@noble/hashes/scrypt';\nexport const hash = scrypt;\n"],
  ])('flags own scrypt use (%s)', (_name, body) => {
    const found = findings('src/lib/users.ts', body);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ file: 'src/lib/users.ts', topic: 'R05', severity: 'warning' });
    expect(found[0]?.reason).toContain('hashPassword');
  });

  it.each([
    ['implements SessionStore', 'export class PgStore implements SessionStore {}\n'],
    ['named class', 'export class RedisSessionStore { async revoke(id: string) {} }\n'],
    ['typed object', 'export const store: SessionStore = { async get() { return null; } };\n'],
    ['satisfies', 'export const store = { async get() { return null; } } satisfies SessionStore;\n'],
    ['typed factory', 'export function open(): SessionStore { return { async get() { return null; } }; }\n'],
    ['named factory', 'export const createSessionStore = () => ({ async revoke() {} });\n'],
  ])('flags a custom session store (%s)', (_name, body) => {
    const found = findings('src/lib/store.ts', body);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ file: 'src/lib/store.ts', topic: 'R02', severity: 'warning' });
    expect(found[0]?.reason).toContain('createSqlSessionStore');
  });

  it('fails the check under strict adapters, even for a marked adapter', () => {
    const body = adapterBody("import { scryptSync } from 'node:crypto';\nexport const k = scryptSync;");
    const found = findings('src/lib/secretsKey.ts', body, true);
    expect(found).toHaveLength(1);
    expect(found[0]?.severity).toBe('error');
  });

  it('accepts core-backed code and unrelated names', () => {
    const clean = [
      "import { createSqlSessionStore, hashPassword, type SessionStore } from '@agent-fabric/core/auth';\nexport function createSessionStore(db: never): SessionStore { return createSqlSessionStore(db); }\nexport const h = hashPassword;\n",
      "import { createHash } from 'node:crypto';\n// scrypt is handled by core\nexport const note = 'scrypt';\nexport const h = createHash;\n",
      "import type { ScryptOptions } from 'node:crypto';\nexport type O = ScryptOptions;\n",
      'export const useSessionStore = () => ({ open: true });\n',
      'export function read(store: SessionStore) { return store; }\n',
    ];
    for (const body of clean) expect(findings('src/lib/thing.ts', body, true)).toEqual([]);
  });

  it('honours an af-verify.json exception', () => {
    const dir = scratch();
    write(dir, 'src/lib/kdf.ts', "import { scryptSync } from 'node:crypto';\nexport const k = scryptSync;\n");
    write(dir, 'af-verify.json', JSON.stringify({ adapters: { exceptions: [{ file: 'src/lib/kdf.ts', reason: 'encryption key, not a password' }] } }));
    expect(findAdapterViolations(dir, { strictAdapters: true })).toEqual([]);
  });

  it('keeps the template free of its own hashing and session stores', () => {
    expect(findAdapterViolations(join(__dirname, '../../../template'), { strictAdapters: true })).toEqual([]);
  });
});

describe('consolidated auth and audit modules', () => {
  it.each([
    'src/lib/auth/apiKeyRoutes.ts',
    'src/lib/auth/csrf.ts',
    'src/lib/auth/mode.ts',
    'src/lib/auth/actor.ts',
    'src/lib/auth/audit.ts',
    'src/lib/auth/auditRoutes.ts',
    'src/lib/db/audit.ts',
  ])('requires %s to be an adapter', (file) => {
    const dir = scratch();
    write(dir, file, COPY_BODY);
    expect(findAdapterViolations(dir)).toMatchObject([{ file }]);
    write(dir, file, adapterBody());
    expect(findAdapterViolations(dir)).toEqual([]);
  });

  it.each([
    ['src/server/apiKeyRoutes.ts', 'createApiKeyRoutes', 'R06'],
    ['src/server/apiKeys.ts', 'createDbApiKeyStore', 'R06'],
    ['src/server/csrf.ts', 'checkLoginCsrfAndMediaType', 'R01'],
    ['src/server/auth/mode.ts', 'resolveAuthMode', 'R04'],
    ['src/server/auth/actor.ts', 'createActor', 'R04'],
    ['src/server/audit.ts', 'recordAudit', 'R21'],
    ['src/server/audit.ts', 'listAudit', 'R21'],
    ['src/server/auditRoutes.ts', 'createAuditRoutes', 'R21'],
  ])('finds a copy in %s exporting %s', (file, name, topic) => {
    const dir = scratch();
    write(dir, file, `export function ${name}() {}\n`);
    expect(findAdapterViolations(dir, { strictAdapters: true })).toMatchObject([{ file, topic }]);
  });

  it('passes the shipped template in strict mode', () => {
    const template = fileURLToPath(new URL('../../../template', import.meta.url));
    expect(findAdapterViolations(template, { strictAdapters: true })).toEqual([]);
  });
});

describe('path-agnostic and AST/behavioural adapter detection', () => {
  it('flags renamed copy files even when the filename does not match COPY_RULES filePatterns', () => {
    const dir = scratch();
    write(
      dir,
      'src/lib/caller-credentials.ts',
      "export function authenticateApiKey(key: string) { return key.startsWith('af_live_'); }\n",
    );
    write(
      dir,
      'src/lib/request-guard.ts',
      'export function assertCsrf() { return true; }\n',
    );
    const found = findAdapterViolations(dir, { strictAdapters: true });
    expect(found.map((f) => ({ file: f.file, topic: f.topic }))).toEqual([
      { file: 'src/lib/caller-credentials.ts', topic: 'R06' },
      { file: 'src/lib/request-guard.ts', topic: 'R01' },
    ]);
  });

  it('flags renamed exported functions via AST/import/behavioural matching', () => {
    const dir = scratch();
    write(
      dir,
      'src/lib/caller-credentials.ts',
      [
        "import { createHash, timingSafeEqual } from 'node:crypto';",
        'export function checkCallerCreds(raw: string, expectedHash: Buffer) {',
        "  if (!raw.startsWith('af_live_')) return false;",
        "  const digest = createHash('sha256').update(raw).digest();",
        '  return timingSafeEqual(digest, expectedHash);',
        '}',
      ].join('\n') + '\n',
    );
    write(
      dir,
      'src/lib/origin-checker.ts',
      [
        'export function verifyCallerOrigin(req: Request) {',
        "  const origin = req.headers.get('origin');",
        "  const fetchSite = req.headers.get('sec-fetch-site');",
        "  if (req.method === 'POST' && !origin && fetchSite !== 'same-origin') {",
        "    return new Response('forbidden', { status: 403 });",
        '  }',
        '  return null;',
        '}',
      ].join('\n') + '\n',
    );
    write(
      dir,
      'src/lib/user-kdf.ts',
      [
        "import { pbkdf2Sync } from 'node:crypto';",
        "export function deriveUserSecret(pw: string, salt: string) { return pbkdf2Sync(pw, salt, 100000, 64, 'sha512'); }",
      ].join('\n') + '\n',
    );
    write(
      dir,
      'src/lib/token-jar.ts',
      [
        "import { createHmac } from 'node:crypto';",
        'export function issueAuthCookie(userId: string, secret: string) {',
        "  const sig = createHmac('sha256', secret).update(userId).digest('hex');",
        '  return `session=${userId}.${sig}; HttpOnly; SameSite=Lax; Path=/`;',
        '}',
      ].join('\n') + '\n',
    );

    const found = findAdapterViolations(dir, { strictAdapters: true });
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: 'src/lib/caller-credentials.ts', topic: 'R06' }),
        expect.objectContaining({ file: 'src/lib/origin-checker.ts', topic: 'R01' }),
        expect.objectContaining({ file: 'src/lib/user-kdf.ts', topic: 'R05' }),
        expect.objectContaining({ file: 'src/lib/token-jar.ts', topic: 'R02' }),
      ]),
    );
  });

  it('rejects a non-delegating af-verify-adapter comment with an unused core import', () => {
    const fakeAdapter = [
      `// ${ADAPTER_MARKER}: claims to be an adapter`,
      `import { createDbClient } from '${ADAPTER_PACKAGE}/db';`,
      'export function customQuery() { return []; }',
    ].join('\n') + '\n';

    expect(isAdapter(fakeAdapter, 'src/lib/db/client.ts')).toBe(false);

    const dir = scratch();
    write(dir, 'src/lib/db/client.ts', fakeAdapter);
    write(
      dir,
      'src/lib/caller-credentials.ts',
      [
        `// ${ADAPTER_MARKER}: fake adapter`,
        `import { authenticateApiKey } from '${ADAPTER_PACKAGE}/auth';`,
        "export function verifyCallerCreds(key: string) { return key.startsWith('af_live_'); }",
      ].join('\n') + '\n',
    );

    const found = findAdapterViolations(dir, { strictAdapters: true });
    expect(found.map((f) => f.file)).toEqual([
      'src/lib/db/client.ts',
      'src/lib/caller-credentials.ts',
    ]);
  });

  it('accepts genuine re-export and delegating adapters', () => {
    const reexport = [
      `// ${ADAPTER_MARKER}: re-export`,
      `export { assertCsrf } from '${ADAPTER_PACKAGE}/auth';`,
    ].join('\n') + '\n';
    const delegating = [
      `// ${ADAPTER_MARKER}: delegating wrapper`,
      `import { createAuditRecorder } from '${ADAPTER_PACKAGE}/db';`,
      'export const recordAudit = createAuditRecorder({ target: async () => ({}) as never });',
    ].join('\n') + '\n';

    expect(isAdapter(reexport, 'src/lib/auth/csrf.ts')).toBe(true);
    expect(isAdapter(delegating, 'src/lib/auth/audit.ts')).toBe(true);
  });

  it('does not flag ordinary drizzle-orm query/schema helpers (R10) or routes calling session adapters (R02)', () => {
    const dir = scratch();
    write(dir, 'package.json', JSON.stringify({ name: 'msgs', version: '1.0.0', dependencies: { next: '^16.5.0' } }));
    write(
      dir,
      'src/app/api/messages/ack/route.ts',
      [
        "import { and, eq } from 'drizzle-orm';",
        "import { db } from '@/lib/db/client';",
        "import { messages } from '@/lib/db/schema';",
        'export async function POST(id: string, tenantId: string) {',
        '  return db.update(messages).set({ acked: true }).where(and(eq(messages.id, id), eq(messages.tenantId, tenantId)));',
        '}',
      ].join('\n') + '\n',
    );
    write(
      dir,
      'src/lib/db/schema.ts',
      [
        "import { pgTable, text, boolean } from 'drizzle-orm/pg-core';",
        'export const messages = pgTable("messages", { id: text("id").primaryKey(), acked: boolean("acked") });',
      ].join('\n') + '\n',
    );
    write(
      dir,
      'src/app/api/auth/logout/route.ts',
      [
        "import { getSession, clearSession } from '@/lib/auth/session';",
        'export async function POST(req: Request) {',
        '  const session = await getSession(req);',
        '  if (!session) return new Response(null, { status: 401 });',
        '  return clearSession();',
        '}',
      ].join('\n') + '\n',
    );

    expect(findAdapterViolations(dir, { strictAdapters: true })).toEqual([]);
  });

  it('still flags direct DB client drivers without @agent-fabric/core/db (R10)', () => {
    const dir = scratch();
    write(
      dir,
      'src/lib/custom-pg.ts',
      [
        "import { Pool } from 'pg';",
        "import { drizzle } from 'drizzle-orm/node-postgres';",
        'export const db = drizzle(new Pool());',
      ].join('\n') + '\n',
    );
    write(
      dir,
      'src/lib/custom-sqlite.ts',
      [
        "import { drizzle } from 'drizzle-orm/better-sqlite3';",
        'export const openSqlite = (raw: never) => drizzle(raw);',
      ].join('\n') + '\n',
    );

    const found = findAdapterViolations(dir, { strictAdapters: true });
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: 'src/lib/custom-pg.ts', topic: 'R10' }),
        expect.objectContaining({ file: 'src/lib/custom-sqlite.ts', topic: 'R10' }),
      ]),
    );
  });

  it('does not flag route re-export aliases or env descriptions mentioning /api/keys/introspect (R06)', () => {
    const dir = scratch();
    write(dir, 'src/app/api/introspect/route.ts', "export { POST } from '../keys/introspect/route';\n");
    write(dir, 'src/app/api/introspect-star/route.ts', "export * from '@/app/api/keys/introspect/route';\n");
    write(
      dir,
      'src/lib/env.ts',
      [
        "import { readEnv } from '@agent-fabric/core/config';",
        'export const env = readEnv({',
        '  KEYS_BASE_URL: {',
        "    description: 'Base URL for /api/keys/introspect calls',",
        "    default: 'http://localhost:3000',",
        '  },',
        '});',
      ].join('\n') + '\n',
    );

    expect(findAdapterViolations(dir, { strictAdapters: true })).toEqual([]);
  });

  it('flags genuine /api/keys/introspect HTTP calls without @agent-fabric/core/auth (R06)', () => {
    const dir = scratch();
    write(
      dir,
      'src/lib/verify-key.ts',
      [
        'export async function verifyCallerKey(baseUrl: string, token: string) {',
        "  const url = new URL('/api/keys/introspect', baseUrl);",
        "  return fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` } });",
        '}',
      ].join('\n') + '\n',
    );
    write(
      dir,
      'src/lib/introspect-fetch.ts',
      [
        'export async function introspect(baseUrl: string, apiKey: string) {',
        '  return fetch(`${baseUrl}/api/keys/introspect`, {',
        "    method: 'POST',",
        "    headers: { 'x-api-key': apiKey },",
        '  });',
        '}',
      ].join('\n') + '\n',
    );

    const found = findAdapterViolations(dir, { strictAdapters: true });
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: 'src/lib/verify-key.ts', topic: 'R06' }),
        expect.objectContaining({ file: 'src/lib/introspect-fetch.ts', topic: 'R06' }),
      ]),
    );
  });
});

describe('adapter statement budget and non-delegating exports', () => {
  const marker = `// ${ADAPTER_MARKER}: adapter`;
  const coreImport = `import { createDbClient } from '${ADAPTER_PACKAGE}/db';`;
  const source = (...lines: string[]) => [marker, coreImport, ...lines].join('\n') + '\n';

  function reasonFor(body: string): string {
    const dir = scratch();
    write(dir, 'src/lib/db/client.ts', body);
    const found = findAdapterViolations(dir, { strictAdapters: true });
    expect(found.map((f) => f.file)).toEqual(['src/lib/db/client.ts']);
    return found[0]!.reason;
  }

  it('rejects a squeezed db/index.ts-style file that fits the line budget', () => {
    const squeezed = source(
      'export const client = createDbClient;',
      ...Array.from(
        { length: 8 },
        (_, i) => `export function q${i}(id: string) { const db = client(); const row = db.find(id); if (!row) return null; return row; }`,
      ),
    );
    expect(squeezed.split('\n').length).toBeLessThanOrEqual(MAX_ADAPTER_LINES);
    expect(isAdapter(squeezed, 'src/lib/db/index.ts')).toBe(false);
    expect(reasonFor(squeezed)).toContain('statements');

    const dir = scratch();
    write(dir, 'src/lib/db/index.ts', squeezed);
    expect(findAdapterViolations(dir, { strictAdapters: true })).toMatchObject([
      { file: 'src/lib/db/index.ts', severity: 'error' },
    ]);
  });

  it.each([
    ['function', 'export function own() { return []; }', 'own'],
    ['constant', 'export const own = 1;', 'own'],
    ['second declarator', 'export const a = createDbClient, own = () => 1;', 'own'],
    ['export list', 'const own = () => 1;\nexport { own };', 'own'],
    ['default', 'export default () => 1;', 'default'],
    ['object member', 'export const api = { open: createDbClient, own: () => 1 };', 'api'],
    ['property name matching a core binding', 'export const own = (db: any) => db.createDbClient();', 'own'],
    ['non-core re-export', "export * from './own-queries';", './own-queries'],
    ['commonjs', 'exports.own = () => 1;', 'own'],
  ])('rejects an own-logic export next to a delegating one (%s)', (_name, extra, name) => {
    const body = source('export const open = createDbClient;', extra);
    expect(isAdapter(body, 'src/lib/db/client.ts')).toBe(false);
    const reason = reasonFor(body);
    expect(reason).toContain('do not re-export or delegate');
    expect(reason).toContain(name);
  });

  it('rejects an own-logic export next to a core re-export', () => {
    const body = [marker, `export * from '${ADAPTER_PACKAGE}/db';`, 'export const own = () => 1;'].join('\n') + '\n';
    expect(isAdapter(body, 'src/lib/db/client.ts')).toBe(false);
  });

  it('reports an own-logic export beside a core re-export outside the adapter paths', () => {
    const dir = scratch();
    write(dir, 'src/lib/queries.ts', [marker, `export * from '${ADAPTER_PACKAGE}/db';`, 'export const own = () => 1;'].join('\n') + '\n');
    expect(findAdapterViolations(dir, { strictAdapters: true })).toMatchObject([{ file: 'src/lib/queries.ts', severity: 'error' }]);
  });

  it.each([
    ['re-exports', [`export * from '${ADAPTER_PACKAGE}/db';`, `export { assertCsrf as csrf } from '${ADAPTER_PACKAGE}/auth';`]],
    ['import then export', [coreImport, 'export { createDbClient };', 'export default createDbClient;']],
    ['local helper chain', [coreImport, 'const db = createDbClient({} as never);', 'export function getDb() { return db; }', 'export const api = { db, getDb };']],
    ['types beside delegation', [coreImport, 'export interface Row { id: string }', 'export type Id = string;', 'export declare const version: string;', 'export const open = createDbClient;']],
    ['route segment config', [coreImport, "export const dynamic = 'force-dynamic';", 'export const revalidate = 0;', 'export const GET = createDbClient;']],
  ])('accepts a thin adapter (%s)', (_name, lines) => {
    expect(isAdapter([marker, ...lines].join('\n') + '\n', 'src/lib/db/client.ts')).toBe(true);
  });

  it('accepts the template audit adapter', () => {
    const file = fileURLToPath(new URL('../../../template/src/lib/audit.ts', import.meta.url));
    expect(isAdapter(readFileSync(file, 'utf8'), 'src/lib/audit.ts')).toBe(true);
  });
});
