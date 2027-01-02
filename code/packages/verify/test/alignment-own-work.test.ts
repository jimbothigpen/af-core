import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { catalogue } from '@agent-fabric/core/contract';
import { checkAlignment } from '../src/alignment.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Files of one service that the `replaces` text reports. */
function found(replaces: string, files: Record<string, string>): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'alignment-own-work-'));
  dirs.push(dir);
  for (const [file, text] of Object.entries({ 'package.json': '{"name":"af-example"}', ...files })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  const entry = catalogue.find((item) => item.replaces.includes(replaces))!;
  return checkAlignment(dir, [entry]).entries[0]!.own
    .filter((item) => item.replaces === replaces).map((item) => item.file).sort();
}

describe('URL search state', () => {
  const rule = 'ad-hoc URLSearchParams search state';

  it('is not a URLSearchParams that builds a request or a redirect', () => {
    expect(found(rule, {
      'src/empty.tsx': 'export function Empty() { return <a href={`/x?${new URLSearchParams()}`} />; }',
      'src/request.tsx': 'export function load(q: string) { const p = new URLSearchParams({ q }); return fetch(`/api/items?${p}`); }',
      'src/redirect.jsx': 'export function toLogin(router, next) { router.push(`/login?${new URLSearchParams({ next })}`); }',
    })).toEqual([]);
  });

  it('is search parameters that the component writes to the URL', () => {
    expect(found(rule, {
      'src/literal.tsx': 'export function Search({ router }: any) { const set = (v: string) => { const p = new URLSearchParams(); p.set("q", v); router.replace(`?${p}`); }; return <input onChange={(e) => set(e.target.value)} />; }',
      'src/current.tsx': 'export function Filter({ router, searchParams }: any) { const set = (k: string, v: string) => { const p = new URLSearchParams(searchParams.toString()); p.set(k, v); router.push(`?${p}`); }; return <button onClick={() => set("a", "b")} />; }',
      'src/history.jsx': 'export function apply(term) { const p = new URLSearchParams({ search: term }); window.history.replaceState(null, "", `?${p}`); }',
    })).toEqual(['src/current.tsx', 'src/history.jsx', 'src/literal.tsx']);
  });

  const component = (body: string) => `export function Pager({ router, searchParams }: any) { ${body} return null; }`;
  const current = 'const params = new URLSearchParams(searchParams.toString());';
  const select = (body: string) => component(`const handleSelect = useCallback((slug: string, key: string, v: string) => { ${current} ${body} router.push(\`?\${params}\`); }, [searchParams]);`);

  it('is not a change to fixed, non-search parameters of the current URL', () => {
    expect(found(rule, {
      'src/reset.tsx': component(`useEffect(() => { ${current} params.delete('page'); router.replace(\`?\${params}\`); }, [searchParams]);`),
      'src/select.tsx': component("const handleSelect = useCallback((slug: string) => { const params = new URLSearchParams(searchParams?.toString() ?? ''); params.set('page', slug); router.push(`?${params}`); }, [searchParams]);"),
      'src/other-collections.tsx': select("const seen = new Map(); seen.set(key, v); params.append('tab', slug);"),
    })).toEqual([]);
  });

  it('is a change to the current URL with a search key, a variable key or no fixed key', () => {
    expect(found(rule, {
      'src/delete-search.tsx': select("params.delete('q');"),
      'src/mixed.tsx': select("params.set('page', slug); params.set('q', v);"),
      'src/variable.tsx': select('params.set(key, v);'),
      'src/fixed-and-variable.tsx': select("params.delete('page'); params.set(key, v);"),
      'src/read-search.tsx': select("params.set('page', params.get('q') ?? slug);"),
      'src/untouched.tsx': select(''),
    })).toEqual(['src/delete-search.tsx', 'src/fixed-and-variable.tsx', 'src/mixed.tsx', 'src/read-search.tsx', 'src/untouched.tsx', 'src/variable.tsx']);
  });
});

describe('setInterval task loop', () => {
  const rule = 'custom setInterval task loops';

  it('is not a timer or a poll', () => {
    expect(found(rule, {
      'src/clock.tsx': '"use client";\nexport function Clock({ tick }: any) { useEffect(() => { const id = setInterval(tick, 1000); return () => clearInterval(id); }, [tick]); return null; }',
      'src/poll.tsx': 'export function Tasks({ fetchTasks }: any) { useEffect(() => { setInterval(() => fetchTasks(), 5000); }, []); return null; }',
      'src/heartbeat.ts': 'export function start(res: any) { setInterval(() => res.write(": ping\\n\\n"), 15000); }',
      'src/sweep.ts': 'const seen = new Map<string, number>(); setInterval(() => seen.clear(), 60000);',
    })).toEqual([]);
  });

  it('is a timer that claims or runs stored tasks', () => {
    expect(found(rule, {
      'src/claim.ts': 'export function start(store: any) { setInterval(async () => { const job = await store.claimNextJob(); if (job) await job.run(); }, 1000); }',
      'src/named.ts': 'async function tick() { await db.query("SELECT * FROM jobs WHERE status = \'queued\' FOR UPDATE SKIP LOCKED"); }\nsetInterval(tick, 1000);',
      'src/method.ts': 'export class Worker { start() { setInterval(() => void this.tick(), 1000); } async tick() { await this.runDueTasks(); } }',
      'src/update.ts': 'setInterval(() => db.query("UPDATE tasks SET state = \'running\' WHERE state = \'pending\' RETURNING *"), 500);',
      'src/loop.ts': 'setInterval(async () => { for (const task of await repo.pending()) await handle(task); }, 500);',
    })).toEqual(['src/claim.ts', 'src/loop.ts', 'src/method.ts', 'src/named.ts', 'src/update.ts']);
  });
});

describe('mutation logging', () => {
  const rule = 'ad-hoc mutation logging';

  it('is not any insert in a function about an audit', () => {
    expect(found(rule, {
      'src/tree.ts': 'export function auditDependencies(names: string[]) { const seen = new Tree(); for (const n of names) seen.insert(n); return seen; }',
      'src/report.ts': 'export async function runSecurityAudit() { await db.insert(scanResults).values({ score: 1 }); }',
      'src/batch-report.ts': 'export async function runSecurityAudit() { await db.insert(scanResults).values([{ score: 1 }]); }',
    })).toEqual([]);
  });

  it('is an insert of audit rows', () => {
    expect(found(rule, {
      'src/drizzle.ts': 'export async function writeAudit(row: any) { await db.insert(auditLogs).values(row); }',
      'src/supabase.ts': 'export async function audit(row: any) { await client.from("audit_log").insert(row); }',
      'src/shape.ts': 'export async function auditChange(actorId: string) { await db.insert(events).values({ actorId, action: "delete" }); }',
      'src/batch.ts': 'export async function auditChanges(actorId: string) { await db.insert(events).values([{ actorId, action: "delete" }]); }',
    })).toEqual(['src/batch.ts', 'src/drizzle.ts', 'src/shape.ts', 'src/supabase.ts']);
  });
});

