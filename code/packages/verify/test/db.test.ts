import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import * as coreDb from '@agent-fabric/core/db';
import { parseArgs } from '../src/args.js';
import { checkDatabase, inspectSqlite, dbCheck, type DbTable } from '../src/db.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(): string { const dir = mkdtempSync(join(tmpdir(), 'verify-db-')); dirs.push(dir); return dir; }
function table(backend: 'pg' | 'sqlite', name = 'widgets'): DbTable {
  return { name, columns: [
    { name: 'id', type: backend === 'pg' ? 'uuid' : 'text', primary: true, default: backend === 'pg' ? 'gen_random_uuid()' : null, nullable: false },
    { name: 'tenant_id', type: 'text', nullable: false, default: "'default'" },
    { name: 'created_at', type: backend === 'pg' ? 'timestamptz' : 'integer', nullable: false },
    { name: 'updated_at', type: backend === 'pg' ? 'timestamptz' : 'integer', nullable: false },
  ], indexes: [], foreignKeys: [], checks: [] };
}

describe.each(['pg', 'sqlite'] as const)('%s database rules', (backend) => {
  it('accepts a conforming service table', () => expect(checkDatabase(backend, [table(backend)]).findings).toEqual([]));
  it('recognises converter metadata and default core backups without service exceptions', () => {
    const tables = ['_af_convert_meta', '_af_fulltext_meta', 'users_before_core', 'audit_logs_before_core'].map((name) => ({
      name, columns: [{ name: 'meta_json', type: 'text' }], indexes: [], foreignKeys: [], checks: [],
    }));
    const report = checkDatabase(backend, tables);
    expect(report.findings).toEqual([]);
    expect(report.hints).toEqual([]);
    expect(report.notCompared).toEqual(tables.map((t) => t.name).sort());
  });
  it('still checks unknown tables with converter-like names', () => {
    for (const name of ['widgets_before_core', '_af_unknown_meta', 'users_before_core_extra']) {
      expect(checkDatabase(backend, [{ name, columns: [], indexes: [], foreignKeys: [], checks: [] }]).findings.length).toBeGreaterThan(0);
    }
  });
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('names table, column, present and wanted for rule %i', (rule) => {
    const t = table(backend);
    if (rule === 1) t.name = 'BadWidget';
    if (rule === 2) t.columns[0]!.type = 'integer';
    if (rule === 3) t.columns.push({ name: 'widget_id', type: 'text' });
    if (rule === 4) t.columns.find((c) => c.name === 'created_at')!.type = 'text';
    if (rule === 5) t.columns.find((c) => c.name === 'tenant_id')!.nullable = true;
    if (rule === 6) t.columns.push({ name: 'payload_json', type: 'json' });
    if (rule === 7) t.columns.push({ name: 'status', type: 'text' });
    if (rule === 8) t.name = 'af_widgets';
    const finding = checkDatabase(backend, [t]).findings.find((f) => f.rule === rule);
    expect(finding).toMatchObject({ table: t.name, column: expect.any(String), present: expect.any(String), wanted: expect.any(String) });
  });
  it('accepts references, structured data, encrypted values and checked states', () => {
    const parent = table(backend, 'parents');
    const child = table(backend, 'children');
    child.columns.push({ name: 'parent_id', type: backend === 'pg' ? 'uuid' : 'text' },
      { name: 'payload', type: backend === 'pg' ? 'jsonb' : 'text' },
      { name: 'encrypted_secret', type: 'text' }, { name: 'status', type: 'text' },
      { name: 'is_ready', type: backend === 'pg' ? 'boolean' : 'integer' });
    child.foreignKeys.push({ column: 'parent_id', table: 'parents', target: 'id' });
    child.checks.push("status IN ('ready', 'done')", 'is_ready IN (0, 1)');
    child.indexes.push({ name: 'children_parent_id_idx', columns: ['parent_id'], unique: false });
    expect(checkDatabase(backend, [parent, child]).findings).toEqual([]);
  });
  it('checks reference names and types, indexes and boolean constraints', () => {
    const t = table(backend);
    t.columns.push({ name: 'owner', type: 'integer' }, { name: 'is_ready', type: 'text' });
    t.foreignKeys.push({ column: 'owner', table: 'widgets', target: 'id' });
    t.indexes.push({ name: 'wrong', columns: ['owner'], unique: true });
    expect(checkDatabase(backend, [t]).findings.map((f) => f.rule)).toEqual(expect.arrayContaining([1, 3, 7]));
  });
  it('allows natural/composite primary keys and reports updated_at only as a hint', () => {
    const t = table(backend);
    t.columns = t.columns.filter((c) => !['id', 'updated_at'].includes(c.name));
    t.columns.push({ name: 'slug', type: 'text', primary: true });
    const report = checkDatabase(backend, [t]);
    expect(report.findings).toEqual([]);
    expect(report.hints.join('\n')).toContain('updated_at');
    expect(report.notChecked).toEqual('rules not checked here: 9, append-only tables, origin of ids.');
  });
  it('reports a reference that names no table here as a hint only', () => {
    const t = table(backend);
    t.columns.push({ name: 'remote_job_id', type: 'text' }, { name: 'source_widget_id', type: 'text' });
    const report = checkDatabase(backend, [t]);
    expect(report.findings.map((f) => f.column)).toEqual(['source_widget_id']);
    expect(report.hints).toEqual([expect.stringContaining('widgets.remote_job_id')]);
  });
  it('accepts a shortened index name only where the full one is over 63 characters', () => {
    const t = table(backend);
    const columns = ['tenant_id', 'a_rather_long_column_name', 'another_rather_long_column_name'];
    t.indexes = [{ name: 'widgets_long_names_key', columns, unique: true }, { name: 'widgets_tenant_idx', columns: ['tenant_id'], unique: false }];
    expect(checkDatabase(backend, [t]).findings.map((f) => f.present)).toEqual(['widgets_tenant_idx']);
    t.indexes = [{ name: 'some_name', columns, unique: true }];
    expect(checkDatabase(backend, [t]).findings).toHaveLength(1);
  });
  it('requires approval for every table exception', () => {
    const t = table(backend, 'BadWidget');
    expect(() => checkDatabase(backend, [t], [{ table: t.name, reason: 'legacy', approvedBy: '' }])).toThrow(/approvedBy/);
    expect(checkDatabase(backend, [t], [{ table: t.name, reason: 'legacy', approvedBy: 'operator' }]).findings).toEqual([]);
  });
});

