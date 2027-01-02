/** `model-roles`: every service on core offers every standard model role. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { checkModelRoles } from '../src/modelRoles.js';

const dirs: string[] = [];
afterEach(() => {
for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
vi.restoreAllMocks();
});

const STANDARD = [
'agent', 'utility', 'embedding', 'reranker', 'decision', 'stt', 'tts', 'ocr', 'pii_guard',
] as const;

const WEB = JSON.stringify({ name: 'af-x', dependencies: { '@agent-fabric/core': '^0.4.0', next: '^16' } });
const HEADLESS = JSON.stringify({ name: 'af-x', dependencies: { '@agent-fabric/core': '^0.4.0' } });

const AI = '@agent-fabric/core/ai';

const viaBuilder = (options = '{ own: [] }'): Record<string, string> => ({
'src/lib/models.ts':
`import { defineModelRoles } from '${AI}';\nexport const roles = defineModelRoles('af-x', ${options});\n`,
});

const viaCatalogue = (keys: readonly string[]): Record<string, string> => ({
'src/lib/models.ts':
`import { defineRoleCatalogue } from '${AI}';\n` +
`export const roles = defineRoleCatalogue('af-x', [\n` +
`${keys.map((key) => `  { key: '${key}', name: '${key}', category: 'chat', description: 'x' },`).join('\n')}\n]);\n`,
});

const viaServiceRoles = (keys: readonly string[]): Record<string, string> => ({
'src/lib/models.ts':
`import { defineServiceRoles } from '${AI}';\n` +
`export const roles = defineServiceRoles('af-x', [${keys.map((key) => `'${key}'`).join(', ')}]);\n`,
});

function service(files: Record<string, string>, manifest: string = WEB): string {
const dir = mkdtempSync(join(tmpdir(), 'af-model-roles-'));
dirs.push(dir);
const all = { 'package.json': manifest, ...files };
for (const [file, text] of Object.entries(all)) {
mkdirSync(dirname(join(dir, file)), { recursive: true });
writeFileSync(join(dir, file), text);
}
return dir;
}

const config = (exceptions: unknown[]): Record<string, string> =>
({ 'af-verify.json': JSON.stringify({ modelRoles: { exceptions } }) });

const approved = (id: string) => ({ id, reason: 'No model of this kind yet.', approvedBy: 'operator 2026-12-31' });

const errors = (files: Record<string, string>, manifest?: string): string =>
checkModelRoles(service(files, manifest)).join('\n');

describe('model-roles', () => {
it('passes a service that declares the roles with defineModelRoles', () => {
expect(errors(viaBuilder())).toBe('');
});

it('fails a service that declares the roles with defineRoleCatalogue only', () => {
const found = errors(viaCatalogue(['agent', 'utility']));
for (const key of STANDARD.filter((name) => name !== 'agent' && name !== 'utility')) {
expect(found).toContain(`no standard model role "${key}"`);
}
expect(found).not.toContain('no standard model role "agent"');
expect(found).not.toContain('no standard model role "utility"');
});

it('fails a service that declares the roles with defineServiceRoles only', () => {
const found = errors(viaServiceRoles(['agent', 'embedding', 'reranker']));
expect(found).toContain('no standard model role "utility"');
expect(found).toContain('no standard model role "pii_guard"');
});

it('fails a service with no roles at all', () => {
const found = errors({ 'src/app/api/health/route.ts': 'export const GET = () => new Response();\n' });
for (const key of STANDARD) expect(found).toContain(`no standard model role "${key}"`);
});

it('names every service on core, with or without a web interface, and unused as no reason', () => {
const found = errors({}, HEADLESS);
for (const key of STANDARD) expect(found).toContain(`no standard model role "${key}"`);
expect(found).toContain('web interface or not');
expect(found).toContain('even when it has no use for it');
});

it('passes a headless service that declares the roles', () => {
expect(errors(viaBuilder(), HEADLESS)).toBe('');
});

it('passes a catalogue built from STANDARD_MODEL_ROLES', () => {
expect(errors({
'src/lib/models.ts':
`import { STANDARD_MODEL_ROLES, defineRoleCatalogue } from '${AI}';\n` +
`export const roles = defineRoleCatalogue('af-x', [...STANDARD_MODEL_ROLES]);\n`,
})).toBe('');
expect(errors({
'src/lib/models.ts':
`import { STANDARD_MODEL_ROLES, defineRoleCatalogue } from '${AI}';\n` +
`export const roles = defineRoleCatalogue('af-x', STANDARD_MODEL_ROLES);\n`,
})).toBe('');
expect(errors({
'src/lib/models.ts':
`import { STANDARD_MODEL_ROLES, defineRoleCatalogue } from '${AI}';\n` +
`const list = STANDARD_MODEL_ROLES;\n` +
`export const roles = defineRoleCatalogue('af-x', list);\n`,
})).toBe('');
expect(errors({
'src/lib/models.ts':
`import { STANDARD_MODEL_ROLES, defineRoleCatalogue } from '${AI}';\n` +
`const list = STANDARD_MODEL_ROLES;\n` +
`export const roles = defineRoleCatalogue('af-x', [...list, { key: 'own', name: 'own', category: 'chat', description: 'x' }]);\n`,
})).toBe('');
});

it('still fails when a local const named STANDARD_MODEL_ROLES or a local const list omits roles', () => {
const shadowed = errors({
'src/lib/models.ts':
`import { defineRoleCatalogue } from '${AI}';\n` +
`const STANDARD_MODEL_ROLES = [{ key: 'agent', name: 'agent', category: 'chat', description: 'x' }];\n` +
`export const roles = defineRoleCatalogue('af-x', STANDARD_MODEL_ROLES);\n`,
});
expect(shadowed).toContain('no standard model role "utility"');
expect(shadowed).not.toContain('no standard model role "agent"');

const local = errors({
'src/lib/models.ts':
`import { defineRoleCatalogue } from '${AI}';\n` +
`const list = [{ key: 'agent', name: 'agent', category: 'chat', description: 'x' }];\n` +
`export const roles = defineRoleCatalogue('af-x', list);\n`,
});
expect(local).toContain('no standard model role "utility"');
expect(local).not.toContain('no standard model role "agent"');
});

it('passes a catalogue of every standard key and one own role', () => {
expect(errors(viaCatalogue([...STANDARD, 'assistant']))).toBe('');
});

it('passes a list of every standard role by name', () => {
expect(errors(viaServiceRoles(STANDARD))).toBe('');
});

it('reads a renamed import and a namespace import', () => {
expect(errors({
'src/lib/models.ts': `import { defineModelRoles as roles } from '${AI}';\nexport const all = roles('af-x');\n`,
})).toBe('');
expect(errors({
'src/lib/models.ts': `import * as ai from '${AI}';\nexport const all = ai.defineModelRoles('af-x');\n`,
})).toBe('');
});

it('does not read a role list of a test file', () => {
const found = errors({
'src/lib/other.ts': 'export const nothing = 1;\n',
'test/models.test.ts': `import { defineModelRoles } from '${AI}';\nexport const roles = defineModelRoles('af-x');\n`,
});
expect(found).toContain('no standard model role "agent"');
});

it('takes an approved exception for a missing role', () => {
const missing = STANDARD.filter((key) => key !== 'reranker');
expect(errors({ ...viaServiceRoles(missing), ...config([approved('reranker')]) })).toBe('');
});

it('refuses an exception that is not approved or not needed', () => {
const missing = STANDARD.filter((key) => key !== 'reranker');
expect(errors({ ...viaServiceRoles(missing), ...config([{ id: 'reranker', reason: 'r' }]) }))
.toContain('exception "reranker" requires approvedBy');
expect(errors({ ...viaServiceRoles(missing), ...config([approved('ocr')]) }))
.toContain('exception "ocr" is not needed');
expect(errors({ ...viaServiceRoles(missing), ...config([approved('assistant')]) }))
.toContain('unknown id "assistant"');
});

it('does not apply without core', () => {
expect(errors({}, JSON.stringify({ name: 'af-x', dependencies: { next: '^16' } }))).toBe('');
});

it('refuses an invalid package.json that names core', () => {
expect(errors({}, '{ "name": "af-x", "dependencies": { "@agent-fabric/core": "^0.4.0", }')).not.toBe('');
});

it('applies when core is only in peerDependencies', () => {
const found = errors({}, JSON.stringify({ name: 'af-x', peerDependencies: { '@agent-fabric/core': '^0.4.0' } }));
expect(found).toContain('no standard model role "agent"');
});

it('does not let two partial role lists add up', () => {
const first = STANDARD.slice(0, 4);
const second = STANDARD.slice(4);
const found = errors({
'src/lib/a.ts': `import { defineServiceRoles } from '${AI}';\nexport const a = defineServiceRoles('a', [${first.map((k) => `'${k}'`).join(', ')}]);\n`,
'src/lib/b.ts': `import { defineServiceRoles } from '${AI}';\nexport const b = defineServiceRoles('b', [${second.map((k) => `'${k}'`).join(', ')}]);\n`,
});
expect(found).toContain('no standard model role');
});

it('passes defineServiceRoles with STANDARD_MODEL_ROLES.map((r) => r.key)', () => {
expect(errors({
'src/lib/models.ts':
`import { STANDARD_MODEL_ROLES, defineServiceRoles } from '${AI}';\n` +
`export const roles = defineServiceRoles('x', STANDARD_MODEL_ROLES.map((r) => r.key));\n`,
})).toBe('');
expect(errors({
'src/lib/models.ts':
`import { STANDARD_MODEL_ROLES, defineServiceRoles } from '${AI}';\n` +
`export const roles = defineServiceRoles('x', [...STANDARD_MODEL_ROLES.map((r) => r.key), 'custom']);\n`,
})).toBe('');
});

it('runs by default and fails af-verify', async () => {
let output = '';
vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((output += String(chunk)), true));
const dir = service({ 'src/app/api/health/route.ts': 'export const GET = () => new Response();\n' });
const code = await main([dir, '--skip', 'tsc,eslint,test,build,scrub,tool-prefix,supplied,oidc-roles,settings-sections,local-state']);
expect(code).toBe(1);
expect(output).toContain('\u2717 model-roles');
expect(output).toContain('no standard model role "pii_guard"');
});
});
