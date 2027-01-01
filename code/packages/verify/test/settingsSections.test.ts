/** `settings-sections`: every standard settings section and the API route behind it. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { checkSettingsSections } from '../src/settingsSections.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const PARTS: Record<string, string> = {
  authentication: '{ localEnabled: true, oidcEnabled: true, isAdmin: true }',
  general: '{ schema }',
  apiKeys: '{ scopes: [] }',
  preferences: 'true',
  providers: 'true',
  modelRoles: 'true',
  agents: 'true',
  mcpServers: 'true',
  infrastructure: 'true',
  audit: '{ api: audit }',
};

const ROUTES = [
  'settings', 'user/preferences', 'keys', 'providers', 'model-roles', 'agents', 'mcp-servers',
  'infra-settings', 'audit', 'auth/local-users', 'auth/oidc/login', 'auth/oidc/callback', 'auth/oidc/logout',
];

const call = (parts: Record<string, string>): string =>
  `'use client';\nimport { standardSettingsSections } from '@agent-fabric/core/ui';\n` +
  `export const sections = standardSettingsSections({\n${Object.entries(parts).map(([k, v]) => `  ${k}: ${v},`).join('\n')}\n});\n`;

const routeFiles = (routes: readonly string[]): Record<string, string> =>
  Object.fromEntries(routes.map((route) => [`src/app/api/${route}/route.ts`, 'export const GET = () => new Response();\n']));

function service(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-settings-'));
  dirs.push(dir);
  const all = {
    'package.json': JSON.stringify({ name: 'af-x', dependencies: { '@agent-fabric/core': '^0.4.0', next: '^16' } }),
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

const complete = (parts: Record<string, string> = PARTS, routes: readonly string[] = ROUTES) =>
  ({ 'src/components/settings-panel.tsx': call(parts), ...routeFiles(routes) });

const without = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

const noInfraRoute = ROUTES.filter((route) => route !== 'infra-settings');

const config = (exceptions: unknown[], more: object = {}): Record<string, string> =>
  ({ 'af-verify.json': JSON.stringify({ ...more, settingsSections: { exceptions } }) });

const approved = { id: 'infrastructure', reason: 'No own infrastructure.', approvedBy: 'operator 2026-12-31' };

const errors = (files: Record<string, string>): string => checkSettingsSections(service(files)).join('\n');

describe('settings-sections', () => {
  it('passes a service with every section and route', () => {
    expect(errors(complete())).toBe('');
  });

  it('fails a fixture that omits infrastructure, section and route', () => {
    const found = errors(complete(without(PARTS, 'infrastructure'), noInfraRoute));
    expect(found).toContain('no settings section "infrastructure"');
    expect(found).toContain('no route /api/infra-settings');
  });

  it('is not excused by alignment.noPlace', () => {
    const files = complete(without(PARTS, 'infrastructure'), noInfraRoute);
    const found = errors({
      ...files,
      'af-verify.json': JSON.stringify({ alignment: { noPlace: { 'settings-routes': 'none', 'ui-settings': 'none' } } }),
    });
    expect(found).toContain('no settings section "infrastructure"');
    expect(found).toContain('no route /api/infra-settings');
  });

  it('takes an approved exception for the section and its route', () => {
    const parts = { ...PARTS, infrastructure: "{ exception: { reason: 'r', approvedBy: 'a' } }" };
    expect(errors({ ...complete(parts, noInfraRoute), ...config([approved]) })).toBe('');
  });

  it('does not take an exception that is only in the source', () => {
    const parts = { ...PARTS, infrastructure: "{ exception: { reason: 'r', approvedBy: 'a' } }" };
    expect(errors(complete(parts))).toContain('no settings section "infrastructure"');
  });

  it.each(['reason', 'approvedBy'])('refuses an exception without %s', (field) => {
    const found = errors({
      ...complete(without(PARTS, 'infrastructure'), noInfraRoute),
      ...config([{ ...approved, [field]: ' ' }]),
    });
    expect(found).toContain(`exception "infrastructure" requires ${field}`);
    expect(found).toContain('no settings section "infrastructure"');
  });

  it('refuses unknown ids and exceptions that are not needed', () => {
    expect(errors({ ...complete(), ...config([{ ...approved, id: 'infra' }]) })).toContain('unknown id "infra"');
    expect(errors({ ...complete(), ...config([approved]) })).toContain('exception "infrastructure" is not needed');
  });

  it('does not count a locked placeholder as the section', () => {
    const found = errors(complete({ ...PARTS, infrastructure: "{ unavailable: 'Later' }" }));
    expect(found).toContain('no settings section "infrastructure"');
  });

  it('counts a section that is unavailable only on a condition', () => {
    expect(errors(complete({ ...PARTS, audit: "ready ? { api: audit } : { unavailable: 'Down' }" }))).toBe('');
  });

  it.each(['undefined', 'false', 'null'])('does not count %s as a section', (value) => {
    expect(errors(complete({ ...PARTS, agents: value }))).toContain('no settings section "agents"');
  });

  it('reads parts spread from a constant of the same file', () => {
    const files = complete();
    files['src/components/settings-panel.tsx'] =
      `import { standardSettingsSections } from '@agent-fabric/core/ui';\n` +
      `const parts = { ${Object.entries(without(PARTS, 'audit')).map(([k, v]) => `${k}: ${v}`).join(', ')} };\n` +
      `export const sections = standardSettingsSections({ ...parts, audit: { api: audit } });\n`;
    expect(errors(files)).toBe('');
  });

  it.each([
    ['general', 'settings'], ['preferences', 'user/preferences'], ['apiKeys', 'keys'], ['providers', 'providers'],
    ['modelRoles', 'model-roles'], ['agents', 'agents'], ['mcpServers', 'mcp-servers'],
    ['infrastructure', 'infra-settings'], ['audit', 'audit'], ['localUsers', 'auth/local-users'],
    ['signOn', 'auth/oidc/logout'],
  ])('requires the route behind %s', (id, route) => {
    const files = complete(PARTS, ROUTES.filter((item) => item !== route));
    expect(errors(files)).toContain(`no route /api/${route}`);
    expect(errors({ ...files, ...config([{ ...approved, id }]) })).toBe('');
  });

  it('does not count a catch-all that answers not-found', () => {
    const found = errors({
      ...complete(PARTS, noInfraRoute),
      'src/app/api/[...path]/route.ts':
        `import { createNotFoundRoute } from '@agent-fabric/core/contract';\nexport const GET = createNotFoundRoute();\n`,
    });
    expect(found).toContain('no route /api/infra-settings');
  });

  it('counts a catch-all that reaches the core routes', () => {
    expect(errors({
      ...complete(PARTS, noInfraRoute),
      'src/app/api/[...path]/route.ts': `import { infra } from '../../../lib/infra';\nexport const GET = infra;\n`,
      'src/lib/infra.ts':
        `import { createInfraSettingsRoutes } from '@agent-fabric/core/config';\nexport const infra = createInfraSettingsRoutes({} as never);\n`,
    })).toBe('');
  });

  it('counts an optional catch-all below the address', () => {
    const files: Record<string, string> = complete(PARTS, ROUTES.filter((route) => route !== 'agents'));
    files['src/app/api/agents/[[...key]]/route.ts'] = 'export const GET = () => new Response();\n';
    expect(errors(files)).toBe('');
  });

  it('fails a service with no settings sections at all', () => {
    const found = errors(routeFiles(ROUTES));
    for (const part of Object.keys(PARTS)) expect(found).toContain(`no settings section "${part}"`);
  });

  it('does not apply without core, or without a web interface', () => {
    expect(errors({ 'package.json': JSON.stringify({ dependencies: { next: '^16' } }) })).toBe('');
    expect(errors({ 'package.json': JSON.stringify({ dependencies: { '@agent-fabric/core': '^0.4.0' } }) })).toBe('');
  });

  it('runs by default and fails af-verify', async () => {
    let output = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((output += String(chunk)), true));
    const dir = service(complete(without(PARTS, 'infrastructure'), noInfraRoute));
    const code = await main([dir, '--skip', 'tsc,eslint,test,build,scrub,tool-prefix,supplied,oidc-roles']);
    expect(code).toBe(1);
    expect(output).toContain('\u2717 settings-sections');
    expect(output).toContain('/api/infra-settings');
  });
});