it('requires exactly one file source, never accepts a URL argument', () => {
  expect(parseArgs(['--strict-db']).errors.join()).toContain('--db-url-file');
  expect(parseArgs(['--strict-db', '--db-url-file', 'secret', '--db-file', 'copy.sqlite']).errors.length).toBeGreaterThan(0);
  expect(parseArgs(['--strict-db', '--db-url', 'postgres://secret']).errors.length).toBeGreaterThan(0);
  expect(parseArgs(['--strict-db', '--db-file', 'copy.sqlite']).errors).toEqual([]);
});

it('reads SQLite structure, leaves rows untouched and checks the template-shaped core database', async () => {
  const { CORE_TABLE_SHAPES } = await import('@agent-fabric/core/contract');
  const dir = fixture(); const file = join(dir, 'copy.sqlite');
  const db = new Database(file);
  for (const [name, shape] of Object.entries(CORE_TABLE_SHAPES)) {
    db.exec(`CREATE TABLE "${name}" (${Object.entries(shape.base).map(([col, type]) => `"${col}" ${type.sqlite}`).join(',')})`);
  }
  db.exec("CREATE TABLE widgets (id text PRIMARY KEY, tenant_id text NOT NULL DEFAULT 'default', created_at integer NOT NULL, updated_at integer NOT NULL); INSERT INTO widgets VALUES ('private', 'default', 1, 1)");
  db.close();
  const tables = inspectSqlite(file);
  expect(tables.find((t) => t.name === 'widgets')!.columns[0]!.type).toBe('text');
  const result = await dbCheck(dir, { dbFile: file })({ cwd: dir, timeoutMs: 1000, verbose: false });
  expect(result.ok, result.output).toBe(true);
  expect(result.output).not.toContain('private');
  const reread = new Database(file, { readonly: true });
  expect(reread.prepare('SELECT count(*) AS n FROM widgets').get()).toEqual({ n: 1 }); reread.close();
});

it.each([0, 1])('checks an actual converted database with %i rows without changing its retained backup', async (rows) => {
  const file = join(fixture(), 'converted.sqlite');
  const db = await coreDb.createDbClient({ backend: 'sqlite', sqlitePath: file, env: {} });
  if (db.backend !== 'sqlite') throw new Error('expected sqlite');
  db.sqlite.exec('CREATE TABLE app_config (key text, value text)');
  if (rows) db.sqlite.prepare('INSERT INTO app_config VALUES (?, ?)').run('legacy', 'retained');
  await coreDb.withTransaction(db, (tx) => coreDb.convertTable(tx, {
    table: 'app_config',
    columns: { key: 'key', value: 'value', is_secret: () => 0, tenant_id: () => 'default', created_at: () => 1, updated_at: () => 1 },
  }));
  await db.close();
  const result = await dbCheck(fixture(), { dbFile: file })({ cwd: fixture(), timeoutMs: 1000, verbose: false });
  expect(result.ok, result.output).toBe(true);
  expect(result.output).toContain('core table, not compared: app_config_before_core');
  const backup = new Database(file, { readonly: true });
  try {
    expect(backup.prepare('SELECT * FROM app_config_before_core').all()).toEqual(rows ? [{ key: 'legacy', value: 'retained' }] : []);
  } finally {
    backup.close();
  }
});