describe('API key table', () => {
  const rule = 'custom API key tables';

  it('is not a text that mentions api_keys', () => {
    expect(found(rule, {
      'src/log.ts': 'export const warn = () => console.warn("could not read api_keys");',
      'src/i18n.ts': 'export const key = "settings.api_keys.title";',
      'src/path.ts': 'export const load = () => fetch("/api/api_keys");',
      'src/prose.ts': 'export const help = "Update your api_keys on this page";',
    })).toEqual([]);
  });

  it('is a table definition or a statement on the table', () => {
    expect(found(rule, {
      'src/pg.ts': 'export const keys = pgTable("api_keys", {});',
      'src/create.ts': 'db.exec(`CREATE TABLE IF NOT EXISTS api_keys (id text)`);',
      'src/select.ts': 'export const q = "SELECT * FROM public.api_keys WHERE id = $1";',
      'src/update.ts': 'export const q = "UPDATE api_keys SET revoked = true";',
      'src/joined.ts': 'export const q = "SELECT id " + "FROM api_keys";',
      'src/constant.ts': 'const TABLE = "api_keys";\nexport const q = (db: any) => db.query(`DELETE FROM ${TABLE}`);',
      'src/builder.ts': 'export const all = (db: any) => db.from("api_keys").select();',
    })).toEqual(['src/builder.ts', 'src/constant.ts', 'src/create.ts', 'src/joined.ts', 'src/pg.ts', 'src/select.ts', 'src/update.ts']);
  });
});

describe('API key table in a migration file', () => {
  const rule = 'custom API key tables';
  const migrations = ['src/lib/db/migrate.ts', 'src/lib/db/migrations/x.ts'];
  const statements = [
    'export const q = "UPDATE api_keys SET revoked = true";',
    'export const q = "SELECT id FROM api_keys";',
    'db.exec(`CREATE TABLE IF NOT EXISTS api_keys (id text)`);',
  ];

  it.each(statements)('is not an SQL string in a migration file: %s', (statement) => {
    expect(found(rule, Object.fromEntries(migrations.map((file) => [file, statement])))).toEqual([]);
  });

  it.each(statements)('is the same SQL string outside a migration file: %s', (statement) => {
    expect(found(rule, { 'src/keys.ts': statement })).toEqual(['src/keys.ts']);
  });

  it('is a table builder call in a migration file', () => {
    expect(found(rule, {
      'src/lib/db/migrate.ts': 'export const keys = pgTable("api_keys", {});',
    })).toEqual(['src/lib/db/migrate.ts']);
  });
});

describe('hand-written MCP call', () => {
  const rule = 'hand-written JSON-RPC calls to MCP servers';

  it('is not code that reads the method of an incoming request', () => {
    expect(found(rule, {
      'src/guard.ts': [
        'export async function isToolsList(request: Request): Promise<boolean> {',
        '  const body = await readJsonWithLimit<unknown>(request.clone());',
        '  return [body].flat().some((m) => (m as { method?: unknown } | null)?.method === "tools/list");',
        '}',
      ].join('\n'),
      'src/switch.ts': 'export function route(m: any) { switch (m.method) { case "tools/call": return 1; default: return 0; } }',
      'src/type.ts': 'export type Rpc = { method: "tools/list" | "tools/call" };\nexport interface Call { method: "tools/call" }',
      'src/reads.ts': 'const METHODS = new Set(["tools/list", "tools/call"]);\nexport const known = (m: string, list: string[]) => METHODS.has(m) || list.includes("tools/call") || m.startsWith("tools/list");',
      'src/handler.ts': 'export function register(server: any, run: any) { server.setRequestHandler("tools/list", run); }',
      'src/text.ts': 'export const fail = () => { throw new Error("tools/call result has no content"); };\nexport const seen = (body: string) => body.includes(\'"method":"tools/list"\');',
    })).toEqual([]);
  });

  it('is a request that the code builds or sends', () => {
    expect(found(rule, {
      'src/fetch.ts': "export const list = (url: string) => fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });",
      'src/transport.ts': "export const call = (transport: any, name: string) => transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } });",
      'src/name.ts': "export const list = (client: any) => client.sendRequest('tools/list', {});",
      'src/helper.ts': "export const run = (name: string) => rpc('tools/call', { name });",
      'src/constant.ts': "const METHOD = 'tools/call';\nexport const message = (id: number) => ({ jsonrpc: '2.0', id, method: METHOD });",
      'src/shorthand.ts': "export function message(all: boolean) { const method = all ? 'tools/list' : 'tools/call'; return { jsonrpc: '2.0', id: 1, method }; }",
      'src/assign.ts': "export function message(body: any) { body.method = 'tools/call'; return body; }",
      'src/raw.ts': 'export const list = (url: string) => fetch(url, { method: "POST", body: \'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\' });',
      'src/stdio.ts': 'export const list = (child: any) => child.stdin.write(\'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\\n\');',
    })).toEqual([
      'src/assign.ts', 'src/constant.ts', 'src/fetch.ts', 'src/helper.ts', 'src/name.ts',
      'src/raw.ts', 'src/shorthand.ts', 'src/stdio.ts', 'src/transport.ts',
    ]);
  });
});

describe('MCP call through a wrapper over core\'s client', () => {
  const rule = 'hand-written JSON-RPC calls to MCP servers';
  const coreImport = "import { createMcpClient } from '@agent-fabric/core/mcp';";
  const call = "export const list = (target: string) => callUpstream(target, 'tools/list', {});";
  const wrapper = (...body: string[]) => [
    'async function callUpstream(target: string, method: string, params: any) {',
    ...body,
    '}',
  ].join('\n');
  const sendWithCore = [
    'function sendWithCore(client: any, method: string, params: any) {',
    "  switch (method) { case 'tools/list': return client.listTools(params); default: return client.callTool(params); }",
    '}',
  ].join('\n');
  const sends = wrapper(
    '  const client = createMcpClient({ url: target });',
    '  return await limits.run(1, () => sendWithCore(client, method, params));',
  );

  it('is not an own sender', () => {
    expect(found(rule, {
      'src/upstream.ts': [
        coreImport,
        sendWithCore,
        'async function callUpstream(target: string, credential: string, method: string, params: any) {',
        '  const client = createMcpClient({ url: target, token: credential });',
        '  return await limits.run(1, () => sendWithCore(client, method, params));',
        '}',
        "export const list = (target: string, credential: string) => callUpstream(target, credential, 'tools/list', {});",
      ].join('\n'),
    })).toEqual([]);
  });

  it('is still an own sender without core\'s client in the same file', () => {
    expect(found(rule, {
      'src/fetch.ts': [
        wrapper("  return fetch(target, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });"),
        call,
      ].join('\n'),
      'src/body.ts': [wrapper("  return transport.send({ jsonrpc: '2.0', id: 1, method, params });"), call].join('\n'),
      'src/local.ts': [
        'function createMcpClient(options: any): any { return options; }',
        sendWithCore,
        sends,
        call,
      ].join('\n'),
      'src/imported.ts': ["import { callUpstream } from './upstream.js';", call].join('\n'),
    })).toEqual(['src/body.ts', 'src/fetch.ts', 'src/imported.ts', 'src/local.ts']);
  });

  it('is still an own sender when the wrapper also sends by itself', () => {
    const client = '  const client = createMcpClient({ url: target });';
    const file = (...lines: string[]) => [coreImport, ...lines, call].join('\n');
    expect(found(rule, {
      'src/fetch.ts': file(wrapper(client, '  await fetch(target);', '  return client.listTools(params);')),
      'src/global.ts': file(wrapper(client, '  const send = globalThis.fetch;', '  return send(target);')),
      'src/request.ts': file(wrapper(client, '  return http.request(target);')),
      'src/post.ts': file(wrapper(client, '  return axios.post(target, params);')),
      'src/method.ts': file(wrapper(client, '  return transport.send({ method, params });')),
      'src/body.ts': file(wrapper(client, '  const payload = encode(method, params);', '  return transport.send({ body: payload });')),
      'src/raw.ts': file(wrapper(client, '  return child.stdin.write(`{"jsonrpc":"2.0","method":"${method}"}`);')),
      'src/helper.ts': file(
        'const direct = (url: string) => fetch(url);',
        'function sendOwn(url: string) { return direct(url); }',
        wrapper(client, '  return limits.run(1, () => sendOwn(target));'),
      ),
      'src/shadowed.ts': file(
        'async function callUpstream(target: string, method: string, params: any, createMcpClient: any) {',
        '  return createMcpClient({ url: target }).listTools(params);',
        '}',
      ),
    })).toEqual([
      'src/body.ts', 'src/fetch.ts', 'src/global.ts', 'src/helper.ts', 'src/method.ts',
      'src/post.ts', 'src/raw.ts', 'src/request.ts', 'src/shadowed.ts',
    ]);
  });
});

