import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalogue } from '@agent-fabric/core/contract';
import { parseArgs } from '../src/args.js';
import { main } from '../src/cli.js';
import { NO_PLACE_ALLOW } from '../src/noPlaceAllow.js';
import {
  alignmentCheck,
  checkAlignment,
  compareAlignmentReports,
  type AlignmentReport,
  type AlignmentState,
  type CatalogueEntry,
} from '../src/alignment.js';
import type { RunCommandOptions } from '../src/exec.js';

const runOptions: RunCommandOptions = { cwd: process.cwd(), timeoutMs: 20_000, verbose: false };
const corePackage = fileURLToPath(new URL('../../core', import.meta.url));
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function write(dir: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
}

function tempDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-al-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  write(dir, files);
  return dir;
}

function entry(id: string, over: Partial<CatalogueEntry> = {}): CatalogueEntry {
  return {
    id,
    area: 'db',
    title: id,
    exports: { '@agent-fabric/core/db': [`use_${id}`] },
    appliesWhen: `The service needs ${id}.`,
    replaces: [],
    required: false,
    ...over,
  };
}

const client = entry('client', { replaces: ['pg'] });
const paging = entry('paging', { replaces: ['custom base64 JSON cursor helpers'] });
const health = entry('health', {
  area: 'ops',
  exports: { '@agent-fabric/core/ops': ['createHealthHandler'] },
  replaces: ['custom /health and /ready route handlers'],
  required: true,
});

const service = (files: Record<string, string> = {}): string =>
  tempDir({ 'package.json': JSON.stringify({ name: 'af-xyz' }), ...files });
const config = (alignment: object): Record<string, string> => ({ 'af-verify.json': JSON.stringify({ alignment }) });
const useClient = { 'src/db.ts': `import { use_client } from '@agent-fabric/core/db';\nuse_client();` };
const approved = { reason: 'needs streaming', coreLacks: 'no streaming cursor', approvedBy: 'operator 2026-12-27', files: [] as string[] };

function state(report: AlignmentReport, id: string): AlignmentState {
  return report.entries.find((item) => item.id === id)!.state;
}

describe('state used', () => {
  it('finds named, aliased, namespace, re-exported and dynamic imports', () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const dir = service({
      'src/x.tsx': `
        import { use_a, use_b as other } from '@agent-fabric/core/db';
        import * as db from '@agent-fabric/core/db';
        export { use_d } from '@agent-fabric/core/db';
        export const read = [use_a, other];
        db.use_c();
        export async function load() {
          const { use_e } = await import('@agent-fabric/core/db');
          return import('@agent-fabric/core/db').then((m) => m.use_f);
        }`,
    });
    const report = checkAlignment(dir, names.map((id) => entry(id)));
    expect(report.entries.map((item) => item.state)).toEqual(names.map(() => 'used'));
    expect(report.errors).toEqual([]);
  });

  it('does not count type imports, comments, other packages or tests', () => {
    const dir = service({
      'src/x.ts': `
        import type { use_client } from '@agent-fabric/core/db';
        import { use_paging } from './mine';
        // import { use_client } from '@agent-fabric/core/db';`,
      'test/x.test.ts': `import { use_client } from '@agent-fabric/core/db';`,
    });
    const report = checkAlignment(dir, [client, paging]);
    expect(report.entries.map((item) => item.state)).toEqual(['unanswered', 'unanswered']);
  });

  it('counts tests and scripts for what is made for them', () => {
    const dir = service({
      'test/x.test.ts': `import { use_helpers } from '@agent-fabric/core/testing';\nvoid use_helpers;`,
      'scripts/icons.mjs': `import { use_icons } from '@agent-fabric/core/icons';\nvoid use_icons;`,
    });
    const report = checkAlignment(dir, [
      entry('helpers', { area: 'testing', exports: { '@agent-fabric/core/testing': ['use_helpers'] } }),
      entry('icons', { area: 'ui', exports: { '@agent-fabric/core/icons': ['use_icons'] } }),
    ]);
    expect(report.entries.map((item) => item.state)).toEqual(['used', 'used']);
  });
});

describe('parts of core that another export brings along', () => {
  const real = (id: string): CatalogueEntry => {
    const found = catalogue.find((item) => item.id === id);
    expect(found, `missing catalogue entry ${id}`).toBeDefined();
    return found!;
  };

  it("counts in-memory-rate-limiter as used when the service creates core's rate limiter", () => {
    const dir = service({
      'src/login.ts': `import { createRateLimiter } from '@agent-fabric/core/cache';\nexport const limiter = createRateLimiter();`,
    });
    const report = checkAlignment(dir, [real('in-memory-rate-limiter')]);
    expect(state(report, 'in-memory-rate-limiter')).toBe('used');
    expect(report.errors).toEqual([]);
  });

  it("counts bootstrap-config as used when the service creates core's DB infra store", () => {
    const dir = service({
      'src/infra.ts': `import { createDbInfraStore } from '@agent-fabric/core/config';
        export const store = createDbInfraStore({ database: getDb, environment: () => ({}), env: {} });`,
    });
    const report = checkAlignment(dir, [real('bootstrap-config')]);
    expect(state(report, 'bootstrap-config')).toBe('used');
    expect(report.errors).toEqual([]);
  });

  it("counts reranking as used when the service calls the models reranker", () => {
    const dir = service({
      'src/rerank.ts': `import { rerankDocuments } from '@agent-fabric/models';
        export const ranked = rerankDocuments({ query: 'q', documents: [] }, { targets: [] });`,
    });
    const report = checkAlignment(dir, [real('reranking')]);
    expect(state(report, 'reranking')).toBe('used');
    expect(report.errors).toEqual([]);
  });
});

describe('an import the file never reads', () => {
  const picked = ['model-slot-runner', 'models-rerank', 'model-specialists', 'pii-guard'] as const;
  const entries = (): CatalogueEntry[] => picked.map((id) => catalogue.find((item) => item.id === id)!);

  it('is no use of the entry', () => {
    const dir = service({
      'src/slots.ts': `import { ModelSlotRunner } from '@agent-fabric/models';\nexport const slots = 0;`,
      'src/rerank.ts': `import { rerankDocuments } from '@agent-fabric/models';\nexport const ranked = 0;`,
      'src/specialists.ts': `import { extractTextWithOcr } from '@agent-fabric/models/specialists';\nexport const ocr = 0;`,
      'src/pii.ts': `import { scrubPii } from '@agent-fabric/models/pii-guard';\nexport const scrub = 0;`,
    });
    const report = checkAlignment(dir, entries());
    for (const id of picked) {
      const entry = catalogue.find((item) => item.id === id)!;
      expect(state(report, id), id).toBe(entry.everyService ? 'unanswered' : 'not-applicable');
    }
  });

  it('is a use when the file reads it', () => {
    const dir = service({
      'src/slots.ts': `import { ModelSlotRunner } from '@agent-fabric/models';\nexport const slots = new ModelSlotRunner({});`,
      'src/rerank.ts': `import { rerankDocuments } from '@agent-fabric/models';
        export const ranked = rerankDocuments({ query: 'q', documents: [] }, { targets: [] });`,
      'src/specialists.ts': `import { extractTextWithOcr } from '@agent-fabric/models/specialists';
        export const ocr = extractTextWithOcr(image, 'image/png', runner);`,
      'src/pii.ts': `import { scrubPii } from '@agent-fabric/models/pii-guard';\nexport const scrub = scrubPii(text, runner);`,
    });
    const report = checkAlignment(dir, entries());
    for (const id of picked) expect(state(report, id), id).toBe('used');
    expect(report.errors).toEqual([]);
  });
});

describe('state own version', () => {
  it('is an error also when core is used elsewhere, and names the place', () => {
    const dir = service({ ...useClient, 'src/legacy.ts': `import { Pool } from 'pg';\nnew Pool();` });
    const report = checkAlignment(dir, [client]);
    expect(state(report, 'client')).toBe('own');
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('src/legacy.ts:1');
  });

  it('takes a package subpath in replaces as a package', () => {
    const dir = service({ 'src/a.ts': `import { drizzle } from 'drizzle-orm/node-postgres';` });
    const report = checkAlignment(dir, [entry('orm', { replaces: ['drizzle-orm/node-postgres'] })]);
    expect(state(report, 'orm')).toBe('own');
  });

  it('leaves type imports alone', () => {
    const dir = service({ ...useClient, 'src/t.ts': `import type { Pool } from 'pg';` });
    expect(state(checkAlignment(dir, [client]), 'client')).toBe('used');
  });

  it.each(['better-sqlite3', '@/lib/db', './db/client', '../db/index'])(
    'finds a mutex alongside a database import from %s', (module) => {
      const dir = service({
        'src/uploads.ts': `import { Mutex } from 'async-mutex';
          import db from '${module}';
          const mutex = new Mutex();
          mutex.runExclusive(() => db.prepare('SELECT 1').get());`,
      });
      const report = checkAlignment(dir, [entry('sqlite', { replaces: ['async-mutex around sqlite'] })]);
      expect(state(report, 'sqlite')).toBe('own');
      expect(report.entries[0]!.own).toHaveLength(1);
      expect(report.errors).toHaveLength(1);
      expect(report.errors[0]).toContain('src/uploads.ts:1');
    },
  );

  it.each([
    `import { chromium } from 'playwright';`,
    `import db from './db/client-extra';`,
    `import type { Database } from 'better-sqlite3';`,
    `// import db from './db';`,
  ])('does not flag a mutex without a runtime database import: %s', (otherImport) => {
    const dir = service({
      'src/browser.ts': `import { Mutex } from 'async-mutex';
        ${otherImport}
        const mutex = new Mutex();
        mutex.runExclusive(() => chromium.launch());`,
      'src/database.ts': `import db from 'better-sqlite3';`,
    });
    const report = checkAlignment(dir, [entry('sqlite', { replaces: ['async-mutex around sqlite'] })]);
    expect(state(report, 'sqlite')).toBe('unanswered');
    expect(report.entries[0]!.own).toEqual([]);
  });

  it('accepts an approved exception', () => {
    const exception = { id: 'client', ...approved, files: ['src/legacy.ts'] };
    const dir = service({ 'src/legacy.ts': `import pg from 'pg';`, ...config({ exceptions: [exception] }) });
    const report = checkAlignment(dir, [client]);
    expect(state(report, 'client')).toBe('excepted');
    expect(report.entries[0]!.coreLacks).toBe('no streaming cursor');
    expect(report.errors).toEqual([]);
  });

  it.each(['reason', 'coreLacks', 'approvedBy'])('refuses an exception without %s', (field) => {
    const dir = service({
      'src/legacy.ts': `import pg from 'pg';`,
      ...config({ exceptions: [{ id: 'client', ...approved, files: ['src/legacy.ts'], [field]: ' ' }] }),
    });
    expect(checkAlignment(dir, [client]).errors.join('\n')).toContain(field);
  });

  it('finds an own route that does not go through core', () => {
    const own = service({ 'src/app/api/health/route.ts': `export const GET = () => new Response('ok');` });
    expect(state(checkAlignment(own, [health]), 'health')).toBe('own');
    const cores = service({
      'src/app/api/health/route.ts': `import { handler } from '../../../lib/server';\nexport const GET = handler;`,
      'src/lib/server.ts': `import { createHealthHandler } from '@agent-fabric/core/ops';\nexport const handler = createHealthHandler();`,
    });
    expect(state(checkAlignment(cores, [health]), 'health')).toBe('used');
  });

  it('can be declared for what the source cannot show', () => {
    const dir = service(config({ exceptions: [{ id: 'paging', ...approved }] }));
    const report = checkAlignment(dir, [paging]);
    expect(state(report, 'paging')).toBe('excepted');
    expect(report.entries[0]!.notSearched).toEqual(['custom base64 JSON cursor helpers']);
    expect(report.errors).toEqual([]);
  });
});

