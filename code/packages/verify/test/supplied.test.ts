import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { checkSupplied } from '../src/supplied.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const MANIFEST = { name: 'af-x', version: '1.0.0', dependencies: { '@agent-fabric/core': '^0.4.0' } };

function service(files: Record<string, string>, installed: Record<string, string> = { core: '0.4.16' }, manifest: object = MANIFEST): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-supplied-'));
  dirs.push(dir);
  const all: Record<string, string> = { 'package.json': JSON.stringify(manifest), ...files };
  for (const [name, version] of Object.entries(installed)) {
    all[`node_modules/@agent-fabric/${name}/package.json`] = JSON.stringify({ name: `@agent-fabric/${name}`, version });
  }
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

const found = (dir: string): string[] => checkSupplied(dir).map((finding) => `${finding.file}: ${finding.message}`);

describe('supplied: playwright-core', () => {
  it.each(['>=1.40.0', '^1.60.0', '1.59.0', '1.61.0'])('rejects declared %s', (version) => {
    const findings = found(service({}, {}, {
      ...MANIFEST, devDependencies: { 'playwright-core': version },
    }));
    expect(findings.join('\n')).toContain('playwright-core');
    expect(findings.join('\n')).toContain('1.60.0');
  });

  it.each(['1.59.0', '1.61.0'])('rejects installed %s even with a correct declaration', (version) => {
    const findings = found(service({
      'node_modules/playwright-core/package.json': JSON.stringify({ version }),
    }, {}, { ...MANIFEST, devDependencies: { 'playwright-core': '1.60.0' } }));
    expect(findings.join('\n')).toContain(`playwright-core ${version}`);
    expect(findings.join('\n')).toContain('1.60.0');
  });

  it('accepts exactly 1.60.0 and leaves services without playwright-core alone', () => {
    expect(found(service({}))).toEqual([]);
    expect(found(service({
      'node_modules/playwright-core/package.json': '{"version":"1.60.0"}',
    }, {}, { ...MANIFEST, devDependencies: { 'playwright-core': '1.60.0' } }))).toEqual([]);
  });
});

describe('supplied: font', () => {
  it.each([
    ['next/font/google', 'src/app/layout.tsx', "import { Montserrat } from 'next/font/google';\n"],
    ['next/font/local', 'src/app/layout.tsx', "import localFont from 'next/font/local';\n"],
    ['@fontsource', 'src/app/layout.tsx', "import '@fontsource/inter';\n"],
    ['fontClassName', 'src/app/layout.tsx', 'export default () => <ServiceDocument fontClassName={font.variable} />;\n'],
    ['@font-face', 'src/app/globals.css', "@font-face { font-family: X; src: url(x.woff2); }\n"],
    ['fonts.googleapis.com', 'src/app/globals.css', "@import url('https://fonts.googleapis.com/css?family=Inter');\n"],
  ])('fails on %s', (what, file, text) => {
    const findings = found(service({ [file]: text }));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(file);
    expect(findings[0]).toContain(what);
  });

  it('ignores comments, tests and installed or built files', () => {
    const load = "import { Inter } from 'next/font/google';\n";
    expect(found(service({
      'src/app/layout.tsx': `// ${load}/* fontClassName={x} */\n`,
      'src/app/globals.css': '/* @font-face {} */\n',
      'test/layout.test.tsx': load,
      '.next/server/x.js': load,
      'node_modules/y/index.js': load,
    }))).toEqual([]);
  });
});

describe('supplied: version', () => {
  it.each([
    ['ServiceShell', '<ServiceShell service={{ slug: config.service, version: config.version }} nav={NAV} />;\n'],
    ['ServiceShell', 'const version = "1";\n<ServiceShell nav={NAV} service={{ slug: "a", version }} />;\n'],
    ['ServiceShell', 'const SERVICE = { slug: "a", version: pkg.version };\n<ServiceShell service={SERVICE} />;\n'],
    ['createHealthHandler', 'export const GET = createHealthHandler({ service: config.service, version: config.version });\n'],
    ['createHealthHandler', 'export const GET = createHealthHandler({\n  service: "a",\n  version,\n});\n'],
  ])('fails when %s is given a version', (what, text) => {
    const findings = found(service({ 'src/app/x.tsx': text }));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(what);
    expect(findings[0]).toContain('version');
  });

  it('fails when a client component renders ServiceShell, which core cannot give the version', () => {
    const findings = found(service({
      'src/components/frame.tsx': "'use client';\n<ServiceShell service={{ slug: 'a' }} nav={NAV} />;\n",
    }));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('server component');
  });

  it('passes without one, also when a version is nearby', () => {
    expect(found(service({
      'src/app/x.tsx': [
        '<ServiceShell service={{ slug: config.service }} nav={NAV}><Panel version={config.version} /></ServiceShell>;',
        'export const GET = createHealthHandler({ service: config.service, now: () => new Date() });',
        'createMcpHandler({ name: "a", version: config.version });',
      ].join('\n'),
    }))).toEqual([]);
  });
});

describe('supplied: package versions', () => {
  it('fails when verify or models is installed at another version than core', () => {
    const findings = found(service({}, { core: '0.4.16', verify: '0.4.15', models: '0.4.14' }));
    expect(findings).toHaveLength(2);
    expect(findings.join('\n')).toContain('@agent-fabric/verify 0.4.15');
    expect(findings.join('\n')).toContain('@agent-fabric/models 0.4.14');
    expect(findings.join('\n')).toContain('0.4.16');
  });

  it('finds packages installed in a parent directory', () => {
    const root = service({ 'app/package.json': JSON.stringify(MANIFEST) }, { core: '0.4.16', models: '0.4.1' });
    expect(found(join(root, 'app'))).toHaveLength(1);
  });

  it('fails when the declared ranges differ', () => {
    const findings = found(service({}, { core: '0.4.16' }, {
      ...MANIFEST,
      devDependencies: { '@agent-fabric/verify': '^0.3.0' },
    }));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('@agent-fabric/verify ^0.3.0');
  });

  it('passes on equal versions', () => {
    expect(found(service({}, { core: '0.4.16', verify: '0.4.16', models: '0.4.16' }))).toEqual([]);
  });
});

describe('supplied: in the gate', () => {
  it('runs by default and fails af-verify', async () => {
    const dir = service({ 'src/app/layout.tsx': "import { Inter } from 'next/font/google';\n" });
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
    const code = await main(['--skip', 'tsc,eslint,test,build,scrub,tool-prefix', dir]);
    expect(code).toBe(1);
    expect(out).toContain('✗ supplied');
  });

  it('passes on the template', () => {
    expect(found(resolve(import.meta.dirname, '../../../template'))).toEqual([]);
  });
});