describe('GIN index', () => {
  const rule = 'hand-written tsvector columns and GIN indexes';
  const migration = (...statements: string[]) =>
    `export async function up(db: any) {\n${statements.map((sql) => `  await db.query(\`${sql}\`);\n`).join('')}}\n`;

  it('is not full-text search on an array or jsonb column', () => {
    expect(found(rule, {
      'migrations/array.ts': migration('CREATE INDEX tasks_capabilities_idx ON tasks USING GIN (required_capabilities)'),
      'migrations/jsonb.ts': migration(
        'CREATE TABLE events (id text, payload jsonb)',
        'CREATE INDEX events_payload_idx ON events USING gin (payload jsonb_path_ops)',
      ),
    })).toEqual([]);
  });

  it('does not report a message string mentioning tsvector', () => {
    expect(found(rule, {
      'src/diag.ts': 'export const msg = \'unexpected column "search_tsv" (tsvector)\';',
    })).toEqual([]);
  });

  it('is full-text search on a tsvector, to_tsvector or trigram expression', () => {
    expect(found(rule, {
      'migrations/column.ts': migration('ALTER TABLE notes ADD COLUMN body_tsv tsvector'),
      'migrations/expression.ts': migration("CREATE INDEX notes_body_idx ON notes USING GIN (to_tsvector('english', body))"),
      'migrations/indexed.ts': migration(
        'ALTER TABLE docs ADD COLUMN search_vector tsvector',
        'CREATE INDEX docs_search_idx ON docs USING GIN (search_vector)',
      ),
      'migrations/trigram.ts': migration('CREATE INDEX notes_title_idx ON notes USING GIN (title gin_trgm_ops)'),
    })).toEqual(['migrations/column.ts', 'migrations/expression.ts', 'migrations/indexed.ts', 'migrations/trigram.ts']);
  });

  it('is full-text search in a sql tagged query', () => {
    expect(found(rule, {
      'src/search.ts': 'export async function search(db: any, term: string) { return db.execute(sql`SELECT * FROM docs WHERE to_tsquery(${term}) @@ body`); }',
      'src/phrase.ts': 'export async function search(db: any, term: string) { return db.execute(sql`SELECT * FROM docs WHERE phraseto_tsquery(${term}) @@ body`); }',
    })).toEqual(['src/phrase.ts', 'src/search.ts']);
  });
});

describe('idempotency_keys table', () => {
  const rule = 'custom idempotency_keys tables';

  it('is not an idempotency_key column on another table', () => {
    expect(found(rule, {
      'src/pg-tasks.ts': 'export const tasks = pgTable("tasks", { id: text("id"), idempotencyKey: text("idempotency_key") });',
      'src/sqlite-tasks.ts': 'export const tasks = sqliteTable("tasks", { id: text("id"), idempotencyKey: text("idempotency_key") });',
      'src/alter.ts': 'db.exec("ALTER TABLE tasks ADD COLUMN idempotency_key text");',
      'src/create-tasks.ts': 'db.exec("CREATE TABLE tasks (id text, idempotency_key text)");',
    })).toEqual([]);
  });

  it('is a table definition or SQL reading or writing idempotency_keys', () => {
    expect(found(rule, {
      'src/create.ts': 'db.exec("CREATE TABLE idempotency_keys (key text PRIMARY KEY)");',
      'src/pg.ts': 'export const idem = pgTable("idempotency_keys", {});',
      'src/sqlite.ts': 'export const idem = sqliteTable("idempotency_keys", {});',
      'src/select.ts': 'export const q = "SELECT * FROM idempotency_keys WHERE key = $1";',
      'src/insert.ts': 'export const q = "INSERT INTO idempotency_keys (key) VALUES ($1)";',
      'src/update.ts': 'export const q = "UPDATE idempotency_keys SET response = $1 WHERE key = $2";',
      'src/delete.ts': 'export const q = "DELETE FROM idempotency_keys WHERE expires_at < $1";',
    })).toEqual([
      'src/create.ts', 'src/delete.ts', 'src/insert.ts', 'src/pg.ts',
      'src/select.ts', 'src/sqlite.ts', 'src/update.ts',
    ]);
  });
});

describe('db-text-filter', () => {
  const concatRule = 'LIKE/ILIKE string concatenation';
  const lowerRule = 'lower(column) LIKE filters';

  it('does not report English prose with "like" in prompt strings', () => {
    expect(found(concatRule, {
      'src/prompt-quote.ts': 'export const prompt = "Answer queries like \\"What is 25% of 80?\\" accurately.";',
      'src/prompt-num.ts': 'export const prompt = "Provide information that can help users like 2 examples per topic.";',
      'src/prompt-and.ts': 'export const prompt = "Give information that can help and queries like \\"What is 25% of 80?\\"";',
    })).toEqual([]);
  });

  it('does not report a bound UUID-prefix lookup on an id column cast to text', () => {
    const files = {
      'src/uuid-prefix.ts': [
        'export function findByPrefix(sql: any, tasks: any, compact: string) {',
        '  const needle = `${compact}%`;',
        '  return sql`lower(replace(cast(${tasks.id} as text), \'-\', \'\')) like ${needle}`;',
        '}',
      ].join('\n'),
      'src/cast-only.ts': 'export const q = (sql: any, tasks: any, needle: string) => sql`cast(${tasks.id} as text) like ${needle}`;',
      'src/pg-cast.ts': 'export const q = (sql: any, tasks: any, needle: string) => sql`lower(${tasks.id}::text) ilike ${needle}`;',
    };
    expect(found(concatRule, files)).toEqual([]);
    expect(found(lowerRule, files)).toEqual([]);
  });

  it('still reports bound text searches and concatenated LIKE filters', () => {
    const files = {
      'src/bound-title.ts': 'export const q = (sql: any, tasks: any, q: string) => sql`${tasks.title} ilike ${\'%\' + q + \'%\'}`;',
      'src/bound-lower-title.ts': 'export const q = (sql: any, tasks: any, q: string) => sql`lower(${tasks.title}) ilike ${\'%\' + q + \'%\'}`;',
      'src/concat-id.ts': 'export const q = (tasks: any, needle: string) => `SELECT * FROM tasks WHERE lower(replace(cast(${tasks.id} as text), \'-\', \'\')) like ${needle}`;',
      'src/concat-str.ts': 'export const q = (name: string) => "SELECT * FROM t WHERE name LIKE \'%" + name + "%\'";',
      'src/lower-col.ts': 'export const q = "SELECT * FROM t WHERE lower(name) LIKE $1";',
    };
    expect(found(concatRule, files)).toEqual([
      'src/bound-lower-title.ts',
      'src/bound-title.ts',
      'src/concat-id.ts',
      'src/concat-str.ts',
      'src/lower-col.ts',
    ]);
    expect(found(lowerRule, files)).toEqual([
      'src/bound-lower-title.ts',
      'src/lower-col.ts',
    ]);
  });

  it('does not report a pattern that is a constant written in the SQL', () => {
    const files = {
      'src/migrations/keys.ts': 'export const q = "SELECT id, scopes FROM api_keys WHERE scopes LIKE \'%old:%\' AND json_valid(scopes)";',
      'src/tagged.ts': 'export const q = (sql: any) => sql`SELECT id FROM api_keys WHERE scopes LIKE \'%old:%\'`;',
      'src/template.ts': 'export const q = (table: string) => `SELECT id FROM ${table} WHERE scopes ILIKE \'it\'\'s%\'`;',
      'src/concat.ts': 'export const q = (table: string) => "SELECT id FROM " + table + " WHERE scopes LIKE \'%old:%\'";',
      'src/lower.ts': 'export const q = "SELECT id FROM t WHERE lower(name) LIKE \'%old%\' OR lower(name) LIKE lower(\'Old%\')";',
    };
    expect(found(concatRule, files)).toEqual([]);
    expect(found(lowerRule, files)).toEqual([]);
  });

  it('reports a pattern put together with a value', () => {
    const files = {
      'src/bound.ts': 'export const q = "SELECT * FROM t WHERE lower(name) LIKE \'%\' || ? || \'%\'";',
      'src/template.ts': 'export const q = (term: string) => `SELECT * FROM t WHERE lower(name) LIKE \'%${term}%\'`;',
      'src/tagged.ts': 'export const q = (sql: any, term: string) => sql`SELECT * FROM t WHERE lower(name) LIKE \'%${term}%\'`;',
      'src/concat.ts': 'export const q = (term: string) => "SELECT * FROM t WHERE lower(name) LIKE \'%" + term + "%\'";',
      'src/escaped.ts': 'export const q = (term: string) => `SELECT * FROM t WHERE lower(name) LIKE \'it\'\'${term}\'`;',
      'src/mixed.ts': 'export const q = "SELECT * FROM t WHERE lower(kind) LIKE \'a%\' AND lower(name) LIKE $1";',
    };
    const all = ['src/bound.ts', 'src/concat.ts', 'src/escaped.ts', 'src/mixed.ts', 'src/tagged.ts', 'src/template.ts'];
    expect(found(concatRule, files)).toEqual(all);
    expect(found(lowerRule, files)).toEqual(all);
  });
});