describe('files of an exception', () => {
  const pg = `import pg from 'pg';`;
  const only = (files: unknown): Record<string, string> => config({ exceptions: [{ id: 'client', ...approved, files }] });

  it('covers the named files and the files of dir/*', () => {
    const dir = service({ 'src/proxy/a.ts': pg, 'src/proxy/b.ts': pg, 'src/one.ts': pg, ...only(['src/proxy/*', './src/one.ts']) });
    const report = checkAlignment(dir, [client]);
    expect(report.errors).toEqual([]);
    expect(state(report, 'client')).toBe('excepted');
  });

  it('leaves an own version in another file an error', () => {
    const dir = service({ 'src/proxy/a.ts': pg, 'src/proxy/deep/b.ts': pg, 'src/lib/c.ts': pg, ...only(['src/proxy/*']) });
    const report = checkAlignment(dir, [client]);
    expect(state(report, 'client')).toBe('own');
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('src/lib/c.ts:1');
    expect(report.errors[0]).toContain('src/proxy/deep/b.ts:1');
    expect(report.errors[0]).not.toContain('src/proxy/a.ts');
  });

  it('refuses a path without a finding', () => {
    const files = { 'src/a.ts': pg, 'src/clean.ts': 'export {};', ...only(['src/a.ts', 'src/clean.ts', 'src/gone/*']) };
    const report = checkAlignment(service(files), [client]);
    expect(report.errors).toHaveLength(2);
    expect(report.errors[0]).toContain('src/clean.ts');
    expect(report.errors[1]).toContain('src/gone/*');
  });

  it('takes files: [] only for what is not in the source', () => {
    expect(checkAlignment(service(only([])), [client]).errors).toEqual([]);
    const report = checkAlignment(service({ 'src/a.ts': pg, ...only([]) }), [client]);
    expect(state(report, 'client')).toBe('own');
    expect(report.errors.join('\n')).toContain('src/a.ts:1');
  });

  it.each([undefined, 'src/a.ts', [''], [1]])('requires a list of paths, not %j', (files) => {
    const report = checkAlignment(service({ 'src/a.ts': pg, ...only(files) }), [client]);
    expect(report.errors.join('\n')).toContain('requires files');
    expect(state(report, 'client')).toBe('own');
  });
});

describe('state no place', () => {
  it('needs a reason for every entry that is not used', () => {
    const report = checkAlignment(service(), [client]);
    expect(state(report, 'client')).toBe('unanswered');
    expect(report.errors[0]).toContain('The service needs client.');
  });

  it('is not allowed for required entries, which an approved exception can answer', () => {
    const refused = checkAlignment(service(config({ noPlace: { health: 'no' } })), [health]);
    expect(refused.errors.join('\n')).toContain('required');
    expect(state(refused, 'health')).toBe('unanswered');
    const excepted = checkAlignment(service(config({ exceptions: [{ id: 'health', ...approved }] })), [health]);
    expect(excepted.errors).toEqual([]);
  });

  it('is asked again for an entry added by a newer core', () => {
    const dir = service(config({ noPlace: { client: 'stores no rows' } }));
    expect(checkAlignment(dir, [client], undefined, ['client']).errors).toEqual([]);
    const report = checkAlignment(dir, [client, entry('added')], undefined, ['client']);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('added');
  });
});

describe('no place needs a reviewed allow-list', () => {
  it('refuses a noPlace entry that is not on the allow-list', () => {
    const report = checkAlignment(service(config({ noPlace: { client: 'stores no rows' } })), [client]);
    expect(state(report, 'client')).toBe('unanswered');
    expect(report.errors.join('\n')).toContain('noPlace "client"');
    expect(report.errors.join('\n')).toContain('use the core part, or add an approved exception');
  });

  it('takes a noPlace entry whose id is injected as allow-listed', () => {
    const report = checkAlignment(service(config({ noPlace: { client: 'stores no rows' } })), [client], undefined, ['client']);
    expect(state(report, 'client')).toBe('no-place');
    expect(report.errors).toEqual([]);
  });

  it('ships exactly the two approved ids', () => {
    expect([...NO_PLACE_ALLOW].sort()).toEqual(['af-keys-introspection', 'ui-oauth-consent']);
  });
});

describe('no place for af-keys-introspection: only the authority itself', () => {
  const introspection = entry('af-keys-introspection', { replaces: ['direct fetch to af-keys /introspect'] });
  const answer = config({ noPlace: { 'af-keys-introspection': 'this service is the authority' } });
  const judge = (files: Record<string, string>): AlignmentReport =>
    checkAlignment(tempDir({ ...answer, ...files }), [introspection]);
  const named = (name: string): Record<string, string> => ({ 'package.json': JSON.stringify({ name }) });

  it.each([
    ['package.json', named('af-keys')],
    ['go.mod', { 'go.mod': 'module example.com/fleet/af-keys\n' }],
    ['pyproject.toml', { 'pyproject.toml': '[project]\nname = "af-keys"\n' }],
  ])('passes without noPlace when no introspection work in %s', (_file, files) => {
    const report = checkAlignment(tempDir(files), [introspection]);
    expect(report.errors).toEqual([]);
    expect(state(report, 'af-keys-introspection')).toBe('not-applicable');
  });

  it.each(['af-xyz', 'af-keys-proxy', '@other/af-keys', 'keys'])('marks old noPlace as removable for %s when no work', (name) => {
    const report = judge(named(name));
    expect(state(report, 'af-keys-introspection')).toBe('not-applicable');
    expect(report.errors.join('\n')).toMatch(/remove/i);
  });

  it('marks old noPlace as removable when only the folder is called af-keys', () => {
    const dir = join(tempDir(), 'af-keys');
    write(dir, answer);
    expect(checkAlignment(dir, [introspection]).errors.join('\n')).toMatch(/remove/i);
  });
});

describe('no place for ui-oauth-consent: not for an OAuth authorization server', () => {
  const consent = entry('ui-oauth-consent', { area: 'ui', replaces: ['custom OAuth consent pages'] });
  const answer = config({ noPlace: { 'ui-oauth-consent': 'no OAuth clients' } });
  const judge = (files: Record<string, string>): AlignmentReport =>
    checkAlignment(service({ ...answer, ...files }), [consent]);
  const handler = 'export function GET() { return Response.json({}); }';

  it.each<[string, Record<string, string>]>([
    ['a service with no OAuth endpoint', {}],
    ['an OAuth client', {
      'app/api/oauth/callback/route.ts': handler,
      'src/client.ts': `export const get = (issuer: string) => fetch(\`\${issuer}/.well-known/oauth-authorization-server\`);
        export const token = () => fetch('https://id.example/oauth/token', { method: 'POST' });`,
    }],
    ['a protected resource', { 'app/.well-known/oauth-protected-resource/route.ts': handler }],
    ['a test that fakes a provider', { 'test/fake.ts': `app.get('/oauth/token', () => 1);` }],
    ['a Go client', { 'main.go': 'var u = issuer + "/oauth/token"\nvar v = "https://id.example/oauth/token"' }],
  ])('passes for %s', (_what, files) => {
    const report = checkAlignment(service(files), [consent]);
    expect(report.errors).toEqual([]);
    expect(state(report, 'ui-oauth-consent')).toBe('not-applicable');
  });

  it.each<[string, Record<string, string>]>([
    ['metadata route file', { 'app/.well-known/oauth-authorization-server/route.ts': handler }],
    ['OpenID provider metadata', { 'src/app/.well-known/openid-configuration/route.ts': handler }],
    ['token route file', { 'app/api/oauth/token/route.ts': handler }],
    ['pages API authorize route', { 'pages/api/oauth/authorize.ts': handler }],
    ['registered handler', { 'src/server.ts': `app.post('/oauth2/token', (req, res) => res.end());` }],
    ['compared path', { 'src/server.ts': `export const f = (p: string) => p === '/oauth/authorize';` }],
    ['rewrite of the metadata path', {
      'next.config.mjs': `export default { rewrites: async () => [{ source: '/.well-known/oauth-authorization-server', destination: '/api/meta' }] };`,
    }],
    ['Go handler', { 'main.go': 'mux.HandleFunc("POST /oauth/token", token)' }],
    ['Python route', { 'app.py': `@app.get('/.well-known/oauth-authorization-server')\ndef meta(): ...` }],
  ])('fails for an authorization server (%s)', (_what, files) => {
    const report = judge(files);
    expect(state(report, 'ui-oauth-consent')).toBe('unanswered');
    expect(report.errors.join('\n')).toContain('OAuth authorization server');
    expect(report.errors.join('\n')).toContain(Object.keys(files)[0]!);
  });
});

describe('wrong use of af-verify.json', () => {
  const errorsOf = (files: Record<string, string>, entries = [client, paging]): string =>
    checkAlignment(service(files), entries).errors.join('\n');
  const none = { noPlace: { client: 'none', paging: 'none' } };

  it('refuses noPlace for an entry in use or with an own version', () => {
    expect(errorsOf({ ...useClient, ...config(none) })).toContain('noPlace "client" is in use');
    expect(errorsOf({ 'src/a.ts': `import 'pg';`, ...config(none) })).toContain('own version');
  });

  it('refuses unknown ids in every list', () => {
    const text = errorsOf(config({
      ...none,
      noPlace: { ...none.noPlace, gone: 'x' },
      exceptions: [{ id: 'other', ...approved }],
      sameRules: { third: 'a.go' },
    }));
    for (const id of ['gone', 'other', 'third']) expect(text).toContain(`unknown id "${id}"`);
  });

  it('refuses empty reasons, unknown keys, wrong shapes and double answers', () => {
    expect(errorsOf(config({ noPlace: { client: '', paging: 'none' } }))).toContain('noPlace.client');
    expect(errorsOf(config({ ...none, noplace: {} }))).toContain('noplace');
    expect(errorsOf(config({ noPlace: ['client'] }))).toContain('alignment.noPlace must be an object');
    expect(errorsOf({ 'af-verify.json': '{' })).toContain('invalid af-verify.json');
    expect(errorsOf(config({ ...none, exceptions: [{ id: 'client', ...approved }] }))).toContain('both');
  });

  it('refuses an exception that nothing needs', () => {
    const files = { ...useClient, ...config({ noPlace: { paging: 'none' }, exceptions: [{ id: 'client', ...approved }] }) };
    expect(errorsOf(files)).toContain('exception for "client"');
  });
});

describe('services in Go or Python', () => {
  const answers = config({ sameRules: { health: 'server/health.go' }, noPlace: { client: 'stores no rows' } });

  it('answers with own code that keeps the rules', () => {
    const dir = tempDir({ 'go.mod': 'module example.test/af-schd\n', 'server/health.go': 'package server\n', ...answers });
    const report = checkAlignment(dir, [client, health], undefined, ['client']);
    expect(report.errors).toEqual([]);
    expect(state(report, 'health')).toBe('same-rules');
    expect(report.service).toBe('af-schd');
  });

  it('wants an existing Go or Python file inside the service', () => {
    for (const file of ['server/missing.go', 'src/own.ts', '../outside.go']) {
      const dir = tempDir({ 'src/own.ts': '', ...config({ sameRules: { health: file } }) });
      expect(checkAlignment(dir, [health]).errors.join('\n')).toContain('sameRules.health');
    }
  });
});

/** A service whose installed core offers the given entries. */
function withCore(entries: CatalogueEntry[], files: Record<string, string> = {}): string {
  return service({
    'node_modules/@agent-fabric/core/package.json': JSON.stringify({
      name: '@agent-fabric/core', version: '9.0.0', type: 'module',
      exports: { './contract': { import: './contract.js', default: './contract.js' } },
    }),
    'node_modules/@agent-fabric/core/contract.js': `export const catalogue = ${JSON.stringify(entries)};`,
    ...files,
  });
}

describe('report', () => {
  it('prints a table by area and writes JSON, also when it fails', async () => {
    const dir = withCore([client, health], useClient);
    const file = join(tempDir(), 'out/xyz.json');
    const result = await alignmentCheck(dir, { reportFile: file })(runOptions);
    expect(result.ok).toBe(false);
    expect(result.output).toContain('| area | used | own | excepted | no place | same rules | not applicable | unanswered |');
    expect(result.output).toContain('| db | 1 | 0 | 0 | 0 | 0 | 0 | 0 |');
    expect(result.output).toContain('| ops | 0 | 0 | 0 | 0 | 0 | 0 | 1 |');
    const report = JSON.parse(readFileSync(file, 'utf8')) as AlignmentReport;
    expect(report).toMatchObject({ kind: 'af-alignment-report', service: 'af-xyz', coreVersion: '9.0.0' });
    expect(report.entries.map((item) => [item.id, item.state])).toEqual([['client', 'used'], ['health', 'unanswered']]);
  });

  it('lists what two or more services keep for themselves as candidates for core', () => {
    const run = (name: string, files: Record<string, string>): AlignmentReport => ({
      ...checkAlignment(service(files), [client, paging]),
      service: name,
    });
    const own = { 'src/a.ts': `import 'pg';` };
    const text = compareAlignmentReports([
      run('af-one', { ...own, ...config({ noPlace: { paging: 'none' } }) }),
      run('af-two', { ...own, ...config({ exceptions: [{ id: 'client', ...approved, files: Object.keys(own) }, { id: 'paging', ...approved }] }) }),
    ]);
    expect(text).toContain('| area | entry | af-one | af-two |');
    expect(text).toContain('| db | client | own | excepted |');
    const candidates = text.slice(text.indexOf('candidates for core'));
    expect(candidates).toContain('client: af-one, af-two');
    expect(candidates).toContain('no streaming cursor');
    expect(candidates).not.toContain('paging');
  });
});

