import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) server.close();
  vi.restoreAllMocks();
});

function service(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-oidc-'));
  dirs.push(dir);
  for (const [file, text] of Object.entries({ 'package.json': '{"name":"af-x"}', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
  const code = await main(args);
  return { code, out };
}

const ISSUER = 'OIDC_ISSUER=\nOIDC_CLIENT_ID=\n';
const compose = (environment: string): string =>
  `services:\n  app:\n    build: .\n    environment:\n${environment}`;

describe('oidc-roles check', () => {
  it.each([
    ['.env.example', { '.env.example': ISSUER }],
    ['compose.yaml', { 'compose.yaml': compose('      OIDC_ISSUER: ${OIDC_ISSUER:-}\n') }],
    ['the env table', { 'src/env.ts': "export const envContract = { OIDC_ISSUER: 'Issuer' };\n" }],
    ['core sign-in routes', { 'src/auth.ts': 'export const routes = createOidcRoutes({});\n' }],
    ['a mapping only in the README and tests', {
      '.env.example': ISSUER,
      'README.md': 'Set `OIDC_ROLE_MAPPING`.\n',
      'test/auth.test.ts': "const access = { roleMapping: { a: 'admin' } };\n",
      'src/auth.ts': '// roleMapping: later\nexport const x = { roleMapping: {} };\n',
    }],
  ])('fails an OIDC service that shows OIDC by %s and declares no mapping', async (_case, files) => {
    const { code, out } = await run(['--only', 'oidc-roles', service(files)]);
    expect(out).toContain('OIDC_ROLE_MAPPING');
    expect(code).toBe(1);
  });

  it.each([
    ['.env.example', { '.env.example': `${ISSUER}OIDC_ROLE_MAPPING=\n` }],
    ['compose.yaml', { '.env.example': ISSUER, 'compose.yaml': compose('      - OIDC_ROLE_MAPPING_FILE=/run/secrets/map\n') }],
    ['the env table', { 'src/env.ts': "export const envContract = { OIDC_ISSUER: 'i', OIDC_ROLE_MAPPING: 'm' };\n" }],
    ['sign-in settings', { '.env.example': ISSUER, 'src/auth.ts': "export const access = { roleMapping: { ops: 'admin' } };\n" }],
    ['no OIDC at all', { '.env.example': 'PORT=\n' }],
  ])('passes with %s', async (_case, files) => {
    const { code, out } = await run(['--only', 'oidc-roles', service(files)]);
    expect(out).toContain('1/1 checks passed');
    expect(code).toBe(0);
  });

  it('runs by default', async () => {
    const dir = service({ '.env.example': ISSUER });
    const { code, out } = await run(['--skip', 'tsc,eslint,test,build,scrub,tool-prefix,supplied', dir]);
    expect(out).toContain('oidc-roles');
    expect(code).toBe(1);
  });

  it('runs in a service without package.json', async () => {
    const dir = service({ '.env.example': ISSUER });
    rmSync(join(dir, 'package.json'));
    const { code, out } = await run([dir]);
    expect(out).toContain('oidc-roles');
    expect(code).toBe(1);
  });

  it.each([
    ['error', 1],
    ['ok', 0],
  ])('with --url follows the readiness answer: %s', async (status, expected) => {
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ status: 'degraded', checks: { oidc_role_mapping: { status } } }));
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = service({ '.env.example': `${ISSUER}OIDC_ROLE_MAPPING=\n` });
    const { code } = await run(['--only', 'oidc-roles', '--url', url, dir]);
    expect(code).toBe(expected);
  });
});
