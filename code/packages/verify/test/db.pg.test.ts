import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkDatabase, inspectPg } from '../src/db.js';
import { CORE_TABLE_SHAPES } from '@agent-fabric/core/contract';

const PG_BIN = '/usr/lib/postgresql/18/bin';
const INITDB = join(PG_BIN, 'initdb');
const PG_CTL = join(PG_BIN, 'pg_ctl');
const POSTGRES = join(PG_BIN, 'postgres');
const missing = [INITDB, PG_CTL, POSTGRES].filter((file) => !existsSync(file));
if (missing.length > 0) {
  console.info(`[db.pg] skipping: PostgreSQL 18 binaries unavailable: ${missing.join(', ')}`);
}
const pgSuite = missing.length === 0 ? describe : describe.skip;

const ENV = {
  HOME: process.env.HOME ?? tmpdir(),
  PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
};

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { env: ENV, encoding: 'utf8', timeout: 120_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}):\n${result.stderr || result.stdout}`);
  }
}

function coreTablesSql(schema: string, overrides: Record<string, string> = {}): string[] {
  const statements = [`CREATE SCHEMA "${schema}"`];
  for (const [name, shape] of Object.entries(CORE_TABLE_SHAPES)) {
    const columns = [...Object.entries(shape.base), ...Object.entries(shape.extended)].map(([column, types]) => {
      const type = overrides[`${name}.${column}`] ?? types.pg;
      return `"${column}" ${type}`;
    });
    statements.push(`CREATE TABLE "${schema}"."${name}" (${columns.join(', ')})`);
  }
  return statements;
}

const FIXTURES = [
  'CREATE SCHEMA conforming',
  `CREATE TABLE conforming.widgets (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     tenant_id text NOT NULL DEFAULT 'default',
     created_at timestamptz NOT NULL,
     updated_at timestamptz NOT NULL
   )`,
  'CREATE SCHEMA violating',
  `CREATE TABLE violating."BadWidgets" (
     id text PRIMARY KEY,
     tenant_id text,
     created_at text,
     payload_json json,
     is_ready text,
     status text,
     badwidget_id text
   )`,
  'CREATE INDEX "wrong_owner_index" ON violating."BadWidgets" (badwidget_id)',
  ...coreTablesSql('core_ok'),
  ...coreTablesSql('core_mutated', { 'users.email': 'integer' }),
];

let base = '';
let dataDir = '';
let socketDir = '';
let url = '';
let client: Client | undefined;
let started = false;

function schemaUrl(schema: string): string {
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-csearch_path=${schema}`);
  return scoped.toString();
}

pgSuite('inspectPg against a disposable local cluster', () => {
  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'af-verify-pg-'));
    dataDir = join(base, 'data');
    socketDir = join(base, 'socket');
    mkdirSync(socketDir);

    run(INITDB, ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--no-locale', '--encoding=UTF8', '--no-sync']);
    appendFileSync(
      join(dataDir, 'postgresql.conf'),
      ["listen_addresses = ''", `unix_socket_directories = '${socketDir}'`, 'fsync = off'].join('\n') + '\n',
    );
    run(PG_CTL, ['-D', dataDir, '-l', join(base, 'server.log'), '-w', '-t', '60', 'start']);
    started = true;

    url = `postgresql://postgres@${encodeURIComponent(socketDir)}/postgres`;
    client = new Client({ connectionString: url });
    await client.connect();
    for (const statement of FIXTURES) await client.query(statement);
  }, 120_000);

  afterAll(async () => {
    try {
      await client?.end();
    } finally {
      client = undefined;
      if (started) {
        run(PG_CTL, ['-D', dataDir, '-m', 'fast', '-w', '-t', '60', 'stop']);
        started = false;
      }
      if (base) rmSync(base, { recursive: true, force: true });
    }
  }, 120_000);

  it('reads structure only and reports a conforming table as clean', async () => {
    const tables = await inspectPg(schemaUrl('conforming'));
    expect(tables.map((t) => t.name)).toEqual(['widgets']);
    const widgets = tables[0]!;
    expect(widgets.columns.map((c) => [c.name, c.type])).toEqual([
      ['id', 'uuid'],
      ['tenant_id', 'text'],
      ['created_at', 'timestamptz'],
      ['updated_at', 'timestamptz'],
    ]);
    expect(widgets.columns[0]).toMatchObject({ primary: true, nullable: false, default: 'gen_random_uuid()' });
    expect(widgets.columns[1]).toMatchObject({ nullable: false, default: "'default'::text" });
    expect(widgets.indexes).toEqual([]);
    expect(widgets.foreignKeys).toEqual([]);
    expect(checkDatabase('pg', tables).findings).toEqual([]);
  });

  it('reports rules 1-7 for a table built wrong in SQL', async () => {
    const tables = await inspectPg(schemaUrl('violating'));
    const report = checkDatabase('pg', tables);
    const rules = [...new Set(report.findings.map((f) => f.rule))].sort();
    expect(rules).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(report.findings.every((f) => f.table === 'BadWidgets' && f.present && f.wanted)).toBe(true);
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: 1, column: '', present: 'BadWidgets', wanted: 'snake_case, plural' }),
        expect.objectContaining({ rule: 1, column: 'badwidget_id', present: 'wrong_owner_index' }),
        expect.objectContaining({ rule: 2, column: 'id', present: 'text' }),
        expect.objectContaining({ rule: 3, column: 'badwidget_id', present: 'no foreign key' }),
        expect.objectContaining({ rule: 4, column: 'created_at', present: 'text' }),
        expect.objectContaining({ rule: 5, column: 'tenant_id', present: 'nullable' }),
        expect.objectContaining({ rule: 5, column: 'tenant_id', present: '(none)' }),
        expect.objectContaining({ rule: 6, column: 'payload_json', present: 'json' }),
        expect.objectContaining({ rule: 7, column: 'is_ready', present: 'text' }),
        expect.objectContaining({ rule: 7, column: 'status', present: 'text without CHECK' }),
      ]),
    );
    expect(report.hints.join('\n')).toContain('BadWidgets: no updated_at');
  });

  it('compares core tables with the authoritative core shapes', async () => {
    const tables = await inspectPg(schemaUrl('core_ok'));
    expect(tables.map((t) => t.name).sort()).toEqual(Object.keys(CORE_TABLE_SHAPES).sort());
    const report = checkDatabase('pg', tables);
    expect(report.findings).toEqual([]);
    expect(report.notCompared).toEqual([]);
  });

  it('reports rule 8 for a core column whose type was mutated', async () => {
    const tables = await inspectPg(schemaUrl('core_mutated'));
    const finding = checkDatabase('pg', tables).findings.find(
      (f) => f.rule === 8 && f.table === 'users' && f.column === 'email',
    );
    expect(finding).toEqual({ rule: 8, table: 'users', column: 'email', present: 'int4', wanted: 'core type text' });
  });
});