describe('raw fetch() in browser code', () => {
  const safeFetch = entry('safe-fetch', { replaces: ['raw fetch()'] });
  const call = 'export const load = (url: string) => fetch(url);';
  const found = (files: Record<string, string>): string[] =>
    checkAlignment(service(files), [safeFetch]).entries[0]!.own.map((item) => item.file);
  const page = (body: string): string => `'use client';\n${body}`;

  it('does not count a "use client" file, but server code', () => {
    expect(found({
      'src/panel.tsx': `// panel\n"use client";\n${call}`,
      'src/keys/gateway.ts': call,
      'src/late.ts': `${call}\n'use client';`,
    })).toEqual(['src/keys/gateway.ts', 'src/late.ts']);
  });

  it('does not count files under public/, but a route of that name', () => {
    expect(found({
      'public/sw.js': call,
      'apps/web/package.json': '{}',
      'apps/web/public/sw.js': call,
      'src/app/public/route.ts': call,
    })).toEqual(['src/app/public/route.ts']);
  });

  it('does not scan Python virtualenvs and caches', () => {
    expect(found({
      'worker/.venv/lib/python3.13/site-packages/pkg/static/app.js': call,
      'worker/venv/lib/python3.13/site-packages/pkg/static/app.js': call,
      'worker/__pycache__/app.js': call,
      'src/keys/gateway.ts': call,
    })).toEqual(['src/keys/gateway.ts']);
  });

  it('follows relative and @/ imports of browser files over several steps', () => {
    expect(found({
      'src/studio/panel.tsx': page(`import { load } from './api';\nimport '@/lib/hooks';`),
      'src/studio/api.ts': `import { get } from '../lib/get.js';\n${call}`,
      'src/lib/get.ts': call,
      'src/lib/hooks/index.ts': `export * from './poll';`,
      'src/lib/hooks/poll.ts': `export const lazy = () => import('@/lib/lazy');\n${call}`,
      'src/lib/lazy.ts': call,
      'src/keys/gateway.ts': call,
      'test/gateway.test.ts': `import '../src/lib/get';`,
      'apps/web/package.json': '{}',
      'apps/web/src/panel.tsx': page(`import '@/api';`),
      'apps/web/src/api.ts': call,
    })).toEqual(['src/keys/gateway.ts']);
  });

  it('follows imports in a circle', () => {
    expect(found({
      'src/panel.tsx': page(`import './a';`),
      'src/a.ts': `import './b';\n${call}`,
      'src/b.ts': `import './a';\n${call}`,
      'src/c.ts': `import './d';\n${call}`,
      'src/d.ts': `import './c';`,
    })).toEqual(['src/c.ts']);
  });

  it('counts what server code imports too, also indirectly or by export *', () => {
    expect(found({
      'src/panel.tsx': page(`import './both';\nimport './deep';\nimport './star';\nimport './typed';`),
      'src/route.ts': `import './both';\nimport './mid';\nexport * from './star';\nimport type { T } from './typed';`,
      'src/mid.ts': `import './deep';`,
      'src/both.ts': call,
      'src/deep.ts': call,
      'src/star.ts': call,
      'src/typed.ts': call,
      'apps/web/package.json': '{}',
      'apps/web/src/panel.tsx': page(`import './shared';`),
      'apps/web/src/route.ts': `import '@/shared';`,
      'apps/web/src/shared.ts': call,
    })).toEqual(['apps/web/src/shared.ts', 'src/both.ts', 'src/deep.ts', 'src/star.ts']);
  });

  it('counts "use server" files that browser files import, and what they import', () => {
    expect(found({
      'src/panel.tsx': page(`import { save } from './actions';`),
      'src/actions.ts': `'use server';\nimport './send';\n${call}`,
      'src/send.ts': call,
    })).toEqual(['src/actions.ts', 'src/send.ts']);
  });
});

describe('test directories', () => {
  it('does not count directories ending in -test or -tests, but other names', () => {
    const dir = service({
      'docker/agent/image-test/run.mjs': `import 'pg';`,
      'smoke-tests/db.ts': `import 'pg';`,
      'src/latest/db.ts': `import 'pg';`,
      'src/load-testing/db.ts': `import 'pg';`,
      'src/run-test.ts': `import 'pg';`,
    });
    expect(checkAlignment(dir, [client]).entries[0]!.own.map((item) => item.file))
      .toEqual(['src/latest/db.ts', 'src/load-testing/db.ts', 'src/run-test.ts']);
  });
});

describe('command line', () => {
  const quiet = () => {
    const out: string[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((chunk) => (out.push(String(chunk)), true));
    }
    return out;
  };

  it('takes a file after --report only with --alignment', () => {
    expect(parseArgs(['--alignment', '--report', 'a.json', 'svc']).options).toMatchObject({
      alignment: true, alignmentReport: 'a.json', dir: 'svc', report: false,
    });
    expect(parseArgs(['--report', 'svc']).options).toMatchObject({ report: true, dir: 'svc' });
    expect(parseArgs(['--alignment', '--strict-contract', '--report', 'a.json']).options.report).toBe(true);
    expect(parseArgs(['--alignment', '--report']).errors).toEqual(['--report requires a value']);
  });

  it('runs, writes the report and compares saved reports', async () => {
    const out = quiet();
    const dir = withCore([client], useClient);
    const reports = ['one', 'two'].map((name) => join(tempDir(), `${name}.json`));
    for (const file of reports) {
      expect(await main(['--only', 'alignment', '--alignment', '--report', file, dir])).toBe(0);
    }
    expect(await main(['--report-compare', ...reports])).toBe(0);
    expect(out.join('')).toContain('candidates for core');
  });

  it('runs without package.json for a Go service', async () => {
    const out = quiet();
    const dir = tempDir(config({ noPlace: Object.fromEntries(catalogue.map((item) => [item.id, 'none'])) }));
    expect(await main(['--alignment', dir])).toBe(1);
    expect(out.join('')).toContain('noPlace "env-readers" is a required entry');
  });

  it('judges every entry of the real catalogue', async () => {
    // Named af-keys: the one service allowed noPlace for af-keys-introspection.
    const dir = tempDir({ 'package.json': JSON.stringify({ name: 'af-keys' }) });
    mkdirSync(join(dir, 'node_modules/@agent-fabric'), { recursive: true });
    symlinkSync(corePackage, join(dir, 'node_modules/@agent-fabric/core'), 'dir');
    const unanswered = checkAlignment(dir, catalogue);
    expect(unanswered.errors.length).toBeGreaterThan(0);
    const noPlace = catalogue
      .filter((item) => !item.required && !item.everyService && checkAlignment(dir, [item]).entries[0]!.state === 'unanswered')
      .map((item) => item.id);
    write(dir, config({
      noPlace: Object.fromEntries(noPlace.map((id) => [id, 'test fixture'])),
      exceptions: catalogue.filter((item) => item.required || item.everyService).map((item) => ({ id: item.id, ...approved })),
    }));
    const result = await alignmentCheck(dir, { noPlaceAllow: noPlace })(runOptions);
    expect(result.output).not.toContain('FAIL');
    expect(result.ok).toBe(true);
  });

  it('rejects noPlace for body-limit when a non-test source file reads a request body', () => {
    const bodyLimit = catalogue.find((item) => item.id === 'body-limit')!;
    const dir = service({
      ...config({ noPlace: { 'body-limit': 'delegated' } }),
      'src/route.ts': 'export async function POST(req: Request) { return Response.json(await req.text()); }',
    });
    const report = checkAlignment(dir, [bodyLimit]);
    expect(state(report, 'body-limit')).toBe('own');
    expect(report.errors.some((err) => err.includes('noPlace "body-limit" has an own version'))).toBe(true);
  });

  it('allows body-limit to be not-applicable when only test or response calls read bodies', () => {
    const bodyLimit = catalogue.find((item) => item.id === 'body-limit')!;
    const dir = service({
      'src/client.ts': 'export async function load() { const response = await fetch("/api/x"); return response.json(); }',
      'test/route.test.ts': 'export async function check(req: Request) { return req.json(); }',
    });
    const report = checkAlignment(dir, [bodyLimit]);
    expect(state(report, 'body-limit')).toBe('not-applicable');
    expect(report.errors).toEqual([]);
  });
});

describe('texts that match only what they say', () => {
  const found = (text: string, files: Record<string, string>): string[] =>
    checkAlignment(service(files), [entry('x', { replaces: [text] })]).entries[0]!.own.map((item) => item.file);

  it('takes a Map<string, number[]> as rate limiter only by its name', () => {
    const map = 'new Map<string, number[]>()';
    expect(found('Map<string, number[]> rate limiters', {
      'src/embeddings.ts': `export const embeddings = ${map};\nexport class Store { vectors = ${map}; }`,
      'src/hits.ts': `const hitsByIp = ${map};`,
      'src/property.ts': `export class Guard { private readonly attempts = ${map}; }`,
      'src/object.ts': `export const state = { buckets: ${map} };`,
      'src/assigned.ts': `export class Guard { init() { this.requestLog = ${map}; } }`,
      'src/global.ts': `const g = globalThis as any;\nexport const store = (g.rateStore ??= ${map});`,
      'src/fallback.ts': `export const WINDOWS = (globalThis as any).saved ?? ${map};`,
      'src/limit.ts': `export const limiter = ${map};`,
    })).toEqual(['src/assigned.ts', 'src/fallback.ts', 'src/global.ts', 'src/hits.ts', 'src/limit.ts', 'src/object.ts', 'src/property.ts']);
  });

  it('takes skill:// as resource handler only where resources are registered or answered', () => {
    const uri = `'skill://spec-authoring/SKILL.md'`;
    expect(found('custom skill:// resource handlers', {
      'src/prompt.ts': `export const ref = ${uri};\nload.resources(ref);`,
      'src/register.ts': `server.registerResource('s', ${uri}, {}, read);`,
      'src/short.ts': `this.server.resource('s', ${uri}, read);`,
      'src/handler.ts': `server.setRequestHandler(schema, () => ({ uri: ${uri} }));`,
    })).toEqual(['src/handler.ts', 'src/register.ts', 'src/short.ts']);
  });

  it('takes a password field as login form only with /login or a username input', () => {
    const password = '<input type="password" />';
    const form = (body: string): string => `export const F = () => <form>${body}</form>;`;
    expect(found('custom login forms', {
      'src/secret.tsx': form(`<input name="apiKeyName" autoComplete="off" />${password}`),
      'src/label.tsx': form(`<label htmlFor="username">username</label>${password}`),
      'src/action.tsx': `export const F = () => <form action="/api/auth/login">${password}</form>;`,
      'src/template.tsx': `const send = (base: string) => fetch(\`\${base}/login\`);\n${form(password)}`,
      'src/name.tsx': form(`<input name="username" />${password}`),
      'src/complete.tsx': form(`<input autoComplete="username" />${password}`),
    })).toEqual(['src/action.tsx', 'src/complete.tsx', 'src/name.tsx', 'src/template.tsx']);
  });

  it('takes localStorage.setItem as theme provider only with theme in the key or function', () => {
    expect(found('custom localStorage theme providers', {
      'src/settings.ts': `export function save(field: Field, value: string) { localStorage.setItem(field.key, value); }`,
      'src/elsewhere.ts': `const theme = 'dark';\nexport function save(v: string) { localStorage.setItem('draft', v); }`,
      'src/key.ts': `localStorage.setItem('af-Theme', 'dark');`,
      'src/constant.ts': `export const save = (v: string) => window.localStorage.setItem(THEME_KEY, v);`,
      'src/named.ts': `export const setTheme = (v: string) => localStorage.setItem('mode', v);`,
      'src/body.ts': `export function apply(v: string) { document.body.dataset.theme = v; localStorage.setItem('mode', v); }`,
      'src/effect.tsx': `export function ThemeProvider() { useEffect(() => { localStorage.setItem('mode', mode); }, [mode]); }`,
    })).toEqual(['src/body.ts', 'src/constant.ts', 'src/effect.tsx', 'src/key.ts', 'src/named.ts']);
  });
});