describe('hand-written audit queries', () => {
  const rule = 'hand-written cross-tenant audit queries';
  const read = 'export const q = "SELECT id FROM audit_logs";';

  it('is not a migration that reads rows to convert them', () => {
    expect(found(rule, {
      'src/migrations/0002_audit.ts': read,
      'migrations/convert.js': 'export const q = "SELECT rowid, details FROM audit_logs WHERE id IS NULL";',
      'src/db/migrate.ts': read,
      'migrate.ts': read,
    })).toEqual([]);
  });

  it('is a query in a route or a library', () => {
    expect(found(rule, {
      'src/app/api/audit/route.ts': read,
      'src/lib/audit.ts': read,
      'src/lib/migrations.ts': read,
      'src/lib/usermigrate.ts': read,
    })).toEqual(['src/app/api/audit/route.ts', 'src/lib/audit.ts', 'src/lib/migrations.ts', 'src/lib/usermigrate.ts']);
  });
});

describe('own Redis client', () => {
  const rule = 'new Redis(process.env.REDIS_URL)';

  it('does not flag createClient from non-redis packages or other Cluster classes', () => {
    expect(found(rule, {
      'src/supabase.ts': 'import { createClient } from "@supabase/supabase-js"; export const client = createClient("https://example.supabase.co", "key");',
      'src/other-cluster.ts': 'import { OtherClient } from "./other"; export const c = new OtherClient.Cluster(["node1"]);',
    })).toEqual([]);
  });

  it('flags redis v4 createClient() and new IORedis.Cluster()', () => {
    expect(found(rule, {
      'src/redis-v4.ts': 'import { createClient } from "redis"; export const client = createClient({ url: process.env.REDIS_URL });',
      'src/redis-v4-ns.ts': 'import * as redis from "redis"; export const client = redis.createClient();',
      'src/redis-v4-default.ts': 'import redis from "redis"; export const client = redis.createClient();',
      'src/cluster.ts': 'import IORedis from "ioredis"; export const cluster = new IORedis.Cluster([{ host: "127.0.0.1", port: 6379 }]);',
    })).toEqual(['src/cluster.ts', 'src/redis-v4-default.ts', 'src/redis-v4-ns.ts', 'src/redis-v4.ts']);
  });
});

describe('own role fallback and gateway resolver', () => {
  const roleRule = 'custom role fallback runners';
  const gatewayRule = 'custom gateway endpoint resolvers';

  it('does not flag non-routing role helpers or non-gateway endpoint helpers', () => {
    expect(found(roleRule, {
      'src/rbac-role.ts': 'export const getFallbackRole = (user: { role?: string }) => user.role ?? "viewer";',
      'src/role-helper.ts': 'export class AuthHelper { resolveUserRole(claims: string[]) { return claims[0] ?? "user"; } }',
    })).toEqual([]);

    expect(found(gatewayRule, {
      'src/webhook-endpoint.ts': 'export const getWebhookEndpoint = (id: string) => `/api/webhooks/${id}`;',
      'src/api-endpoint.ts': 'export class ApiClient { resolvePath(path: string) { return new URL(path, "https://api.example.com").toString(); } }',
    })).toEqual([]);
  });

  it('does not flag a function that only builds the context for the core runner', () => {
    const imports = 'import { ModelSlotRunner, type ModelSlotRunnerContext } from "@agent-fabric/models";\n';
    const body = '{ return { getRoleSlot, resolveEndpoint, fetchImpl, circuitBreaker }; }';
    expect(found(roleRule, {
      'src/declared.ts': `${imports}export function slotRunnerContext(): ModelSlotRunnerContext ${body}\nexport const runner = new ModelSlotRunner(slotRunnerContext());`,
      'src/arrow.ts': `${imports}export const roleRunnerContext = (): ModelSlotRunnerContext => ({ getRoleSlot, resolveEndpoint, fetchImpl, circuitBreaker });`,
      'src/satisfies.ts': `${imports}export function slotRunnerContext() { return { getRoleSlot, resolveEndpoint: resolve, circuitBreaker } satisfies ModelSlotRunnerContext; }`,
    })).toEqual([]);
  });

  it('flags an own runner that takes or returns such a context', () => {
    const imports = 'import type { ModelSlotRunnerContext } from "@agent-fabric/models";\n';
    expect(found(roleRule, {
      'src/loop.ts': `${imports}export function slotRunnerContext(targets: any[]): ModelSlotRunnerContext { for (const model of targets) { try { probe(model); } catch {} } return { getRoleSlot, resolveEndpoint }; }`,
      'src/wrapped.ts': `${imports}export function slotRunnerContext(): ModelSlotRunnerContext { return { getRoleSlot, resolveEndpoint, fetchImpl: async (url, init) => { try { return await fetch(url, init); } catch { return fetch(fallbackEndpoint, init); } } }; }`,
      'src/local.ts': 'interface ModelSlotRunnerContext { circuitBreaker: unknown }\nexport function slotRunnerContext(): ModelSlotRunnerContext { return { getRoleSlot, resolveEndpoint, circuitBreaker }; }',
      'src/runs.ts': `${imports}export function runRoleSlot(context: ModelSlotRunnerContext, targets: any[]) { for (const model of targets) { try { return context.resolveEndpoint(model, 1); } catch {} } }`,
    })).toEqual(['src/local.ts', 'src/loop.ts', 'src/runs.ts', 'src/wrapped.ts']);
  });

  it('flags arrow functions and methods implementing role fallback or gateway resolution', () => {
    expect(found(roleRule, {
      'src/arrow-role.ts': 'export const runWithRoleFallback = async (role: string, targets: string[]) => { for (const model of targets) { try { return await callModel(model, role); } catch {} } throw new Error("all failed"); };',
      'src/method-role.ts': 'export class Router { async executeRoleSlot(slot: string, providers: any[]) { for (const p of providers) { try { return await p.generate(slot); } catch {} } } }',
    })).toEqual(['src/arrow-role.ts', 'src/method-role.ts']);

    expect(found(gatewayRule, {
      'src/arrow-gateway.ts': 'export const getGatewayUrl = (role: string) => process.env.AI_GATEWAY_URL ?? `http://localhost:4000/${role}/v1`;',
      'src/method-gateway.ts': 'export class GatewayClient { resolveModelEndpoint(model: string) { return `${this.baseUrl}/models/${model}`; } }',
    })).toEqual(['src/arrow-gateway.ts', 'src/method-gateway.ts']);
  });
});