it('fails closed on malformed exceptions and redacts connection failures', async () => {
  const dir = fixture(); const file = join(dir, 'url');
  writeFileSync(file, 'postgres://private:password@127.0.0.1:1/private');
  const result = await dbCheck(dir, { dbUrlFile: file })({ cwd: dir, timeoutMs: 1000, verbose: false });
  expect(result.ok).toBe(false); expect(result.output ?? '').not.toMatch(/password|postgres:\/\//);
  writeFileSync(join(dir, 'af-verify.json'), JSON.stringify({ db: { exceptions: [{ table: 'widgets', reason: 'legacy' }] } }));
  const malformed = await dbCheck(dir, { dbFile: join(dir, 'absent') })({ cwd: dir, timeoutMs: 1000, verbose: false });
  expect(malformed.ok).toBe(false);
});

it('knows every table that a migration of core creates', async () => {
  const lists = Object.entries(coreDb).filter(([name, value]) => name.endsWith('Migrations') && Array.isArray(value));
  expect(lists.map(([name]) => name)).toEqual(expect.arrayContaining(['coreMigrations', 'mcpServersMigrations', 'agentDecisionsMigrations']));
  // Some lists build on tables of coreMigrations, so that one goes first.
  const migrations = [...new Set([...coreDb.coreMigrations, ...lists.flatMap(([, value]) => value as coreDb.Migration[])])];
  const dir = fixture();
  const file = join(dir, 'core.db');
  const db = await coreDb.createDbClient({ backend: 'sqlite', sqlitePath: file, env: {} });
  await coreDb.runAdvisoryMigrations(db, { migrations });
  await db.close();
  const { findings } = checkDatabase('sqlite', inspectSqlite(file));
  expect(findings.filter((finding) => finding.rule === 8)).toEqual([]);
});

it('reads an SQLite CHECK that holds parentheses in full', () => {
  const file = join(fixture(), 'checks.sqlite');
  const db = new Database(file);
  db.exec(`CREATE TABLE flags (is_protected integer CHECK (is_protected IN (0, 1)));
    CREATE TABLE pairs (a text CHECK (a <> ')'), b integer check(b IN (0, 1)));
    CREATE TABLE quoted (a text CHECK (a NOT IN ('(', 'it''s )')))`);
  db.close();
  const tables = inspectSqlite(file);
  const checks = (name: string): string[] => tables.find((t) => t.name === name)!.checks;
  expect(checks('flags')).toEqual(['is_protected IN (0, 1)']);
  expect(checks('pairs')).toEqual(["a <> ')'", 'b IN (0, 1)']);
  expect(checks('quoted')).toEqual(["a NOT IN ('(', 'it''s )')"]);
  const findings = checkDatabase('sqlite', tables).findings;
  expect(findings.filter((f) => f.table === 'flags' && f.rule === 7)).toEqual([]);
});

it('accepts SQLite FTS5 and shadow tables created by core fullTextMigrations', async () => {
  const dir = fixture();
  const file = join(dir, 'fulltext.sqlite');
  const db = await coreDb.createDbClient({ backend: 'sqlite', sqlitePath: file, env: {} });
  await coreDb.runAdvisoryMigrations(db, {
    migrations: [
      ...coreDb.coreMigrations,
      {
        id: 'create_notes',
        pg: [],
        sqlite: [
          "CREATE TABLE notes (id text PRIMARY KEY, tenant_id text NOT NULL DEFAULT 'default', title text, body text, created_at integer NOT NULL, updated_at integer NOT NULL)",
        ],
      },
      ...coreDb.fullTextMigrations({ table: 'notes', idColumn: 'id', columns: ['title', 'body'] }),
    ],
  });
  await db.close();

  const tables = inspectSqlite(file);
  expect(tables.some((t) => t.name === 'notes_fts')).toBe(true);
  expect(tables.some((t) => t.name === 'notes_fts_data')).toBe(true);

  const report = checkDatabase('sqlite', tables);
  expect(report.findings).toEqual([]);
  const result = await dbCheck(dir, { dbFile: file })({ cwd: dir, timeoutMs: 1000, verbose: false });
  expect(result.ok, result.output).toBe(true);
});

it('still reports own fts5 tables, unrecorded <x>_fts tables, and orphan <table>_fts_data tables', async () => {
  const file = join(fixture(), 'unmanaged-fts.sqlite');
  const db = new Database(file);
  db.exec(`
    CREATE TABLE _af_fulltext_meta (
      table_name text PRIMARY KEY,
      id_column text NOT NULL,
      columns_json text NOT NULL,
      language text NOT NULL
    );
    INSERT INTO _af_fulltext_meta VALUES ('orphans', 'id', '["body"]', 'english');
    CREATE VIRTUAL TABLE "custom_search" USING fts5(body);
    CREATE VIRTUAL TABLE "notes_fts" USING fts5(body);
    CREATE TABLE "orphans_fts_data" (block blob);
  `);
  db.close();

  const report = checkDatabase('sqlite', inspectSqlite(file));
  const reportedTables = new Set(report.findings.map((f) => f.table));
  expect(reportedTables).toContain('custom_search');
  expect(reportedTables).toContain('notes_fts');
  expect(reportedTables).toContain('notes_fts_data');
  expect(reportedTables).toContain('orphans_fts_data');
});