describe('names of the operating system', () => {
  const found = (code: string): number =>
    checkAlignment(service({ 'src/a.ts': code }), [entry('x', { replaces: ['untyped process.env access'] })]).entries[0]!.own.length;

  it('are no untyped process.env access', () => {
    expect(found(`process.env.PATH; process.env.HOME; process.env.USER; process.env.SHELL; process.env.LANG;
      process.env.LC_ALL; process.env['LC_CTYPE']; process.env.TZ; process.env.TMPDIR; process.env.TMP;
      process.env.TEMP; process.env.PWD;`)).toBe(0);
  });

  it('does not take other names for them', () => {
    expect(found('process.env.HOME_DIR;')).toBe(1);
    expect(found('process.env.PATH; process.env.CUSTOM_LOG_LEVEL;')).toBe(1);
  });
});

describe('custom JSON-RPC fetch', () => {
  const found = (code: string): number =>
    checkAlignment(service({ 'src/a.ts': code }), [entry('x', { replaces: ['custom JSON-RPC fetch'] })]).entries[0]!.own.length;
  const message = "const body = { jsonrpc: '2.0', id: 1 };";

  it('does not count a file that talks over stdin and stdout', () => {
    expect(found(`${message}\nchild.stdin.write(JSON.stringify(body));`)).toBe(0);
  });

  it('counts a file that also calls fetch', () => {
    expect(found(`${message}\nawait fetch(url, { body: JSON.stringify(body) });`)).toBe(1);
    expect(found(`${message}\nawait globalThis.fetch(url);`)).toBe(1);
  });
});

describe('WWW-Authenticate from core', () => {
  it('is no finding when the value comes from formatBearerWwwAuthenticate', () => {
    const prm = catalogue.find((item) => item.id === 'mcp-prm')!;
    const core = `import { formatBearerWwwAuthenticate as format } from '@agent-fabric/core/mcp';
      import * as mcp from '@agent-fabric/core/mcp';`;
    const dir = service({
      'src/property.ts': `${core}\nexport const a = new Response(null, { headers: { 'WWW-Authenticate': format({}) } });`,
      'src/set.ts': `${core}\nexport const b = (h: Headers) => { const value = mcp.formatBearerWwwAuthenticate({}); h.set('www-authenticate', value); };`,
      'src/index.ts': `${core}\nexport const c = (h: Record<string, string>) => { h['www-authenticate'] = format({}); return [['www-authenticate', format({})]]; };`,
      'src/own.ts': `export const d = { 'www-authenticate': 'Bearer realm="x"' };`,
      'src/mixed.ts': `${core}\nexport const e = [{ 'www-authenticate': format({}) },\n { 'www-authenticate': 'Bearer' }];`,
      'src/lookalike.ts': `const formatBearerWwwAuthenticate = () => 'Bearer';\nexport const f = { 'www-authenticate': formatBearerWwwAuthenticate() };`,
      'src/shadowed.ts': `${core}\nconst value = format({});\nexport const g = (value: string) => ({ 'www-authenticate': value });`,
    });
    const own = checkAlignment(dir, [prm]).entries[0]!.own;
    expect(own.map((item) => `${item.file}:${item.line}`).sort()).toEqual([
      'src/lookalike.ts:2', 'src/mixed.ts:4', 'src/own.ts:1', 'src/shadowed.ts:4',
    ]);
  });
});

describe('parts that ServiceDocument and ServiceShell bring along', () => {
  it('count as used when the service uses the one that brings them', () => {
    const picked = catalogue.filter((item) => ['ui-theme', 'suite-icons'].includes(item.id));
    const states = (code: string): AlignmentState[] => {
      const report = checkAlignment(service({ 'src/layout.tsx': code }), picked);
      return ['ui-theme', 'suite-icons'].map((id) => state(report, id));
    };
    expect(states(`import { ServiceDocument } from '@agent-fabric/core/next/document';\nexport const doc = ServiceDocument;`)).toEqual(['used', 'not-applicable']);
    expect(states(`import { ServiceShell } from '@agent-fabric/core/next';\nexport const shell = ServiceShell;`)).toEqual(['used', 'used']);
    expect(states(`import { ServiceShell } from './shell';\nexport const shell = ServiceShell;`)).toEqual(['not-applicable', 'not-applicable']);
  });
});

describe('everyService model settings entries', () => {
  const EVERY_SERVICE_IDS = catalogue.filter((item) => item.everyService).map((item) => item.id);

  const otherNonEvery = (): Record<string, string> =>
    Object.fromEntries(
      catalogue
        .filter((item) => !item.required && !EVERY_SERVICE_IDS.includes(item.id) &&
          checkAlignment(service(), [item]).entries[0]!.state === 'unanswered')
        .map((item) => [item.id, 'not needed in this small service']),
    );

  const nonEveryIds = (): string[] =>
    catalogue
      .filter((item) => !item.required && !EVERY_SERVICE_IDS.includes(item.id))
      .map((item) => item.id);

  const requiredExceptions = () =>
    catalogue.filter((item) => item.required).map((item) => ({ id: item.id, ...approved }));

  it('marks the eight model-settings entries with everyService: true in the catalogue', () => {
    for (const id of EVERY_SERVICE_IDS) {
      const found = catalogue.find((item) => item.id === id);
      expect(found, `missing catalogue entry ${id}`).toBeDefined();
      expect(found?.everyService, `expected everyService: true on ${id}`).toBe(true);
    }
  });

  /** These tests inject every non-everyService id; af-keys-introspection holds only for af-keys. */
  const asKeys = { 'package.json': JSON.stringify({ name: 'af-keys' }) };

  it('passes when a small Node service imports all everyService model-settings entries', () => {
    const imports = EVERY_SERVICE_IDS.map((id, index) => {
      const item = catalogue.find((entry) => entry.id === id)!;
      const [mod, names] = Object.entries(item.exports)[0]!;
      return `import { ${names[0]} as exp_${index} } from '${mod}';\nvoid exp_${index};`;
    }).join('\n');
    const dir = service({
      'src/models.ts': imports,
      ...asKeys,
      ...config({ noPlace: otherNonEvery(), exceptions: requiredExceptions() }),
    });
    const report = checkAlignment(dir, catalogue, undefined, nonEveryIds());
    expect(report.errors).toEqual([]);
    for (const id of EVERY_SERVICE_IDS) {
      expect(state(report, id)).toBe('used');
    }
  });

  it('fails when a small Node service lacks the everyService model-settings entries', () => {
    const dir = service({
      ...config({ noPlace: otherNonEvery(), exceptions: requiredExceptions() }),
    });
    const report = checkAlignment(dir, catalogue);
    expect(report.errors.length).toBeGreaterThanOrEqual(EVERY_SERVICE_IDS.length);
    for (const id of EVERY_SERVICE_IDS) {
      expect(state(report, id)).toBe('unanswered');
    }
  });

  it('refuses noPlace for an everyService entry in a Node service', () => {
    const dir = service({
      ...config({
        noPlace: { ...otherNonEvery(), 'model-provider-routes': 'not needed' },
        exceptions: requiredExceptions(),
      }),
    });
    const report = checkAlignment(dir, catalogue);
    expect(report.errors.some((err) => err.includes('noPlace "model-provider-routes"'))).toBe(true);
    expect(state(report, 'model-provider-routes')).toBe('unanswered');
  });

  it('accepts an approved exception for an everyService entry in a Node service', () => {
    const dir = service({
      ...asKeys,
      ...config({
        noPlace: otherNonEvery(),
        exceptions: [
          ...requiredExceptions(),
          ...EVERY_SERVICE_IDS.map((id) => ({ id, ...approved })),
        ],
      }),
    });
    const report = checkAlignment(dir, catalogue, undefined, nonEveryIds());
    expect(report.errors).toEqual([]);
    for (const id of EVERY_SERVICE_IDS) {
      expect(state(report, id)).toBe('excepted');
    }
  });

  it('allows noPlace for everyService entries in a Go or Python service without package.json', () => {
    const dir = tempDir({
      'go.mod': 'module example.com/af-keys\n',
      'main.go': 'package main\nfunc main() {}\n',
      ...config({
        noPlace: {
          ...otherNonEvery(),
          ...Object.fromEntries(EVERY_SERVICE_IDS.map((id) => [id, 'Go service checked by HTTP addresses only'])),
        },
        sameRules: Object.fromEntries(catalogue.filter((item) => item.required).map((item) => [item.id, 'main.go'])),
      }),
    });
    const report = checkAlignment(dir, catalogue, undefined, [...nonEveryIds(), ...EVERY_SERVICE_IDS]);
    expect(report.errors).toEqual([]);
  });

  it('requires model-specialists and models-rerank on a Node service even without those features', () => {
    const dir = service({
      ...asKeys,
      ...config({
        noPlace: {
          ...otherNonEvery(),
          'model-specialists': 'service has no OCR or speech',
          'models-rerank': 'service has no TS reranking',
        },
        exceptions: requiredExceptions(),
      }),
    });
    const report = checkAlignment(dir, catalogue, undefined, nonEveryIds());
    expect(report.errors.some((err) => err.includes('noPlace "model-specialists" is a required entry'))).toBe(true);
    expect(report.errors.some((err) => err.includes('noPlace "models-rerank" is a required entry'))).toBe(true);
  });
});

describe('sign-on routes', () => {
  const oidcEntry = entry('oidc', { area: 'auth', exports: { '@agent-fabric/core/auth': ['createOidcHandlers'] } });
  const lib = {
    'src/lib/auth.ts': `import { createOidcHandlers } from '@agent-fabric/core/auth';
      export const oidc = createOidcHandlers({ client: { redirectUri: '/api/auth/oidc/callback' } });`,
  };
  const route = `import { oidc } from '@/lib/auth';\nexport const GET = (r: Request) => oidc.login(r);`;
  const next = (...paths: string[]): Record<string, string> =>
    Object.fromEntries(paths.map((path) => [`src/app/api/auth/${path}/route.ts`, route]));
  const program = (server: string): Record<string, string> => ({
    'af-verify.json': JSON.stringify({ walk: { start: ['node', 'src/server.ts'] } }),
    'src/server.ts': `import { oidc } from './lib/auth.ts';\n${server}`,
    ...lib,
  });
  const run = (files: Record<string, string>, noPlaceAllow?: readonly string[]) =>
    checkAlignment(service(files), [oidcEntry], undefined, noPlaceAllow);
  const missing = (report: AlignmentReport): string[] =>
    report.errors.map((error) => /no sign-on route (\S+)/.exec(error)?.[1] ?? error);
  const all = ['/api/auth/oidc/login', '/api/auth/oidc/callback', '/api/auth/oidc/logout'];

  it('passes a service with all three route files', () => {
    expect(run({ ...lib, ...next('oidc/login', 'oidc/callback', 'oidc/logout') }).errors).toEqual([]);
  });

  it('names each address that has no route file', () => {
    const report = run({ ...lib, ...next('oidc', 'oidc/callback') });
    expect(missing(report)).toEqual(['/api/auth/oidc/login', '/api/auth/oidc/logout']);
    expect(report.errors[0]).toContain('src/lib/auth.ts:1');
  });

  it('accepts a catch-all route that reaches the handlers, not another one', () => {
    expect(run({ ...lib, ...next('oidc/[action]') }).errors).toEqual([]);
    expect(run({ ...lib, ...next('[...path]') }).errors).toEqual([]);
    const other = { 'src/app/api/[...path]/route.ts': 'export const GET = () => new Response();' };
    expect(missing(run({ ...lib, ...other }))).toEqual(all);
  });

  it('passes a service without OIDC', () => {
    const files = {
      'src/app/api/auth/login/route.ts': 'export const POST = () => new Response();',
      ...config({ noPlace: { oidc: 'local sign-in only' } }),
    };
    expect(run(files, ['oidc']).errors).toEqual([]);
  });

  it('reads the addresses of a service with its own start program', () => {
    const full = `const routes = { 'GET /api/auth/oidc/login': oidc.login, '/api/auth/oidc/callback': oidc.callback };
      if (path === '/api/auth/oidc/logout') oidc.logout(request);`;
    expect(run(program(full)).errors).toEqual([]);
    const short = `if (path === '/api/auth/oidc') oidc.login(request);
      if (path === '/api/auth/oidc/callback') oidc.callback(request);`;
    expect(missing(run(program(short)))).toEqual(['/api/auth/oidc/login', '/api/auth/oidc/logout']);
    expect(run(program(`if (path.startsWith('/api/auth/oidc/')) handle(oidc, path);`)).errors).toEqual([]);
    expect(run(program(`app.all('/api/auth/oidc/:action', oidc);`)).errors).toEqual([]);
  });

  it('does not take a redirect address for a route', () => {
    expect(missing(run(program('')))).toEqual(all);
  });

  it('can be answered with an approved exception', () => {
    const answer = { ...approved, id: 'oidc', files: ['src/lib/auth.ts'] };
    const report = run({ ...lib, ...config({ exceptions: [answer] }) });
    expect(report.errors).toEqual([]);
    expect(state(report, 'oidc')).toBe('excepted');
  });
});