describe('own PII redactor', () => {
  const rule = 'custom regex PII redactors';

  it('does not flag whitespace or HTML scrubbing', () => {
    expect(found(rule, {
      'src/scrub-whitespace.ts': 'export const scrubWhitespace = (s: string) => s.replaceAll(/\\s+/g, " ").trim();',
      'src/scrub-html.ts': 'export function scrubHtml(s: string) { return s.replaceAll(/<[^>]+>/g, ""); }',
    })).toEqual([]);
  });

  it('flags .replaceAll() and non-standard redaction placeholders', () => {
    expect(found(rule, {
      'src/replace-all.ts': 'export const redactPii = (s: string) => s.replaceAll(/\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b/gi, "[EMAIL]");',
      'src/other-placeholder.ts': 'export const scrubPii = (s: string) => s.replace(/\\b\\d{3}-\\d{2}-\\d{4}\\b/g, "[MASKED]");',
      'src/replace-all-other.ts': 'export function redactText(s: string) { return s.replaceAll(/\\b\\d{3}-\\d{2}-\\d{4}\\b/g, "<REDACTED>"); }',
    })).toEqual(['src/other-placeholder.ts', 'src/replace-all-other.ts', 'src/replace-all.ts']);
  });

  it('does not flag secret, credential, or path redaction', () => {
    expect(found(rule, {
      'src/error-sanitizer.ts': [
        'export function redactError(text: string): string {',
        '  return text',
        '    .replace(/\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")',
        '    .replace(/\\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\\b/g, "[redacted]")',
        '    .replace(/(https?:\\/\\/)[^/\\s:@]+:[^/\\s@]+@/gi, "$1[redacted]@")',
        '    .replace(/(?:\\/[A-Za-z0-9._-]+){2,}/g, "[redacted]");',
        '}',
      ].join('\n'),
      'src/known-keys.ts': [
        'import { redactText } from "@agent-fabric/core";',
        'const REDACTED = "[REDACTED]";',
        'export function redactApiKeys(text: string, known: string[]) {',
        '  const stripped = known.reduce((out, value) => out.split(value).join(REDACTED), text);',
        '  return redactText(stripped);',
        '}',
      ].join('\n'),
      'src/replace-all-key.ts': 'export function redactKey(text: string, key: string) { return text.replaceAll(key, "[REDACTED]"); }',
      'src/replace-all-secret.ts': [
        'const REDACTED = "[REDACTED]";',
        'export function scrubSecrets(text: string, secrets: string[]) {',
        '  for (const secret of secrets) text = text.replaceAll(secret, REDACTED);',
        '  return text;',
        '}',
      ].join('\n'),
    })).toEqual([]);
  });

  it('flags own e-mail and phone redactors with replace and replaceAll', () => {
    expect(found(rule, {
      'src/email-replace.ts': 'export const redactEmail = (s: string) => s.replace(/\\S+@\\S+\\.\\S+/g, "<EMAIL>");',
      'src/email-replace-all.ts': 'export const scrubEmail = (s: string) => s.replaceAll(/\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b/gi, "***");',
      'src/phone-replace.ts': 'export function redactPhone(s: string) { return s.replace(/\\b\\d{3}[-.\\s]?\\d{3}[-.\\s]?\\d{4}\\b/g, "[PHONE]"); }',
      'src/phone-replace-all.ts': 'export function scrubPhone(s: string) { return s.replaceAll(/\\(?\\d{3}\\)?[-.\\s]?\\d{3}[-.\\s]?\\d{4}/g, "***"); }',
    })).toEqual([
      'src/email-replace-all.ts',
      'src/email-replace.ts',
      'src/phone-replace-all.ts',
      'src/phone-replace.ts',
    ]);
  });

  it('flags card number, IP address, person name, and postal address redactors', () => {
    expect(found(rule, {
      'src/card.ts': 'export const redactPii = (s: string) => s.replace(/\\b(?:\\d{4}[-\\s]?){3}\\d{4}\\b/g, "***");',
      'src/ip.ts': 'export const scrubPii = (s: string) => s.replaceAll(/\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b/g, "<IP>");',
      'src/name.ts': 'export const redactPersonName = (s: string, fullName: string) => s.replaceAll(fullName, "[REDACTED]");',
      'src/address.ts': 'export const scrubAddress = (s: string, postalAddress: string) => s.replace(postalAddress, "[ADDRESS]");',
    })).toEqual([
      'src/address.ts',
      'src/card.ts',
      'src/ip.ts',
      'src/name.ts',
    ]);
  });
});

describe('custom Bearer key middleware', () => {
  const rule = 'custom Bearer key middleware';

  it('does not report Bearer as a UI or config value', () => {
    expect(found(rule, {
      'src/state.tsx': 'export function AuthForm() { const [scheme] = useState("Bearer"); return <span>{scheme}</span>; }',
      'src/placeholder.tsx': 'export function ApiKeyInput() { return <input placeholder="Bearer" />; }',
      'src/auth-scheme.ts': 'export function authConfig() { return { authScheme: "Bearer" }; }',
      'src/token-type.ts': 'export function tokenResponse(req: Request) { const h = req.headers.get("authorization"); return Response.json({ token_type: "Bearer", ok: Boolean(h) }); }',
      'src/scheme.ts': 'export function bearerSettings() { return { scheme: "Bearer" }; }',
    })).toEqual([]);
  });

  it('reports code that reads and checks an incoming Authorization header for Bearer', () => {
    expect(found(rule, {
      'src/headers-get.ts': 'export function bearerAuth(req: Request) { const h = req.headers.get("authorization"); if (!h?.startsWith("Bearer ")) return new Response("Unauthorized", { status: 401 }); return h.slice(7); }',
      'src/headers-prop.ts': 'export function checkApiKey(req: { headers: { authorization?: string } }) { const [scheme, token] = (req.headers.authorization ?? "").split(" "); if (scheme !== "Bearer") return null; return token; }',
      'src/next-await.ts': 'export async function bearerAuth() { const h = (await headers()).get("authorization"); if (!h?.startsWith("Bearer ")) return new Response("Unauthorized", { status: 401 }); return h.slice(7); }',
      'src/next-sync.ts': 'export function bearerAuth() { const h = headers().get("authorization"); if (!h?.startsWith("Bearer ")) return new Response("Unauthorized", { status: 401 }); return h.slice(7); }',
    })).toEqual(['src/headers-get.ts', 'src/headers-prop.ts', 'src/next-await.ts', 'src/next-sync.ts']);
  });
});