describe('hand-drawn service SVGs', () => {
  const suiteIcons = catalogue.find((item) => item.id === 'suite-icons')!;
  const own = (code: string) =>
    checkAlignment(service({ 'src/component.tsx': code }), [suiteIcons]).entries[0]!.own;

  it('does not flag data-drawn SVG charts', () => {
    const code = `
      export function LineChart({ width, height, linePath, pts }: { width: number; height: number; linePath: string; pts: string }) {
        return (
          <div>
            <svg viewBox={\`0 0 \${width} \${height}\`}><path d={linePath} /></svg>
            <svg viewBox="0 0 600 300"><path d="M0 100 L600 50" /></svg>
            <svg viewBox="0 0 24 24" width="100%" height={240}><polyline points={pts} /></svg>
            <svg viewBox="0 0 24 24"><path d={linePath} /></svg>
          </div>
        );
      }`;
    expect(own(code)).toEqual([]);
  });

  it('still flags hand-drawn icon SVGs', () => {
    const dir = service({
      'src/viewbox-icon.tsx': `export const IconA = () => <svg viewBox="0 0 24 24" className="w-5 h-5"><path d="M12 2L2 7l10 5 10-5-10-5z" /></svg>;`,
      'src/sized-icon.tsx': `export const IconB = () => <svg width={20} height={20} fill="none"><path d="M4 6h16M4 12h16" /></svg>;`,
    });
    const findings = checkAlignment(dir, [suiteIcons]).entries[0]!.own;
    expect(findings.map((item) => item.file).sort()).toEqual(['src/sized-icon.tsx', 'src/viewbox-icon.tsx']);
  });
});

describe('OpenAI-compatible server and client', () => {
  const aiClient = (text: string, files: Record<string, string>): string[] =>
    checkAlignment(service(files), [entry('x', { replaces: [text] })]).entries[0]!.own.map((item) => item.file);

  it('does not take a service\'s own /v1/models route or declaration as discovery', () => {
    expect(aiClient('custom /v1/models discovery', {
      'src/lib/openapi.ts': `export const spec = { paths: { '/api/v1/models': { get: { summary: 'List models' } } } };`,
      'src/lib/openapi-route.ts': `route('get', '/api/v1/models', 'openai', { summary: 'List models' });`,
      'src/lib/routes.ts': `export const routes = [{ method: 'GET', path: '/api/v1/models', summary: 'List models' }];`,
      'src/server.ts': `app.get('/v1/models', (req, res) => res.json({ data: [] }));\nrouter.get('/v1/models', async function list() {});`,
    })).toEqual([]);
  });

  it('does not take a mapped method/path route list as discovery', () => {
    expect(aiClient('custom /v1/models discovery', {
      'src/routes.ts': `export const r = ([['GET','/api/v1/models']] as const).map(([method,path])=>({method,path}));`,
      'src/routes-plain.ts': `export const routes = [['GET', '/api/v1/models']].map(([method, path]) => ({ method, path }));`,
    })).toEqual([]);
  });

  it('still takes requests beside or inside method/path tuples as discovery', () => {
    expect(aiClient('custom /v1/models discovery', {
      'src/routes-fetch.ts': `export const r = ([['GET','/api/v1/models']] as const).map(([method,path])=>({method,path}));
        export const list = () => fetch('/api/v1/models');`,
      'src/tuple-fetch.ts': `export const requests = [['GET', fetch('/api/v1/models')]];`,
      'src/mapped-fetch.ts': `export const requests = ([['GET', '/api/v1/models']] as const).map(([method, path]) => fetch(path, { method }));`,
      'src/tuple-request.ts': `send(['GET', '/api/v1/models']);`,
      'src/mapped-request.ts': `send(([['GET', '/api/v1/models']] as const).map(([method, path]) => ({ method, path })));`,
      'src/mapper-effect.ts': `export const routes = [['GET', '/api/v1/models']].map(([method, path]) => ({ method, path: fetch(path) }));`,
    })).toEqual(['src/mapped-fetch.ts', 'src/mapped-request.ts', 'src/mapper-effect.ts', 'src/routes-fetch.ts', 'src/tuple-fetch.ts', 'src/tuple-request.ts']);
  });

  it('takes a call of /v1/models as discovery', () => {
    expect(aiClient('custom /v1/models discovery', {
      'src/fetch.ts': 'export const list = (baseUrl: string) => fetch(`${baseUrl}/v1/models`);',
      'src/fetch-literal.ts': `export const listAll = () => fetch('https://api.example.com/v1/models');`,
      'src/url.ts': `export const url = (base: string) => new URL('/api/v1/models', base);`,
      'src/request.ts': `send({ method: 'GET', path: '/v1/models' });`,
      'src/get.ts': `client.get('/v1/models', { headers });`,
      'src/node.ts': `https.get('https://api.example.com/v1/models', (res) => read(res));`,
      'src/options.ts': `export const options = { endpoint: '/v1/models' };`,
    })).toEqual(['src/fetch-literal.ts', 'src/fetch.ts', 'src/get.ts', 'src/node.ts', 'src/options.ts', 'src/request.ts', 'src/url.ts']);
  });

  it('does not take a served [DONE] as a check', () => {
    expect(aiClient('manual SSE [DONE] checks', {
      'src/app/api/v1/chat/completions/route.ts': `
        export function POST() {
          return new Response(new ReadableStream({ start(c) {
            c.enqueue(encoder.encode('data: [DONE]\\n\\n'));
            send('[DONE]');
            stream.writeSSE({ data: '[DONE]' });
            res.write(\`data: [DONE]\`);
          } }));
        }`,
      'src/constant.ts': `export const DONE = 'data: [DONE]';\nres.write(DONE);`,
    })).toEqual([]);
  });

  it('takes a comparison with [DONE] as a check', () => {
    expect(aiClient('manual SSE [DONE] checks', {
      'src/equal.ts': `export const end = (line: string) => line === '[DONE]';`,
      'src/trim.ts': `export const end = (data: string) => data.trim() !== 'data: [DONE]';`,
      'src/switch.ts': `switch (data) { case '[DONE]': break; }`,
      'src/includes.ts': `export const end = (chunk: string) => chunk.includes('[DONE]');`,
      'src/starts.ts': `export const end = (chunk: string) => chunk.startsWith('data: [DONE]');`,
      'src/named.ts': `const DONE = '[DONE]';\nexport const end = (data: string) => data === DONE;`,
    })).toEqual(['src/equal.ts', 'src/includes.ts', 'src/named.ts', 'src/starts.ts', 'src/switch.ts', 'src/trim.ts']);
  });
});

describe('rights and audit contract used through core', () => {
  const rights = catalogue.find((item) => item.id === 'rights-and-audit-contract')!;

  it.each([
    ['@agent-fabric/core/auth', 'authenticateActor'],
    ['@agent-fabric/core/db', 'createAuditRecorder'],
  ])('counts %s %s, which applies the contract inside core', (module, name) => {
    const dir = service({ 'src/x.ts': `import { ${name} } from '${module}';\n${name}();` });
    const report = checkAlignment(dir, [rights]);
    expect(report.errors).toEqual([]);
    expect(state(report, rights.id)).toBe('used');
  });

  it.each([
    'a2a-server', 'protocol-handlers', 'agent-runner', 'agent-sse',
    'agent-definitions', 'settings-agent', 'ai-fallback', 'reranking',
  ])(
    'counts createServiceAgents as a use of %s', (id) => {
      const dir = service({ 'src/x.ts': "import { createServiceAgents } from '@agent-fabric/core/agent';\ncreateServiceAgents({} as never);" });
      const report = checkAlignment(dir, [catalogue.find((item) => item.id === id)!]);
      expect(state(report, id)).toBe('used');
    });

  it('does not count another createServiceAgents as a use of ai-fallback', () => {
    const dir = service({ 'src/x.ts': "import { createServiceAgents } from './own';\ncreateServiceAgents();" });
    const report = checkAlignment(dir, [catalogue.find((item) => item.id === 'ai-fallback')!]);
    expect(state(report, 'ai-fallback')).toBe('not-applicable');
  });

  describe('core model roles as a use of ai-fallback', () => {
    const fallback = catalogue.find((item) => item.id === 'ai-fallback')!;
    const define = "import { defineModelRoles } from '@agent-fabric/core/ai';\nexport const roles = defineModelRoles('af-x');\n";
    const ownLoop = 'export async function run(models: string[]) { for (const m of models) { try { return await complete(m); } catch {} } }';

    it.each([
      ['in the same file', { 'src/models.ts': `${define}roles.resolveRole('chat');` }, 'src/models.ts:3'],
      ['in another file of the service', {
        'src/models.ts': define,
        'src/chat.ts': "export const chat = (models: any) => models.roles.resolveRole('chat');",
      }, 'src/chat.ts:1'],
    ])('counts defineModelRoles with a resolveRole call %s', (_, files, place) => {
      const report = checkAlignment(service(files), [fallback]);
      expect(report.errors).toEqual([]);
      expect(state(report, 'ai-fallback')).toBe('used');
      expect(report.entries[0]!.used).toEqual([place]);
    });

    it.each([
      ['defineModelRoles with no resolveRole call', { 'src/models.ts': define }],
      ['a resolveRole call without defineModelRoles', { 'src/x.ts': "export const f = (rbac: any) => rbac.resolveRole('admin');" }],
      ["a defineModelRoles of the service's own", {
        'src/x.ts': "import { defineModelRoles } from './own';\ndefineModelRoles().resolveRole('chat');",
      }],
      ['defineModelRoles in a test only', {
        'test/models.test.ts': define,
        'src/x.ts': "export const f = (rbac: any) => rbac.resolveRole('admin');",
      }],
    ])('does not count %s', (_, files) => {
      const report = checkAlignment(service(files), [fallback]);
      expect(state(report, 'ai-fallback')).toBe('not-applicable');
    });

    it('still reports an own fallback loop beside resolveRole', () => {
      const dir = service({ 'src/models.ts': `${define}roles.resolveRole('chat');`, 'src/ai.ts': ownLoop });
      const report = checkAlignment(dir, [fallback]);
      expect(state(report, 'ai-fallback')).toBe('own');
      expect(report.entries[0]!.own.map((found) => found.file)).toEqual(['src/ai.ts']);
    });
  });

  it('is answered in af-template', () => {
    const dir = fileURLToPath(new URL('../../../template', import.meta.url));
    const report = checkAlignment(dir, catalogue);
    expect(state(report, rights.id)).toBe('used');
    expect(state(report, 'ai-fallback')).toBe('used');
    // The template is no authorization server, so ui-oauth-consent is not applicable.
    expect(state(report, 'ui-oauth-consent')).toBe('not-applicable');
    // The template is the working example: it passes with no stale or missing answer.
    expect(report.errors).toEqual([]);
  });
});

describe('AST/behavioural detectors for SSE, FILES, ROUTES, and webhooks', () => {
  const ownFiles = (replaces: string, files: Record<string, string>, extra: Partial<CatalogueEntry> = {}): string[] =>
    checkAlignment(service(files), [entry('x', { replaces: [replaces], ...extra })]).entries[0]!.own.map((item) => item.file);

  it('detects manual SSE parsing via getReader + TextDecoder + data: without literal [DONE]', () => {
    const files = {
      'src/sse-client.ts': `
        export async function readEvents(res: Response) {
          const reader = res.body!.getReader();
          const decoder = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            for (const line of decoder.decode(value).split('\\n')) {
              if (line.startsWith('data:')) handle(line.slice(5));
            }
          }
        }`,
      'src/concat-done.ts': `export const isDone = (s: string) => s === '[' + 'DONE' + ']';`,
    };
    expect(ownFiles('manual SSE [DONE] checks', files)).toEqual(['src/concat-done.ts', 'src/sse-client.ts']);
  });

  it('does not trigger FILES for test fixtures or non-OpenAPI json', () => {
    expect(ownFiles('shadcn/ui duplicates', {
      'test/fixtures/components/ui/button.tsx': `export function Button() { return <button />; }`,
      'tests/__mocks__/components/ui/tabs.tsx': `export const Tabs = () => <div />;`,
      'src/components/ui/button.tsx': `export function Button() { return <button />; }`,
    })).toEqual(['src/components/ui/button.tsx']);

    expect(ownFiles('hand-written openapi.json', {
      'test/fixtures/openapi.json': JSON.stringify({ openapi: '3.1.0', paths: { '/x': {} } }),
      'src/not-openapi/openapi.json': JSON.stringify({ note: 'unrelated config' }),
      'public/openapi.json': JSON.stringify({ openapi: '3.1.0', info: { title: 'x', version: '1' }, paths: {} }),
    })).toEqual(['public/openapi.json']);
  });

  it('detects non-App-Router route handlers and renamed segments unless they delegate to core', () => {
    const healthEntry = {
      area: 'ops',
      exports: { '@agent-fabric/core/ops': ['createHealthHandler'] },
    };
    expect(ownFiles('custom /health and /ready route handlers', {
      'src/pages/api/health.ts': `export default function handler(req: any, res: any) { res.status(200).json({ ok: true }); }`,
      'src/server.ts': `app.get('/ready', (req, res) => res.json({ ok: true }));`,
      'src/app/api/v1/health/route.ts': `export const GET = () => Response.json({ ok: true });`,
      'src/lib/documented.ts': `
        route('get', '/health', 'ops', { summary: 'Health check' });
        route('get', '/ready', 'ops', { summary: 'Ready check' });`,
      'src/lib/openapi.ts': `route('get', '/api/v1/health', 'ops', { summary: 'Health' });`,
      'src/delegated.ts': `
        import { createHealthHandler } from '@agent-fabric/core/ops';
        app.get('/health', createHealthHandler());`,
    }, healthEntry)).toEqual([
      'src/app/api/v1/health/route.ts',
      'src/pages/api/health.ts',
      'src/server.ts',
    ]);

    expect(ownFiles('custom /api/audit GET handlers', {
      'src/lib/documented.ts': `route('get', '/api/audit', 'audit', { summary: 'List audit' });`,
      'src/app/api/audit/route.ts': `export const GET = () => Response.json({ items: [] });`,
    })).toEqual(['src/app/api/audit/route.ts']);

    expect(ownFiles('custom /settings pages', {
      'src/pages/settings.tsx': `export default function Settings() { return <main />; }`,
    })).toEqual(['src/pages/settings.tsx']);
  });

  it('detects createHmac + fetch webhooks without literal "webhook" and ignores comments for SSE encoders', () => {
    expect(ownFiles('custom webhook fetch + HMAC signing', {
      'src/deliver.ts': `
        import { createHmac } from 'node:crypto';
        export async function deliver(url: string, body: string, secret: string) {
          const sig = createHmac('sha256', secret).update(body).digest('hex');
          return fetch(url, { method: 'POST', headers: { 'x-sig': sig }, body });
        }`,
      'src/sign-only.ts': `
        import { createHmac } from 'node:crypto';
        // webhook signature helper only, no fetch
        export const sign = (s: string, b: string) => createHmac('sha256', s).update(b).digest('hex');`,
    })).toEqual(['src/deliver.ts']);

    expect(ownFiles('custom ReadableStream SSE encoders', {
      'src/comment-only.ts': `// text/event-stream mentioned in comment\nexport const s = new ReadableStream({});`,
      'src/sse-stream.ts': `
        export function stream() {
          return new Response(new ReadableStream({ start(c) { c.enqueue('data: ok\\n\\n'); } }), {
            headers: { 'content-type': 'text/event-stream' },
          });
        }`,
    })).toEqual(['src/sse-stream.ts']);
  });
});

describe('AST call-context detectors for SQL, headers/secrets, and endpoints', () => {
  const ownFiles = (replaces: string, files: Record<string, string>): string[] =>
    checkAlignment(service(files), [entry('x', { replaces: [replaces] })]).entries[0]!.own.map((item) => item.file);

  it('does not trigger BEGIN/COMMIT/ROLLBACK on non-SQL strings, but triggers on SQL execution calls', () => {
    expect(ownFiles('BEGIN / COMMIT / ROLLBACK', {
      'src/state.ts': `
        export type TxAction = 'BEGIN' | 'COMMIT' | 'ROLLBACK';
        export function apply(action: TxAction) {
          if (action === 'COMMIT') return 'committed';
          if (action === 'ROLLBACK') return 'rolled back';
          return 'started';
        }`,
      'src/sql-direct.ts': `export async function tx(client: any) { await client.query('COMMIT'); }`,
      'src/sql-const.ts': `const CMD = 'ROLLBACK';\nexport async function tx(db: any) { await db.execute(CMD); }`,
      'src/sql-tag.ts': `export async function tx(db: any, sql: any) { await db.execute(sql\`BEGIN IMMEDIATE\`); }`,
    })).toEqual(['src/sql-const.ts', 'src/sql-direct.ts', 'src/sql-tag.ts']);
  });

  it('detects pg_advisory_lock and renamed _migrations tables in SQL call context only', () => {
    expect(ownFiles('pg_advisory_lock', {
      'src/docs.ts': `export const help = 'Uses pg_advisory_lock internally';`,
      'src/lock.ts': `export const lock = (client: any, k: string) => client.query('SELECT pg_advisory_lock(hashtext($1))', [k]);`,
    })).toEqual(['src/lock.ts']);

    expect(ownFiles('custom _migrations tables', {
      'src/docs.ts': `export const note = 'CREATE TABLE schema_migrations (id text)';`,
      'src/renamed.ts': `export const init = (sqlite: any) => sqlite.exec('CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY)');`,
      'src/custom.ts': `export const init = (pool: any) => pool.query('CREATE TABLE db_migration_history (id text)');`,
    })).toEqual(['src/custom.ts', 'src/renamed.ts']);
  });

  it('detects drizzle-kit migrate in package.json scripts and split-arg exec calls', () => {
    expect(ownFiles('drizzle-kit migrate', {
      'package.json': JSON.stringify({ name: 'af-xyz', scripts: { migrate: 'drizzle-kit migrate' } }),
      'src/docs.ts': `export const cmd = 'run drizzle-kit migrate manually';`,
      'src/split.ts': `import { spawn } from 'node:child_process';\nspawn('npx', ['drizzle-kit', 'migrate']);`,
    })).toEqual(['package.json', 'src/split.ts']);
  });

  it('does not trigger header detectors on CORS/docs/redaction lists, and catches constant indirection', () => {
    expect(ownFiles('x-tenant-id header parsing', {
      'src/cors.ts': `export const corsConfig = { allowedHeaders: ['content-type', 'x-tenant-id', 'authorization'] };`,
      'src/openapi.ts': `export const param = { name: 'x-tenant-id', in: 'header' };`,
      'src/read.ts': `export const getTenant = (req: Request) => req.headers.get('x-tenant-id');`,
      'src/const.ts': `const HDR = 'x-tenant-id';\nexport const getTenant = (headers: Headers) => headers.get(HDR);`,
    })).toEqual(['src/const.ts', 'src/read.ts']);

    expect(ownFiles('x-forwarded-for parsing', {
      'src/redact.ts': `export const REDACT = ['x-forwarded-for', 'cookie'];`,
      'src/req.ts': `export const ip = (req: any) => req.headers['x-forwarded-for'];`,
    })).toEqual(['src/req.ts']);

    expect(ownFiles('custom OpenBao HTTP clients', {
      'src/redact.ts': `export const SENSITIVE_HEADERS = ['authorization', 'x-vault-token'];`,
      'src/fetch.ts': `const HDR = 'x-vault-token';\nexport const read = (u: string, t: string) => fetch(u, { headers: { [HDR]: t } });`,
    })).toEqual(['src/fetch.ts']);

    expect(ownFiles('custom CSP and HSTS header maps', {
      'src/docs.ts': `export const headersList = ['content-security-policy', 'strict-transport-security'];`,
      'src/set.ts': `export const apply = (res: any) => res.setHeader('Content-Security-Policy', "default-src 'self'");`,
      'src/map.ts': `export const secHeaders = { 'Strict-Transport-Security': 'max-age=31536000' };`,
      'next.config.mjs': `export default { async headers() { return [{ source: '/:path*', headers: [{ key: 'Content-Security-Policy', value: "default-src 'self'" }] }]; } };`,
    })).toEqual(['next.config.mjs', 'src/map.ts', 'src/set.ts']);

    expect(ownFiles('placeholder secret checks', {
      'src/docs.ts': `export const msg = 'change-me before deploying';`,
      'src/check.ts': `const DEF = 'change-me';\nexport const bad = (s: string) => s === DEF;`,
    })).toEqual(['src/check.ts']);
  });

  it('does not trigger endpoint/service detectors on declaresRoute or non-HTTP strings, and catches HTTP calls', () => {
    expect(ownFiles('direct fetch to af-keys /introspect', {
      'src/server.ts': `app.post('/introspect', (req: any, res: any) => res.json({ active: true }));`,
      'src/openapi.ts': `export const spec = { paths: { '/api/keys/introspect': { post: { summary: 'Introspect' } } } };`,
      'src/client.ts': `export const check = (base: string) => fetch(\`\${base}/api/keys/introspect\`, { method: 'POST' });`,
    })).toEqual(['src/client.ts']);

    expect(ownFiles('custom OTLP fetch exporters', {
      'src/route.ts': `route('post', '/v1/traces', 'otel', { summary: 'Receive traces' });`,
      'src/docs.ts': `export const info = 'OTLP endpoint is /v1/traces';`,
      'src/send.ts': `export const send = (url: string, body: string) => axios.post(\`\${url}/v1/traces\`, body);`,
    })).toEqual(['src/send.ts']);

    expect(ownFiles('custom /rerank fetch wrappers', {
      'src/routes.ts': `export const routes = [{ method: 'POST', path: '/rerank', summary: 'Rerank' }];`,
      'src/call.ts': `const ep = '/rerank';\nexport const run = (b: string) => fetch(\`\${b}\${ep}\`, { method: 'POST' });`,
    })).toEqual(['src/call.ts']);

    expect(ownFiles('custom /audio/transcriptions, /audio/speech, and OCR fetch wrappers', {
      'src/server.ts': `app.post('/v1/audio/transcriptions', (req: any, res: any) => res.json({}));`,
      'src/call.ts': `export const tts = (b: string) => fetch(\`\${b}/audio/speech\`, { method: 'POST' });`,
    })).toEqual(['src/call.ts']);

    expect(ownFiles('presidio clients', {
      'src/docs.ts': `export const label = 'presidio analyzer';`,
      'src/client.ts': `export const analyze = (body: string) => fetch('http://presidio-analyzer:5002/analyze', { method: 'POST', body });`,
    })).toEqual(['src/client.ts']);
  });
});

describe('a package-free second process', () => {
  const readers = catalogue.find((item) => item.id === 'env-readers')!;
  const contract = catalogue.find((item) => item.id === 'env-contract')!;
  const files: Record<string, string> = {
    ...config({}),
    'af-verify.json': JSON.stringify({ processes: [{ entry: 'src/proxy/server.ts', env: 'src/proxy/env.ts' }] }),
    'src/app.ts': `import { getEnvInt } from '@agent-fabric/core/config';\nimport { defineServiceEnv } from '@agent-fabric/core/contract';\ngetEnvInt('X', 1);\ndefineServiceEnv('af-xyz', {});`,
    'src/proxy/env.ts': `
      export const envContract = { PROXY_PORT: 'listen port', PROXY_TOKEN_FILE: 'token file' };
      import { readFileSync } from 'node:fs';
      export const port = Number(process.env.PROXY_PORT ?? 2375);
      export const token = readFileSync(process.env.PROXY_TOKEN_FILE!, 'utf8');`,
    'src/proxy/server.ts': `import { port } from './env.js';\nexport const listening = port;`,
  };

  it('has its own env reader and env contract without an exception', () => {
    const report = checkAlignment(service(files), [readers, contract]);
    expect(report.errors).toEqual([]);
    expect(state(report, 'env-readers')).toBe('used');
    expect(state(report, 'env-contract')).toBe('used');
  });

  it('reads the environment only in its env reader', () => {
    const report = checkAlignment(service({
      ...files,
      'src/proxy/server.ts': `import { port } from './env.js';\nexport const listening = Number(process.env.PROXY_PORT ?? port);`,
    }), [readers, contract]);
    expect(state(report, 'env-readers')).toBe('own');
    expect(state(report, 'env-contract')).toBe('own');
    expect(report.errors.join('\n')).not.toContain('src/proxy/env.ts');
  });

  it('gets nothing when it loads a package', () => {
    const report = checkAlignment(service({
      ...files,
      'src/proxy/server.ts': `import 'left-pad';\nimport { port } from './env.js';\nexport const listening = port;`,
    }), [readers, contract]);
    expect(report.errors.join('\n')).toContain('processes[0]');
    expect(state(report, 'env-readers')).toBe('own');
    expect(state(report, 'env-contract')).toBe('own');
  });
});