describe('pg or SQLite error message in a response', () => {
  const rule = 'error.message of a pg or SQLite error in a response';

  it('does not report checking a database error code without returning error message or detail', () => {
    expect(found(rule, {
      'src/code-check.ts': 'export async function createItem(db: any) { try { await db.query("INSERT INTO items VALUES ($1)"); } catch (error: any) { const code = error?.code; if (code === "23505") return Response.json({ error: "Already exists" }, { status: 409 }); throw error; } }',
      'src/helper-check.ts': 'export async function saveRow(db: any, databaseErrorCode: (e: unknown) => string | undefined) { try { await db.insert("rows"); } catch (error) { if (databaseErrorCode(error) === "23505") return Response.json({ error: "Duplicate" }, { status: 409 }); throw error; } }',
    })).toEqual([]);
  });

  it('reports returning a pg or SQLite error message or detail in a response', () => {
    expect(found(rule, {
      'src/pg-message.ts': 'export async function createUser(db: any) { try { await db.query("INSERT INTO users VALUES ($1)"); } catch (err: any) { if (err?.code === "23505") return Response.json({ error: err.message }, { status: 409 }); return Response.json({ error: err.detail }, { status: 500 }); } }',
      'src/sqlite-message.ts': 'export function saveSqlite(stmt: any, res: any) { try { stmt.run(); } catch (err: any) { if (err?.code === "SQLITE_CONSTRAINT") return res.status(409).json({ error: err.message }); throw err; } }',
    })).toEqual(['src/pg-message.ts', 'src/sqlite-message.ts']);
  });
});

describe('custom debounced search inputs', () => {
  const rule = 'custom debounced search inputs';

  it('does not report a zero-delay deferred load or non-search timer in a search view', () => {
    expect(found(rule, {
      'src/deferred-load.tsx': 'export function SearchView({ load }: { load: () => Promise<void> }) { useEffect(() => { const timer = setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load]); return <div />; }',
      'src/non-search-timer.tsx': 'export function SearchPage() { const [ready, setReady] = useState(false); useEffect(() => { const t = setTimeout(() => setReady(true), 200); return () => clearTimeout(t); }, []); return <div>{ready}</div>; }',
    })).toEqual([]);
  });

  it('reports a delayed action driven by a search input value', () => {
    expect(found(rule, {
      'src/search-debounce.tsx': 'export function SearchInput({ onSearch }: { onSearch: (q: string) => void }) { const [query, setQuery] = useState(""); useEffect(() => { const t = setTimeout(() => onSearch(query), 300); return () => clearTimeout(t); }, [query, onSearch]); return <input value={query} onChange={(e) => setQuery(e.target.value)} />; }',
    })).toEqual(['src/search-debounce.tsx']);
  });
});

describe('delayed click in a search hook', () => {
  const rule = 'custom debounced search inputs';
  const click = 'setTimeout(() => { document.getElementById(id)?.click(); }, 200);';

  it('does not report a delayed click that no search input value drives', () => {
    expect(found(rule, {
      'src/use-search-link.ts': `export function useSearchDeepLink(searchParams: URLSearchParams) { useEffect(() => { const id = searchParams.get("open"); if (id) ${click} }, [searchParams]); }`,
      'src/use-search-select.ts': `export function useSearchSelection(query: string, id: string) { useEffect(() => { ${click} }, [query, id]); }`,
      'src/use-search-focus.ts': 'export function useSearchShortcut(query: string) { useEffect(() => { setTimeout(() => document.getElementById("global-search")?.focus(), 200); }, [query]); }',
    })).toEqual([]);
  });

  it('reports a delayed search that the input value drives', () => {
    expect(found(rule, {
      'src/use-search.ts': 'export function useSearch(query: string, load: () => void) { useEffect(() => { const t = setTimeout(() => load(), 300); return () => clearTimeout(t); }, [query]); }',
      'src/use-search-value.ts': 'export function useSearchBox(input: HTMLInputElement, run: (v: string) => void) { setTimeout(() => run(input.value), 300); }',
    })).toEqual(['src/use-search-value.ts', 'src/use-search.ts']);
  });
});

describe('custom scope checks', () => {
  const rule = 'custom scope checks';

  it('does not report UI scope selection or schema column checks', () => {
    expect(found(rule, {
      'src/scope-picker.tsx': 'export function McpScopePicker({ selectedScopes, scopes }: any) { return <div>{scopes.map((s: any) => <span key={s.scopeKey} className={selectedScopes.includes(s.scopeKey) ? "primary" : "secondary"}>{s.scopeKey}</span>)}</div>; }',
      'src/migrate-tools.ts': 'export function ensureMcpToolColumns(db: any, cols: Set<string>) { if (cols.has("scopes_schema_json")) return; db.exec("ALTER TABLE mcp_tools ADD COLUMN scopes_schema_json TEXT"); }',
    })).toEqual([]);
  });

  it('reports a check that grants or refuses a request by a right of the caller', () => {
    expect(found(rule, {
      'src/mcp-auth.ts': 'export function handleMcpTool(caller: { scopes: string[] }) { if (!caller.scopes.includes("mcp:tools:run")) return Response.json({ error: "Forbidden" }, { status: 403 }); return Response.json({ ok: true }); }',
    })).toEqual(['src/mcp-auth.ts']);
  });
});

describe('ad-hoc group-to-role mapping', () => {
  const rule = 'ad-hoc group-to-role mapping';

  it('does not report core mapRoles, passing groups through, UI state, or grouping graph nodes', () => {
    expect(found(rule, {
      'src/core-map.ts': 'import { mapRoles } from "@agent-fabric/core/auth"; export function resolveRoles(identity: { groups?: string[] }, mapping: Record<string, string>) { const roles = mapRoles(identity.groups ?? [], mapping, "viewer"); return roles; }',
      'src/pass-groups.ts': 'export function mapSessionUser(identity: { sub: string; groups: string[] }) { return { id: identity.sub, groups: identity.groups, role: "viewer" }; }',
      'src/role-form.tsx': 'export function RoleMappingForm() { const [groups, setGroups] = useState("builders"); return <input value={groups} onChange={(e) => setGroups(e.target.value)} />; }',
      'src/graph-groups.ts': 'export function groupGraphNodes(nodes: any[], role: string) { const groups = new Map<string, any[]>(); for (const n of nodes) { const list = groups.get(role) ?? []; list.push(n); groups.set(role, list); } return groups; }',
    })).toEqual([]);
  });

  it('reports code that turns identity-provider groups into a role itself', () => {
    expect(found(rule, {
      'src/custom-map.ts': 'export function mapGroupsToRole(identity: { groups: string[] }, roleMapping: Record<string, string>) { for (const group of identity.groups) { const role = roleMapping[group]; if (role) return role; } return "viewer"; }',
    })).toEqual(['src/custom-map.ts']);
  });
});

describe('group cleanup before core mapRoles', () => {
  const rule = 'ad-hoc group-to-role mapping';
  const body = 'export function resolveRoles(groups: string[], raw: unknown) { const roles = mapRoles(groups.map((g) => g.trim().toLowerCase()), normalizeRoleMapping(raw), \'user\'); return roles; }';

  it('does not report cleaning group names that core mapRoles receives', () => {
    expect(found(rule, {
      'src/roles.ts': `import { mapRoles } from "@agent-fabric/core/auth"; ${body}`,
      'src/chain.ts': 'import { mapRoles as coreRoles } from "@agent-fabric/core/auth"; export function rolesFor(groups: string[], mapping: Record<string, string>) { const roles = coreRoles(groups.map((g) => g.trim()).filter(Boolean), mapping, "user"); return roles; }',
    })).toEqual([]);
  });

  it('reports an own mapRoles, and a role chosen before core mapRoles', () => {
    expect(found(rule, {
      'src/own.ts': `import { mapRoles, normalizeRoleMapping } from "./own-roles.js"; ${body}`,
      'src/chosen.ts': 'import { mapRoles } from "@agent-fabric/core/auth"; export function rolesFor(groups: string[], mapping: Record<string, string>) { return mapRoles(groups.map((g) => g === "ops" ? "admin" : g), mapping, "user"); }',
    })).toEqual(['src/chosen.ts', 'src/own.ts']);
  });
});