describe('security-headers: af-keys with per-path overrides (core task 4e246c4f)', () => {
  // af-keys 2589b3f next.config.mjs and src/proxy.ts, rewritten from filtering and `headers.delete` to `pathOverrides`.
  const overrides = `const pathOverrides = {
  '/oauth/authorize': { referrerPolicy: 'same-origin' },
};`;
  const nextConfig = `import { buildSecurityHeaders } from '@agent-fabric/core/ops';

${overrides}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  poweredByHeader: false,
  serverExternalPackages: ['better-sqlite3', 'pg'],
  outputFileTracingIncludes: {
    '/oauth/authorize': ['./node_modules/@agent-fabric/core/dist/styles.css'],
  },
  async headers() {
    const hsts = process.env.NODE_ENV === 'production';
    const rule = (source, pathname) => ({
      source,
      headers: Object.entries(buildSecurityHeaders({ hsts, pathname, pathOverrides }))
        .map(([key, value]) => ({ key, value })),
    });
    return [rule('/:path((?!oauth/authorize/?$).*)', '/'), rule('/oauth/authorize', '/oauth/authorize')];
  },
};

export default nextConfig;
`;
  const proxy = `import { NextResponse, type NextRequest } from 'next/server';
import { applySecurityHeaders, createUiGate } from '@agent-fabric/core/ops';

const uiGate = createUiGate();

${overrides}

export function proxy(request: NextRequest | Request): Response {
  const blocked = uiGate(request);
  const pathname = 'nextUrl' in request ? request.nextUrl.pathname : new URL(request.url).pathname;
  let response: Response;
  if (blocked) {
    response = blocked;
  } else {
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set('x-pathname', pathname);
    response = NextResponse.next({ request: { headers: requestHeaders } });
  }
  return applySecurityHeaders(response, {
    hsts: process.env.NODE_ENV === 'production',
    pathname,
    pathOverrides: blocked ? undefined : pathOverrides,
  });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon\\\\.ico|icon\\\\.svg).*)'],
};
`;

  it('passes without a security-headers exception', () => {
    const securityHeaders = catalogue.find((item) => item.id === 'security-headers')!;
    const dir = service({ 'next.config.mjs': nextConfig, 'src/proxy.ts': proxy, ...config({ exceptions: [] }) });
    const report = checkAlignment(dir, [securityHeaders]);
    expect(report.errors).toEqual([]);
    expect(state(report, 'security-headers')).toBe('used');
  });
});

describe('sessions: core session store and own revocation', () => {
  const sessions = catalogue.find((item) => item.id === 'sessions')!;
  const NO_STORE = 'sessions without createSqlSessionStore';
  const OWN_STORE = 'own session stores';
  const OWN_REVOCATION = 'own session revocation';
  const stored = `
    import { createSessionManager, createSqlSessionStore } from '@agent-fabric/core/auth';
    export const manager = createSessionManager({ secret: 's', store: createSqlSessionStore(db) });`;

  const run = (files: Record<string, string>, alignment: object = {}) => {
    const report = checkAlignment(service({ ...files, ...config(alignment) }), [sessions]);
    const item = report.entries[0]!;
    return { report, item, found: item.own.map((found) => `${found.file} (${found.replaces})`).sort() };
  };

  it('flags signed tokens with an own revocation cache, as in af-fntn', () => {
    const { report, item, found } = run({
      'src/lib/auth/fntn-session.ts': `
        import { createSessionManager, signSessionToken, verifySessionToken } from '@agent-fabric/core/auth';
        import { createCache } from '@agent-fabric/core/cache';
        const memoryRevokedTokens = new Map<string, number>();
        export async function revokeSessionToken(token: string) { await cache.set(token, 1, 60); }
        export async function isSessionTokenRevoked(token: string) { return memoryRevokedTokens.has(token); }
        export const manager = createSessionManager({ service: 'af-xyz', secret });`,
    });
    expect(found).toEqual([
      `src/lib/auth/fntn-session.ts (${OWN_REVOCATION})`,
      `src/lib/auth/fntn-session.ts (${NO_STORE})`,
    ]);
    expect(item.state).toBe('own');
    expect(report.errors.join('\n')).toContain('own version of "sessions"');
  });

  it('accepts core sessions kept in createSqlSessionStore', () => {
    const { report, item } = run({
      'src/lib/auth.ts': `${stored}
        import { createLogoutHandler, revokeLocalUserSession } from '@agent-fabric/core/auth';
        export const logout = createLogoutHandler({
          sessionManager: manager,
          revokeSession: { sessionManager: manager, store },
          onRevokeError: (error: unknown) => log(error),
        });`,
    });
    expect(report.errors).toEqual([]);
    expect(item.state).toBe('used');
  });

  it.each([
    ['createSessionManager', `createSessionManager({ secret })`],
    ['signSessionToken', `signSessionToken({ sub }, { secret })`],
    ['createOidcHandlers', `createOidcHandlers({ sessions })`],
    ['createSessionCookie', `createSessionCookie({ sub }, { secret })`],
  ])('requires createSqlSessionStore of a service that uses %s', (name, call) => {
    const { found } = run({ 'src/a.ts': `import { ${name} } from '@agent-fabric/core/auth';\n${call};` });
    expect(found).toEqual([`src/a.ts (${NO_STORE})`]);
  });

  it('does not take the Redis store alone as the session store', () => {
    const { found } = run({
      'src/a.ts': `import { createSessionManager, createRedisSessionStore } from '@agent-fabric/core/auth';
        createSessionManager({ secret, store: createRedisSessionStore(redis) });`,
    });
    expect(found).toEqual([`src/a.ts (${NO_STORE})`]);
  });

  it('flags a session manager without a store beside one that has it', () => {
    const { found } = run({
      'src/a.ts': stored,
      'src/b.ts': `import { createSessionManager } from '@agent-fabric/core/auth';\ncreateSessionManager({ secret });`,
    });
    expect(found).toEqual([`src/b.ts (${NO_STORE})`]);
  });

  it.each([
    ['a revocation list class', 'export class SessionRevocationList { has(id: string) { return true; } }'],
    ['a denylist function', 'export const denylistSession = async (id: string) => redis.set(id, 1);'],
    ['a method', 'export const auth = { async revokeSession(id: string) { await redis.set(id, 1); } };'],
    ['a set of revoked tokens', 'const revokedTokens = new Set<string>();'],
  ])('flags %s beside the core store', (_, code) => {
    const { found } = run({ 'src/a.ts': stored, 'src/revoked.ts': code });
    expect(found).toEqual([`src/revoked.ts (${OWN_REVOCATION})`]);
  });

  it('flags an own session store', () => {
    const { found } = run({
      'src/a.ts': stored,
      'src/store.ts': 'export class MemorySessionStore implements SessionStore { async revoke() { return true; } }',
    });
    expect(found).toContain(`src/store.ts (${OWN_STORE})`);
  });

  it('leaves alone a SessionStore that hands every call to the core store', () => {
    const { report } = run({
      'src/a.ts': `${stored}
        const sessionStore: SessionStore = {
          create: async (input) => (await sqlStore()).create(input),
          revoke: async (...args) => (await sqlStore()).revoke(...args),
          revokeSubject: async (...args) => (await sqlStore()).revokeSubject(...args),
        };`,
    });
    expect(report.errors).toEqual([]);
  });

  it('leaves alone sessions that are not sign-in sessions', () => {
    const { report } = run({
      'src/a.ts': stored,
      'src/search.ts': `export default class SessionManager {
        static createSession() { return new SessionManager(); }
        static getSession(id: string) { return sessions.get(id); }
      }`,
    });
    expect(report.errors).toEqual([]);
  });

  it.each([
    ['a store object', 'const sessionStore: SessionStore = { revoke: async (id) => map.delete(id) };'],
    ['a store factory', 'export function createMemorySessionStore() { return { destroy(id: string) { map.delete(id); } }; }'],
    ['hand-signed session cookies', `import { createHmac } from 'node:crypto';
      export const cookie = (id: string) => \`session=\${createHmac('sha256', key).update(id).digest('hex')}; HttpOnly\`;`],
  ])('flags %s', (_, code) => {
    const { found } = run({ 'src/a.ts': stored, 'src/own.ts': code });
    expect(found).toContain(`src/own.ts (${OWN_STORE})`);
  });

  it('leaves alone code that hands revocation to core, browser code and tests', () => {
    const { report } = run({
      'src/a.ts': stored,
      'src/admin.ts': 'export async function revokeUserSessions(sub: string) { return store.revokeSubject(sub); }',
      'src/panel.tsx': `'use client';\nexport const revokeSessions = () => fetch('/api/sessions', { method: 'DELETE' });`,
      'test/a.test.ts': `import { createSessionManager } from '@agent-fabric/core/auth';
        const revokedSessions = new Set(); createSessionManager({ secret });`,
    });
    expect(report.errors).toEqual([]);
  });

  it('does not take noPlace for own revocation, and takes an approved exception', () => {
    const files = { 'src/revoked.ts': 'export async function revokeSession(id: string) { await redis.set(id, 1); }' };
    expect(run(files, { noPlace: { sessions: 'no sign-in' } }).report.errors.join('\n')).toContain('has an own version');
    const excepted = run(files, { exceptions: [{ id: 'sessions', ...approved, files: ['src/revoked.ts'] }] });
    expect(excepted.report.errors).toEqual([]);
    expect(excepted.item.state).toBe('excepted');
  });
});

describe('the Assistant with saved MCP servers', () => {
  const picked = catalogue.filter((item) => item.id === 'mcp-client');
  const mcpClient = (code: string): AlignmentReport =>
    checkAlignment(service({ 'src/assistant.ts': code }), picked);
  const registry = `import { createMcpServerRegistry } from '@agent-fabric/core/mcp';
    const servers = createMcpServerRegistry(db);`;

  it('uses mcp-client when the registry is passed to it', () => {
    for (const mount of [
      `import { createAssistantRoutes } from '@agent-fabric/core/agent';
       createAssistantRoutes({ db, mcpServers: servers });`,
      `import { createAssistantHandlers as handlers } from '@agent-fabric/core/agent';
       const mcpServers = servers; handlers({ db, mcpServers });`,
      `import { createAssistantEntryRoutes } from '@agent-fabric/core/agent';
       const settings = { db, mcpServers: servers }; createAssistantEntryRoutes({ settings, data });`,
      `import { createServiceAgents } from '@agent-fabric/core/agent';
       createServiceAgents({ db, mcpServers: servers });`,
    ]) {
      expect(state(mcpClient(`${registry}\n${mount}`), 'mcp-client')).toBe('used');
    }
  });

  it('does not when the Assistant gets no registry, or the registry is only saved to', () => {
    const without = `import { createAssistantRoutes } from '@agent-fabric/core/agent';\ncreateAssistantRoutes({ db });`;
    const routes = `import { createMcpServerRoutes } from '@agent-fabric/core/mcp';
      export const all = { mcpServers: createMcpServerRoutes({ store: servers }) };`;
    expect(state(mcpClient(`${registry}\n${without}`), 'mcp-client')).toBe('not-applicable');
    expect(state(mcpClient(`${registry}\n${routes}`), 'mcp-client')).toBe('not-applicable');
  });
});

const shipped = (id: string): CatalogueEntry => catalogue.find((item) => item.id === id)!;

describe('mcp-contract: createMcpHandler counts as use', () => {
  const contract = shipped('mcp-contract');
  const run = (files: Record<string, string>): AlignmentReport => checkAlignment(service(files), [contract]);
  const from = `import { createMcpHandler } from '@agent-fabric/core/mcp';\n`;

  it.each([
    ['a direct call with no entry', `${from}createMcpHandler({ name: 'x', tools: [] });`],
    ['an aliased import', `import { createMcpHandler as makeMcp } from '@agent-fabric/core/mcp';\nmakeMcp({ name: 'x', tools: [] });`],
    ['a namespace import', `import * as mcp from '@agent-fabric/core/mcp';\nmcp.createMcpHandler({ name: 'x', tools: [] });`],
    ['a dynamic import', `const { createMcpHandler: makeMcp } = await import('@agent-fabric/core/mcp');\nmakeMcp({ name: 'x', tools: [] });`],
    ['lint enabled explicitly', `${from}createMcpHandler({ name: 'x', tools: [], lint: true });`],
    ['lint set to options', `${from}createMcpHandler({ name: 'x', tools: [], lint: { ignore: ['description'] } });`],
  ])('is used with %s', (_label, source) => {
    const report = run({ 'src/mcp.ts': source });
    expect(report.errors).toEqual([]);
    expect(state(report, 'mcp-contract')).toBe('used');
    expect(report.entries[0]!.used).toEqual([expect.stringMatching(/^src\/mcp\.ts:\d+$/)]);
  });

  it.each([
    ['lint: false inline', `${from}createMcpHandler({ name: 'x', tools: [], lint: false });`],
    ['lint: false held in a constant', `${from}const options = { name: 'x', tools: [], lint: false };\ncreateMcpHandler(options);`],
    ['an import only', `${from}export const makeMcp = createMcpHandler;`],
    ['another createMcpHandler', `import { createMcpHandler } from '@modelcontextprotocol/server';\ncreateMcpHandler({ name: 'x', tools: [] });`],
    ['the lazy gateway, which does not lint tools', `import { createLazyMcpGatewayHandler } from '@agent-fabric/core/mcp';\ncreateLazyMcpGatewayHandler({ name: 'x' } as never);`],
  ])('is not used with %s', (_label, source) => {
    const report = run({ 'src/mcp.ts': source });
    expect(report.errors).toEqual([]);
    expect(state(report, 'mcp-contract')).toBe('not-applicable');
  });

  it('still reports an own MCP tool naming or schema check', () => {
    const report = run({
      'src/mcp.ts': `${from}createMcpHandler({ name: 'x', tools: [] });\nexport function validateMcpTool(name: string) { return name.length > 0; }`,
    });
    expect(state(report, 'mcp-contract')).toBe('own');
    expect(report.entries[0]!.used).toEqual(['src/mcp.ts:2']);
    expect(report.errors.join('\n')).toContain('src/mcp.ts');
  });
});

describe('db-pagination: core list routes count as use', () => {
  const pagination = shipped('db-pagination');
  const run = (source: string): AlignmentReport => checkAlignment(service({ 'src/routes.ts': source }), [pagination]);

  it.each(['createApiKeyRoutes', 'createApiKeyHandlers', 'handleListApiKeys', 'createAuditRoutes', 'handleListAudit'])(
    'is used when %s is mounted',
    (name) => {
      const report = run(`import { ${name} } from '@agent-fabric/core/auth';\nexport const GET = ${name}({} as never);`);
      expect(report.errors).toEqual([]);
      expect(state(report, 'db-pagination')).toBe('used');
    },
  );

  it('does not count an import that mounts nothing', () => {
    const report = run(`
      import { createApiKeyRoutes } from '@agent-fabric/core/auth';
      import type { createAuditRoutes } from '@agent-fabric/core/auth';
      import '@agent-fabric/core/auth';
    `);
    expect(state(report, 'db-pagination')).toBe('not-applicable');
  });
});

describe('webhook-delivery: createMcpHandler event webhooks count as use', () => {
  const delivery = shipped('webhook-delivery');
  const run = (files: Record<string, string>): AlignmentReport => checkAlignment(service(files), [delivery]);
  const from = `import { createMcpHandler } from '@agent-fabric/core/mcp';\n`;
  const hooks = '{ store, isStillAllowed: () => true }';

  it.each([
    ['inline options', `${from}createMcpHandler({ eventOptions: { webhooks: ${hooks} } });`],
    ['an aliased import', `import { createMcpHandler as mcp } from '@agent-fabric/core/mcp';\nmcp({ eventOptions: { webhooks: ${hooks} } });`],
    ['a namespace import', `import * as mcp from '@agent-fabric/core/mcp';\nmcp.createMcpHandler({ eventOptions: { webhooks: ${hooks} } });`],
    ['options held in constants', `${from}const webhooks = ${hooks};\nconst eventOptions = { webhooks };\nconst options = { name: 'x', eventOptions };\ncreateMcpHandler(options);`],
    ['a conditional spread', `${from}createMcpHandler({ ...(store ? { eventOptions: { webhooks: ${hooks} } } : {}) });`],
    ['a conditional value', `${from}createMcpHandler({ eventOptions: { webhooks: store ? ${hooks} : undefined } });`],
    ['a local function', `${from}function eventOptions() { return { webhooks: ${hooks} }; }\ncreateMcpHandler({ eventOptions: eventOptions() });`],
  ])('is used with %s', (_label, source) => {
    const report = run({ 'src/mcp.ts': source });
    expect(report.errors).toEqual([]);
    expect(state(report, 'webhook-delivery')).toBe('used');
    expect(report.entries[0]!.used).toEqual([expect.stringMatching(/^src\/mcp\.ts:\d+$/)]);
  });

  it('follows options imported from another file of the service', () => {
    const report = run({
      'src/events.ts': `export const eventOptions = { webhooks: ${hooks} };`,
      'src/app/api/mcp/route.ts': `${from}import { eventOptions as events } from '@/events';\ncreateMcpHandler({ eventOptions: events });`,
    });
    expect(state(report, 'webhook-delivery')).toBe('used');
  });

  it.each([
    ['no eventOptions', `${from}createMcpHandler({ name: 'x' });`],
    ['eventOptions without webhooks', `${from}createMcpHandler({ eventOptions: { heartbeatMs: 1000 } });`],
    ['webhooks set to undefined', `${from}createMcpHandler({ eventOptions: { webhooks: undefined } });`],
    ['webhooks overwritten by a later property', `${from}const base = { eventOptions: { webhooks: ${hooks} } };\ncreateMcpHandler({ ...base, eventOptions: {} });`],
    ['an import that configures nothing', `${from}export const eventOptions = { webhooks: ${hooks} };`],
    ['another createMcpHandler', `import { createMcpHandler } from '@modelcontextprotocol/server';\ncreateMcpHandler({ eventOptions: { webhooks: ${hooks} } });`],
  ])('is not-applicable with %s', (_label, source) => {
    expect(state(run({ 'src/mcp.ts': source }), 'webhook-delivery')).toBe('not-applicable');
  });

  it('does not count a test file', () => {
    const report = run({ 'test/mcp.test.ts': `${from}createMcpHandler({ eventOptions: { webhooks: ${hooks} } });` });
    expect(state(report, 'webhook-delivery')).toBe('not-applicable');
  });

  it('still flags a sender of the service beside the configuration', () => {
    const report = run({
      'src/mcp.ts': `${from}createMcpHandler({ eventOptions: { webhooks: ${hooks} } });`,
      'src/send.ts': `import { createHmac } from 'node:crypto';\nexport async function sendWebhook(url: string, body: string) {\n  const signature = createHmac('sha256', 'k').update(body).digest('hex');\n  await fetch(url, { method: 'POST', body, headers: { 'x-signature': signature } });\n}`,
    });
    expect(state(report, 'webhook-delivery')).toBe('own');
  });
});

describe('a regex that redacts text is not actor handling', () => {
  const actor = entry('rbac-actor', { replaces: ['Authorization: Bearer parsing'] });
  const actorState = (source: string) => state(checkAlignment(service({ 'src/tools.ts': source }), [actor]), 'rbac-actor');

  it('is no own actor handling when the regex only redacts', () => {
    for (const source of [
      'export function out(value: string) { if (typeof value === "string" && /:\\/\\/|\\bBearer\\s|token=/i.test(value)) return "[redacted]"; return value; }',
      'export const out = (value: string) => (/Bearer\\s/i.test(value) ? "***" : value);',
      'export const out = (value: string) => value.replace(/Bearer\\s+\\S+/gi, "Bearer [REDACTED]");',
      'const REDACTED = "x";\nconst BEARER = /Bearer\\s+\\S+/gi;\nexport const out = (value: string) => value.replaceAll(BEARER, REDACTED);',
    ]) expect(actorState(source), source).toBe('not-applicable');
  });

  it('still reports a regex that reads the caller', () => {
    for (const source of [
      'export const token = (header: string) => header.replace(/^Bearer\\s+/i, "");',
      'export const token = (header: string) => /^Bearer\\s+(.+)$/i.exec(header)?.[1];',
      'export function check(header: string) { if (!/^Bearer\\s/.test(header)) return "[redacted]"; return header; }',
      'export function check(header: string) { if (/^Bearer\\s/.test(header)) return login(header); return null; }',
      'const BEARER = /Bearer\\s+/;\nexport const a = (v: string) => v.replace(BEARER, "[redacted]");\nexport const b = (v: string) => v.replace(BEARER, "");',
    ]) expect(actorState(source), source).toBe('own');
  });
});

describe('db-table-shape: hand-written pgTable / sqliteTable copies across files', () => {
  const tableShape = catalogue.find((item) => item.id === 'db-table-shape')!;

  const run = (files: Record<string, string>, alignment: object = {}) => {
    const report = checkAlignment(service({ ...files, ...config(alignment) }), [tableShape]);
    const item = report.entries[0]!;
    return { report, item };
  };

  it('reports both files at the matching call and mentions defineTable from @agent-fabric/core/db', () => {
    const { report, item } = run({
      'src/schema.pg.ts': '// pg\nexport const users = pgTable("users", {});',
      'src/schema.sqlite.ts': '// sqlite\n// line 2\nexport const users = sqliteTable("users", {});',
    });
    expect(item.state).toBe('own');
    expect(item.own.map((f) => `${f.file}:${f.line}`)).toEqual([
      'src/schema.pg.ts:2',
      'src/schema.sqlite.ts:3',
    ]);
    const message = report.errors.join('\n');
    expect(message).toContain('defineTable');
    expect(message).toContain('@agent-fabric/core/db');
  });

  it('does not report one-dialect tables or different table names across files', () => {
    expect(run({
      'src/schema.pg.ts': 'export const pgOnly = pgTable("pg_only", {});',
    }).item.state).toBe('not-applicable');

    expect(run({
      'src/schema.sqlite.ts': 'export const sqliteOnly = sqliteTable("sqlite_only", {});',
    }).item.state).toBe('not-applicable');

    expect(run({
      'src/schema.pg.ts': 'export const a = pgTable("pg_only", {});',
      'src/schema.sqlite.ts': 'export const b = sqliteTable("sqlite_only", {});',
    }).item.state).toBe('not-applicable');
  });

  it('resolves table names given as a const', () => {
    const { item } = run({
      'src/schema.pg.ts': 'const TABLE_NAME = "items";\nexport const items = pgTable(TABLE_NAME, {});',
      'src/schema.sqlite.ts': 'const NAME = "items";\nexport const items = sqliteTable(NAME, {});',
    });
    expect(item.state).toBe('own');
    expect(item.own.map((f) => `${f.file}:${f.line}`)).toEqual([
      'src/schema.pg.ts:2',
      'src/schema.sqlite.ts:2',
    ]);
  });

  it('keeps skipped files skipped', () => {
    const { item } = run({
      'src/schema.pg.ts': 'export const users = pgTable("users", {});',
      'test/schema.sqlite.ts': 'export const users = sqliteTable("users", {});',
    });
    expect(item.state).toBe('not-applicable');
  });

  it('passes when an approved exception covers both files', () => {
    const { report, item } = run(
      {
        'src/schema.pg.ts': 'export const users = pgTable("users", {});',
        'src/schema.sqlite.ts': 'export const users = sqliteTable("users", {});',
      },
      { exceptions: [{ id: 'db-table-shape', ...approved, files: ['src/schema.pg.ts', 'src/schema.sqlite.ts'] }] },
    );
    expect(report.errors).toEqual([]);
    expect(item.state).toBe('excepted');
  });

  it('keeps same-file behaviour unchanged', () => {
    const { item } = run({
      'src/schema.ts': '// header\nconst a = pgTable("x", {});\nconst b = sqliteTable("x", {});',
    });
    expect(item.state).toBe('own');
    expect(item.own.map((f) => `${f.file}:${f.line}`)).toEqual(['src/schema.ts:2']);
  });
});