describe('custom introspection TTL caches', () => {
  const rule = 'custom introspection TTL caches';

  it('does not report the timers that debounce last-used writes', () => {
    expect(found(rule, {
      'src/touch.ts': 'export function createIntrospectionAuth(touch: (id: string) => void) { const pendingTouches = new Map<string, ReturnType<typeof setTimeout>>(); return (id: string) => { clearTimeout(pendingTouches.get(id)); pendingTouches.set(id, setTimeout(() => touch(id), 1000)); }; }',
      'src/touch-typed.ts': 'export function introspectToken() { const pending: Map<string, NodeJS.Timeout> = new Map(); return pending; }',
    })).toEqual([]);
  });

  it('reports a cache of introspection results', () => {
    expect(found(rule, {
      'src/cache.ts': 'export function createIntrospector(ttlMs: number) { const cache = new Map<string, { active: boolean; expiresAt: number }>(); return cache; }',
      'src/evicting.ts': 'export function introspectCached() { const cache = new Map<string, { result: unknown; timer: ReturnType<typeof setTimeout> }>(); return cache; }',
    })).toEqual(['src/cache.ts', 'src/evicting.ts']);
  });
});

describe('hand-written pathname matching', () => {
  const rule = 'hand-written pathname matching';

  it('does not report URL building or normalising to one constant', () => {
    expect(found(rule, {
      'src/server.ts': 'export function build(url: URL) { url.pathname = "/api/audit"; return url.toString(); }',
      'src/router.ts': 'const ROUTE = "/api/audit"; export function norm(pathname: string) { return pathname === ROUTE ? pathname : ROUTE; }',
    })).toEqual([]);
  });

  it('reports dispatch on an incoming request path', () => {
    expect(found(rule, {
      'src/server.ts': 'export function handle(url: URL) { if (url.pathname === "/api/audit") return Response.json({ ok: true }); return new Response("not found", { status: 404 }); }',
    })).toEqual(['src/server.ts']);
  });
});

describe('custom bootstrap config file readers and writers', () => {
  const rule = 'custom bootstrap config file readers and writers';

  it('does not report reading a CA certificate for a database client', () => {
    expect(found(rule, {
      'src/db-config.ts': 'import fs from "node:fs"; export function loadInfraDbConfig(caFile: string) { const ca = fs.readFileSync(caFile, "utf8"); return { ssl: { ca } }; }',
    })).toEqual([]);
  });

  it('reports reading or writing the service bootstrap or saved-settings file', () => {
    expect(found(rule, {
      'src/boot.ts': 'import fs from "node:fs"; export function loadBootstrapConfig(bootstrapPath: string) { return JSON.parse(fs.readFileSync(bootstrapPath, "utf8")); }',
      'src/save.ts': 'import fs from "node:fs"; export function saveInfraConfig(settingsFile: string, data: unknown) { fs.writeFileSync(settingsFile, JSON.stringify(data)); }',
    })).toEqual(['src/boot.ts', 'src/save.ts']);
  });
});

describe('saved settings in a file or on a volume', () => {
  const rule = 'saved settings in a file or on a volume';
  const core = 'import path from "node:path"; import { loadBootstrapConfig, resolveBootstrapPath } from "@agent-fabric/core/config";';
  const legacy = "path.join(process.env.DATA_DIR || process.cwd(), 'data', 'bootstrap.json')";

  it('is not a legacy bootstrap path that core resolveBootstrapPath or loadBootstrapConfig receives', () => {
    expect(found(rule, {
      'src/resolve.ts': `${core} export function getBootstrapConfigPath(): string { return resolveBootstrapPath({ path: ${legacy} }); }`,
      'src/load.ts': `${core} export function load() { return loadBootstrapConfig({ path: ${legacy} }); }`,
      'src/const.ts': `${core} const LEGACY = ${legacy}; export const file = () => resolveBootstrapPath({ path: LEGACY });`,
      'src/options.ts': `${core} const name = 'settings.json'; const options = { path: path.join('data', name) }; export const load = () => loadBootstrapConfig(options);`,
      'src/alias.ts': 'import { resolveBootstrapPath as resolve } from "@agent-fabric/core/config"; export const file = () => resolve({ path: "data/bootstrap.json" });',
      'src/namespace.ts': 'import * as config from "@agent-fabric/core/config"; export const file = () => config.resolveBootstrapPath({ path: `data/bootstrap.json` });',
    })).toEqual([]);
  });

  it('is a saved-settings file that no core function receives', () => {
    expect(found(rule, {
      'src/read.ts': `${core} import fs from "node:fs"; export const read = () => fs.readFileSync('data/bootstrap.json', 'utf8');`,
      'src/write.ts': `${core} import fs from "node:fs"; export const save = (data: string) => fs.writeFileSync('data/settings.json', data);`,
      'src/held.ts': `${core} export const FILE = 'data/bootstrap.json';`,
      'src/other.ts': `${core} const FILE = 'data/settings.json'; export const file = (FILE: string) => resolveBootstrapPath({ path: FILE });`,
      'src/own.ts': 'import { resolveBootstrapPath } from "./own.js"; export const file = () => resolveBootstrapPath({ path: "data/bootstrap.json" });',
    })).toEqual(['src/held.ts', 'src/other.ts', 'src/own.ts', 'src/read.ts', 'src/write.ts']);
  });
});

describe('file upload stores', () => {
  const rule = 'fs/promises file upload stores';

  it('is not a file that a service writes for git', () => {
    expect(found(rule, {
      'src/archive.ts': "export async function archive(repo: string) { const tmp = await fs.mkdtemp(p); const git = (...a: string[]) => exec('git', ['-C', repo, ...a]); const patch = await git('diff'); const file = path.join(tmp, 'x.patch'); await fs.writeFile(file, patch); }",
      'src/commit.ts': "export async function commitPageToGit(input: any) { await fs.writeFile(fullPath, text, 'utf8'); await runGit(dir, ['add', rel]); }",
      'src/exec-file.ts': "export async function saveFile(dir: string) { await fs.writeFile(join(dir, 'a'), 'a'); await execFile('git', ['-C', dir, 'add', 'a']); }",
      'src/spawn.ts': "export async function saveFile(dir: string) { await writeFile(join(dir, 'a'), 'a'); childProcess.spawn('git', ['add', 'a'], { cwd: dir }); }",
      'src/outer.ts': "export async function publish(dir: string, pages: string[]) { await Promise.all(pages.map(async function writeBlob(page) { await fs.writeFile(join(dir, page), page); })); await runGit(dir, ['add', '.']); }",
    })).toEqual([]);
  });

  it('is an upload that no function around it puts into git', () => {
    expect(found(rule, {
      'src/upload.ts': "export async function handleUpload(req: Request) { const body = await req.arrayBuffer(); await fs.writeFile(target, Buffer.from(body)); }",
      'src/name.ts': "export async function uploadToGit(data: Buffer) { await fs.writeFile(target, data); }",
      'src/comment.ts': "export async function handleUpload(data: Buffer) { // git('add') or exec('git') could follow\n await fs.writeFile(target, data); }",
      'src/other-command.ts': "export async function handleUpload(data: Buffer) { await fs.writeFile(target, data); await execFile('convert', ['git']); }",
      'src/sibling.ts': "export async function handleUpload(data: Buffer) { await fs.writeFile(target, data); }\nexport async function sync(dir: string) { await runGit(dir, ['pull']); }",
    })).toEqual(['src/comment.ts', 'src/name.ts', 'src/other-command.ts', 'src/sibling.ts', 'src/upload.ts']);
  });

  it('is an upload inside a function named for an upload, also when it runs git', () => {
    expect(found(rule, {
      'src/upload-git.ts': "async function uploadFile(dir: string, data: Buffer) { await runGit(['add', dir]); await writeFile(`${dir}/upload.bin`, data) }",
    })).toEqual(['src/upload-git.ts']);
  });
});

describe('custom activity feeds', () => {
  const rule = 'custom activity feeds';
  const load = 'const load = useCallback(async () => page, []);';
  const feed = (tag: string) => `const ActivityFeed = () => { ${load} return <div><${tag} load={load} /></div>; };`;
  const core = "import { ActivityList } from '@agent-fabric/core/ui';";

  it("is not a component that renders core's ActivityList", () => {
    expect(found(rule, {
      'src/named.tsx': `${core} ${feed('ActivityList')}`,
      'src/aliased.tsx': `import { ActivityList as CoreList } from '@agent-fabric/core/ui'; ${feed('CoreList')}`,
      'src/namespace.tsx': `import * as UI from '@agent-fabric/core/ui'; ${feed('UI.ActivityList')}`,
      'src/declaration.jsx': "import { ActivityList as List } from '@agent-fabric/core/ui'; export function ActivityList() { return <List load={load}></List>; }",
      'src/wrapped.tsx': `${core} const ActivityFeed = memo(() => { return open ? <ActivityList /> : null; });`,
      'src/callback.tsx': `${core} function ActivityFeed() { return <>{tabs.map((tab) => <ActivityList key={tab} />)}</>; }`,
    })).toEqual([]);
  });

  it("is a component that does not itself render core's ActivityList", () => {
    const files = {
      'src/own.tsx': 'export function ActivityFeed() { return <ul>{items.map((item) => <li key={item.id} />)}</ul>; }',
      'src/local.tsx': `function ActivityList() { return <ul />; } ${feed('ActivityList')}`,
      'src/relative.tsx': `import { ActivityList } from './ActivityList'; ${feed('ActivityList')}`,
      'src/other-package.tsx': `import { ActivityList } from 'example-ui'; ${feed('ActivityList')}`,
      'src/unused.tsx': `${core} ${feed('ul')}`,
      'src/mention.tsx': `${core} const ActivityFeed = () => { const List = ActivityList; return <ul title="<ActivityList />" />; };`,
      'src/elsewhere.tsx': `${core} export const Page = () => <ActivityList />; ${feed('ul')}`,
      'src/type-only.tsx': `import type { ActivityList } from '@agent-fabric/core/ui'; ${feed('ActivityList')}`,
      'src/parameter.tsx': `${core} function ActivityFeed({ ActivityList }: any) { return <ActivityList />; }`,
      'src/shadowed.tsx': `${core} function ActivityFeed() { const { ActivityList } = own; return <ActivityList />; }`,
      'src/nested-component.tsx': `${core} function ActivityFeed() { const Unused = () => <ActivityList />; return <ul />; }`,
      'src/other-member.tsx': `import * as UI from '@agent-fabric/core/ui'; ${feed('UI.Table')}`,
    };
    expect(found(rule, files)).toEqual(Object.keys(files).sort());
  });

  it("is a list of its own next to core's ActivityList", () => {
    expect(found(rule, {
      'src/both.tsx': `${core} const ActivityFeed = () => { ${load} return <div><ul>{items.map((i) => <li key={i.id}>{i.text}</li>)}</ul><ActivityList load={load} /></div>; };`,
    })).toEqual(['src/both.tsx']);
  });
});

describe('custom /v1/models discovery', () => {
  const rule = 'custom /v1/models discovery';

  it("is not a map that names the service's own routes", () => {
    expect(found(rule, {
      'src/audit.ts': "export const AUDIT_RESOURCE: Record<string, string> = { assistant: '/api/assistant', agents: '/api/agents', models: '/api/v1/models', card: '/.well-known/agent-card.json' };",
    })).toEqual([]);
  });

  it('is a request, a URL property or a map that is not only paths', () => {
    const others = "a: '/api/a', b: '/api/b'";
    const files = {
      'src/template.ts': 'export const load = (base: string) => fetch(`${base}/v1/models`);',
      'src/fetch.ts': "export const load = () => fetch('/api/v1/models');",
      'src/url.ts': "export const request = { url: '/api/v1/models' };",
      'src/non-literal.ts': `export const map = { ${others}, c: base, models: '/api/v1/models' };`,
      'src/spread.ts': `export const map = { ...base, ${others}, models: '/api/v1/models' };`,
      'src/two.ts': "export const map = { a: '/api/a', models: '/api/v1/models' };",
      'src/relative.ts': `export const map = { ${others}, c: 'c', models: '/api/v1/models' };`,
      'src/not-api.ts': `export const map = { ${others}, models: '/v1/models' };`,
      ...Object.fromEntries(['url', 'path', 'endpoint', 'uri', 'baseURL', "'url'"].map((name, index) =>
        [`src/named-${index}.ts`, `export const map = { ${others}, ${name}: '/api/v1/models' };`])),
    };
    expect(found(rule, files)).toEqual(Object.keys(files).sort());
  });

  it('is a route map that the file requests from', () => {
    const map = "const routes = { chat: '/api/chat', models: '/api/v1/models', embeddings: '/api/embeddings' };";
    const files = {
      'src/fetch-member.ts': `${map} await fetch(routes.models);`,
      'src/fetch-key.ts': `${map} export const load = (k: 'models') => fetch(routes[k]);`,
      'src/new-url.ts': `${map} export const url = (base: string) => new URL(routes.models, base);`,
      'src/new-request.ts': `${map} export const request = (base: string) => new Request(\`\${base}\${routes.models}\`);`,
    };
    expect(found(rule, files)).toEqual(Object.keys(files).sort());
  });
});

describe('custom run-folder JSON schemas', () => {
  const rule = 'custom run-folder JSON schemas';

  it('is not documentation prose that names a run file', () => {
    expect(found(rule, {
      'src/route.ts': "route('get', `/api/jobs/{id}/run-files/${RUN_FILES[0]}`, 'jobs', { summary: \"Download the job's brief\", returns: 'brief.json file.', errors: [404] });",
      'src/description.ts': "export const doc = { description: 'The proxy.json the run wrote.' };",
      'src/quoted-name.ts': "export const doc = { 'summary': `Download token.json of job ${id}` };",
    })).toEqual([]);
  });

  it('is a file name, a path or prose outside the documentation properties', () => {
    const files = {
      'src/path.ts': "export const file = path.join(dir, 'brief.json');",
      'src/bare.ts': "export const doc = { returns: 'brief.json' };",
      'src/other-property.ts': "export const doc = { file: 'the brief.json' };",
      'src/variable.ts': "export const summary = 'the brief.json';",
      'src/argument.ts': "export const doc = { summary: describeFile('the brief.json') };",
      'src/key.ts': "export const doc = { 'the brief.json': summary };",
    };
    expect(found(rule, files)).toEqual(Object.keys(files).sort());
  });
});
