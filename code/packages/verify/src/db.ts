/**
* `--strict-db`: a database's structure follows the shared conventions.
*
* The metadata comes from a file only: `--db-url-file` names a file that holds
* the address of an empty database after the service's own migrations (or a
* copy of one); `--db-file` names a SQLite copy. The address never appears on
* the command line. Only structure is read — tables, columns, indexes, foreign
* keys and checks — never rows.
*
* Every finding names its rule, table, column, the present type and the wanted
* type. Core's own tables are compared with the shapes core exports; tables
* core does not describe are reported as "core table, not compared".
* Exceptions live in `af-verify.json` like alignment's: table, reason,
* approvedBy. A missing approvedBy is an error.
*/

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';

export interface DbColumn {
  name: string;
  /** Present type: PostgreSQL udt or SQLite declared type, lower case. */
  type: string;
  primary?: boolean;
  nullable?: boolean;
  /** Column default as the catalogue shows it, or null. */
  default?: string | null;
}
export interface DbIndex {
  name: string;
  columns: string[];
  unique: boolean;
}
export interface DbForeignKey {
  column: string;
  table: string;
  target: string;
}
export interface DbTable {
  name: string;
  columns: DbColumn[];
  indexes: DbIndex[];
  foreignKeys: DbForeignKey[];
  /** Check-constraint expressions. */
  checks: string[];
  /** True for SQLite FTS5 virtual and shadow tables created by core fullTextMigrations. */
  coreFulltext?: boolean;
}
export type DbBackend = 'pg' | 'sqlite';

export interface DbException {
  table: string;
  reason: string;
  approvedBy: string;
}
export interface DbFinding {
  rule: number;
  table: string;
  column: string;
  present: string;
  wanted: string;
}
export interface DbReport {
  findings: DbFinding[];
  hints: string[];
  /** Core tables found in the database but absent from core's shapes. */
  notCompared: string[];
  notChecked: string;
}

export const NOT_CHECKED = 'rules not checked here: 9, append-only tables, origin of ids.';

/** Core's owned names: the `af_` prefix and the tables core itself creates. */
const CORE_TABLES = new Set([
  'app_config',
  'users',
  'user_sessions',
  'api_keys',
  'audit_logs',
  'local_users',
  'mcp_client_servers',
  'mcp_client_server_choices',
  'af_agent_decisions',
  'af_events',
  'af_event_marks',
  'af_event_webhooks',
  'af_event_cursors',
  'af_event_webhook_deliveries',
  'af_idempotency',
  'ran_migrations',
  '_af_convert_meta',
  '_af_fulltext_meta',
]);
for (const table of [...CORE_TABLES]) {
  if (!table.startsWith('_af_') && table !== 'ran_migrations') CORE_TABLES.add(`${table}_before_core`);
}

const SNAKE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const DATE_SUFFIX = /_at$/;
const JSON_NAME = /(?:^|_)json(?:$|_)/;

function columnType(backend: DbBackend, type: string): string {
  const t = type.trim().toLowerCase();
  if (backend === 'sqlite') {
    if (['int', 'integer', 'bigint'].includes(t)) return 'integer';
    if (['bool', 'boolean'].includes(t)) return 'boolean';
    if (t === 'jsonb' || t === 'json') return 'jsonb';
    return t;
  }
  if (t === 'timestamptz' || t === 'timestamp with time zone') return 'timestamptz';
  if (t === 'int8') return 'bigint';
  if (['int4', 'int', 'integer'].includes(t)) return 'integer';
  if (t === 'bool') return 'boolean';
  return t;
}

type CoreShapes = Record<string, {
  base: Record<string, { pg: string; sqlite: string }>;
  extended: Record<string, { pg: string; sqlite: string }>;
}>;

/**
 * Compares one table with rules 1–8. Rule 9 is behavioural and not checked.
 */
let cachedShapes: CoreShapes | undefined;
function coreShapes(): CoreShapes {
  if (cachedShapes) return cachedShapes;
  const require = createRequire(import.meta.url);
  const contract = require('@agent-fabric/core/contract') as { CORE_TABLE_SHAPES?: CoreShapes };
  if (!contract.CORE_TABLE_SHAPES) throw new Error('core must export CORE_TABLE_SHAPES');
  return (cachedShapes = contract.CORE_TABLE_SHAPES);
}

/** The table a `<thing>_id` column names, judged by the last word of <thing>: `source_run_id` and `run_id` name `runs`. */
function namesTableHere(column: string, tableNames: readonly string[]): boolean {
  const word = column.replace(/_id$/, '').split('_').pop() ?? '';
  const plurals = [`${word}s`, `${word}es`, word.replace(/y$/, 'ies')];
  return tableNames.map((name) => name.toLowerCase()).some((name) => plurals.some((plural) => name === plural || name.endsWith(`_${plural}`)));
}

function missingReferences(table: DbTable): string[] {
  return table.columns
    .filter((c) => c.name.endsWith('_id') && c.name !== 'tenant_id' && !c.primary && !table.foreignKeys.some((fk) => fk.column === c.name))
    .map((c) => c.name);
}

/** PostgreSQL cuts names after 63 bytes; a longer wanted name can only keep its beginning and its ending. */
const MAX_NAME = 63;

function isCoreFulltextTable(backend: DbBackend, table: DbTable): boolean {
  return backend === 'sqlite' && Boolean(table.coreFulltext);
}

export function checkTable(
  backend: DbBackend,
  table: DbTable,
  shapes: CoreShapes,
  tableNames: readonly string[],
): DbFinding[] {
  const findings: DbFinding[] = [];
  const add = (rule: number, column: string, present: string, wanted: string): void => {
    findings.push({ rule, table: table.name, column, present, wanted });
  };
  const coreOwned = CORE_TABLES.has(table.name) || isCoreFulltextTable(backend, table);
  const coreTable = coreOwned || table.name.startsWith('af_');
  const shape = shapes?.[table.name];

  if (shape) {
    for (const [name, types] of Object.entries(shape.base)) {
      const column = table.columns.find((c) => c.name === name);
      const wanted = types[backend];
      if (!column) add(8, name, '(missing)', `core column ${wanted}`);
      else if (columnType(backend, column.type) !== columnType(backend, wanted)) {
        add(8, name, column.type, `core type ${wanted}`);
      }
    }
    for (const column of table.columns) {
      const wanted = shape.base[column.name] ?? shape.extended[column.name];
      if (!wanted) add(8, column.name, column.type, 'only core columns');
      else if (!shape.base[column.name] && columnType(backend, column.type) !== columnType(backend, wanted[backend])) {
        add(8, column.name, column.type, `core type ${wanted[backend]}`);
      }
    }
    return findings;
  }
  if (coreTable) {
    if (!coreOwned) add(8, '', table.name, 'af_ names reserved for core');
    return findings;
  }

  const byName = new Map(table.columns.map((c) => [c.name, c]));
  const plural = table.name.endsWith('s') || /(?:children|people|data)$/.test(table.name);
  if (!SNAKE.test(table.name) || !plural) add(1, '', table.name, 'snake_case, plural');
  for (const column of table.columns) {
    if (!SNAKE.test(column.name)) add(1, column.name, column.name, 'snake_case');
  }

  const primary = table.columns.filter((c) => c.primary);
  const id = byName.get('id');
  if (!primary.length) add(2, 'id', '(no primary key)', 'uuid primary key, or natural/composite primary key');
  if (id) {
    const type = columnType(backend, id.type);
    if (!id.primary) add(2, 'id', 'not primary', 'PRIMARY KEY');
    if (backend === 'sqlite' ? type !== 'text' : !['uuid', 'bigint'].includes(type)) {
      add(2, 'id', id.type, 'uuid, or put the outside value into its own column');
    } else if (backend === 'pg' && type === 'uuid' && !/^gen_random_uuid\(\)$/.test(id.default ?? '')) {
      add(2, 'id', id.default ?? '(none)', 'DEFAULT gen_random_uuid()');
    } else if (backend === 'pg' && type === 'bigint' && id.default !== 'identity') {
      add(2, 'id', id.default ?? '(none)', 'bigint identity');
    }
  }
  for (const name of missingReferences(table)) {
    // One that names no table of this database is a hint (checkDatabase).
    if (namesTableHere(name, tableNames)) add(3, name, 'no foreign key', 'foreign key to the id it names');
  }
  for (const fk of table.foreignKeys) {
    if (!fk.column.endsWith('_id')) add(3, fk.column, fk.column, 'name <thing>_id');
  }

  for (const column of table.columns) {
    const type = columnType(backend, column.type);
    const dateType = backend === 'pg' ? 'timestamptz' : 'integer';
    if (DATE_SUFFIX.test(column.name) && type !== dateType) add(4, column.name, column.type, dateType);
    if (/^(?:date|timestamp|timestamptz)$/.test(type) && !DATE_SUFFIX.test(column.name)) add(4, column.name, column.type, `${dateType}, name ends in _at`);
  }
  const createdAt = byName.get('created_at');
  if (!createdAt) add(4, 'created_at', '(missing)', backend === 'pg' ? 'timestamptz' : 'integer milliseconds');

  const tenant = byName.get('tenant_id');
  if (!tenant) add(5, 'tenant_id', '(missing)', "text NOT NULL DEFAULT 'default'");
  else {
    if (columnType(backend, tenant.type) !== 'text') add(5, 'tenant_id', tenant.type, 'text');
    if (tenant.nullable !== false) add(5, 'tenant_id', 'nullable', 'NOT NULL');
    if (!/^\(?\s*'default'\s*(?:::text)?\s*\)?$/.test(tenant.default ?? '')) add(5, 'tenant_id', tenant.default ?? '(none)', "DEFAULT 'default'");
  }

  for (const column of table.columns) {
    const type = columnType(backend, column.type);
    if (JSON_NAME.test(column.name)) add(6, column.name, column.type, backend === 'pg' ? 'jsonb without _json in the name' : 'text without _json in the name');
    if ((backend === 'pg' && type === 'json') || (backend === 'sqlite' && type === 'jsonb')) {
      add(6, column.name, column.type, backend === 'pg' ? 'jsonb' : 'text');
    }
    if (column.name.startsWith('encrypted_') && type !== 'text') add(6, column.name, column.type, 'text');
  }

  for (const column of table.columns) {
    const type = columnType(backend, column.type);
    if (/^(?:is|has)_/.test(column.name) && type !== 'boolean' && type !== 'integer') {
      add(7, column.name, column.type, 'boolean or integer 0/1');
    }
    if (type === 'boolean' && !/^(?:is|has)_/.test(column.name) && backend === 'pg') {
      add(7, column.name, column.type, 'is_ or has_ name');
    }
    if (type === 'integer' && /^(?:is|has)_/.test(column.name)) {
      const checked = table.checks.some((c) => c.toLowerCase().includes(column.name.toLowerCase()) && /(?:in\s*\(\s*0\s*,\s*1\s*\)|ANY\s*\(ARRAY\[0,\s*1\])/i.test(c));
      if (!checked) add(7, column.name, 'integer', 'CHECK (0, 1)');
    }
  }
  const status = byName.get('status');
  if (status) {
    const checked = table.checks.some((c) => /\bstatus\b/i.test(c) && /(?:\bin\s*\(|=\s*ANY\s*\(ARRAY\[)/i.test(c));
    if (columnType(backend, status.type) !== 'text') add(7, 'status', status.type, 'text');
    else if (!checked) add(7, 'status', 'text without CHECK', "text CHECK (status IN ('...'))");
  }

  for (const index of table.indexes) {
    const want = index.unique ? `${table.name}_${index.columns.join('_')}_key` : `${table.name}_${index.columns.join('_')}_idx`;
    const cut = want.length > MAX_NAME && index.name.length <= MAX_NAME
      && index.name.startsWith(`${table.name}_`) && index.name.endsWith(index.unique ? '_key' : '_idx');
    if (index.name !== want && !cut) add(1, index.columns.join(','), index.name, want.length > MAX_NAME ? `${table.name}_<shortened>${index.unique ? '_key' : '_idx'} (at most ${MAX_NAME} characters)` : want);
  }

  return findings;
}

export function checkDatabase(
  backend: DbBackend,
  tables: readonly DbTable[],
  exceptions: readonly DbException[] = [],
  shapes: CoreShapes = coreShapes(),
): DbReport {
  const excepted = new Map<string, DbException>();
  for (const exception of exceptions) {
    if (!exception || typeof exception !== 'object' ||
      ![exception.table, exception.reason, exception.approvedBy].every((value) => typeof value === 'string' && value.trim().length > 0)) {
      throw new Error('every db exception needs a table, a reason and approvedBy (the operator approves it)');
    }
    if (excepted.has(exception.table)) throw new Error('duplicate db exception table');
    excepted.set(exception.table, exception);
  }
  const findings: DbFinding[] = [];
  const hints: string[] = [];
  const notCompared: string[] = [];
  const tableNames = tables.map((t) => t.name);
  for (const table of [...tables].sort((a, b) => a.name.localeCompare(b.name))) {
    if (excepted.has(table.name)) continue;
    const coreOwned = CORE_TABLES.has(table.name) || isCoreFulltextTable(backend, table);
    const tableFindings = checkTable(backend, table, shapes, tableNames);
    if (!coreOwned) {
      for (const fk of table.foreignKeys) {
        const source = table.columns.find((c) => c.name === fk.column);
        const target = tables.find((t) => t.name === fk.table)?.columns.find((c) => c.name === fk.target);
        if (source && target && columnType(backend, source.type) !== columnType(backend, target.type)) {
          tableFindings.push({ rule: 3, table: table.name, column: source.name, present: source.type, wanted: `${fk.table}.${fk.target}: ${target.type}` });
        }
      }
    }
    findings.push(...tableFindings);
    if (coreOwned && !shapes?.[table.name]) notCompared.push(table.name);
    const updated = table.columns.some((c) => c.name === 'updated_at');
    if (!updated && !coreOwned && !table.name.startsWith('af_')) {
      hints.push(`${table.name}: no updated_at; add it where rows change`);
    }
    if (!coreOwned && !table.name.startsWith('af_')) {
      for (const name of missingReferences(table)) {
        if (!namesTableHere(name, tableNames)) hints.push(`${table.name}.${name}: names no table of this database; add a foreign key if it does`);
      }
    }
  }
  return { findings, hints, notCompared, notChecked: NOT_CHECKED };
}

/** The expression of every `CHECK (...)` in a table's SQL; parentheses in single quotes do not count. */
function sqliteChecks(sql: string): string[] {
  const checks: string[] = [];
  const opening = /CHECK\s*\(/gi;
  while (opening.exec(sql)) {
    const start = opening.lastIndex;
    let depth = 1;
    let quoted = false;
    for (let i = start; i < sql.length; i++) {
      if (sql[i] === "'") quoted = !quoted;
      else if (quoted) continue;
      else if (sql[i] === '(') depth++;
      else if (sql[i] === ')' && --depth === 0) {
        checks.push(sql.slice(start, i));
        opening.lastIndex = i + 1;
        break;
      }
    }
  }
  return checks;
}

const FTS5_VIRTUAL_TABLE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\s*\(/i;
const FTS5_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'] as const;

function coreSqliteFulltextNames(
  db: import('better-sqlite3').Database,
  tableSqlByName: ReadonlyMap<string, string | null>,
): Set<string> {
  const result = new Set<string>();
  if (!tableSqlByName.has('_af_fulltext_meta')) return result;
  const hasTableName = db
    .prepare("SELECT 1 FROM pragma_table_info('_af_fulltext_meta') WHERE name = 'table_name'")
    .get();
  if (!hasTableName) return result;
  const rows = db.prepare<[], { table_name: string }>('SELECT table_name FROM _af_fulltext_meta').all();
  for (const { table_name } of rows) {
    const ftsName = `${table_name}_fts`;
    const sql = tableSqlByName.get(ftsName);
    if (!sql || !FTS5_VIRTUAL_TABLE.test(sql)) continue;
    result.add(ftsName);
    for (const suffix of FTS5_SHADOW_SUFFIXES) {
      result.add(`${ftsName}${suffix}`);
    }
  }
  return result;
}

/** Reads SQLite structure only, from a copy. Rows are never read. */
export function inspectSqlite(file: string): DbTable[] {
  const require = createRequire(import.meta.url);
  const Database = require('better-sqlite3') as typeof import('better-sqlite3');
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const tableRows = db
      .prepare<[], { name: string; sql: string | null }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    const tableSqlByName = new Map(tableRows.map((row) => [row.name, row.sql]));
    const coreFulltext = coreSqliteFulltextNames(db, tableSqlByName);
    return tableRows.map(({ name, sql }) => {
      const columns = db.prepare<[string], { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>('SELECT * FROM pragma_table_info(?)').all(name);
      const indexes = db.prepare<[string], { name: string; unique: number; origin: string }>('SELECT * FROM pragma_index_list(?)').all(name).flatMap((index) => {
        if (index.origin !== 'c' || index.name.startsWith('sqlite_autoindex_')) return [];
        const cols = db.prepare<[string], { name: string | null }>('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name).map((c) => c.name);
        if (!cols.every((c): c is string => c !== null)) return []; // an index on an expression has no columns to name
        return [{ name: index.name, columns: cols, unique: index.unique === 1 }];
      });
      const fks = db.prepare<[string], { from: string; table: string; to: string }>('SELECT * FROM pragma_foreign_key_list(?)').all(name).map((fk) => ({ column: fk.from, table: fk.table, target: fk.to }));
      const checks = sqliteChecks(sql ?? '');
      return {
        name,
        columns: columns.map((c) => ({ name: c.name, type: c.type.toLowerCase(), primary: c.pk > 0, nullable: c.notnull === 0, default: c.dflt_value })),
        indexes: indexes.filter((i) => i.columns.length > 0),
        foreignKeys: fks,
        checks,
        ...(coreFulltext.has(name) ? { coreFulltext: true } : {}),
      };
    });
  } finally {
    db.close();
  }
}

export async function inspectPg(url: string): Promise<DbTable[]> {
  const require = createRequire(import.meta.url);
  const { Client } = require('pg') as typeof import('pg');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10000, statement_timeout: 10000 });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await client.query('BEGIN READ ONLY');
    const tables = await client.query<{ table_name: string; table_schema: string; oid: number }>(
      `SELECT t.table_name, t.table_schema, c.oid FROM information_schema.tables t
       JOIN pg_namespace n ON n.nspname = t.table_schema
       JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = t.table_name
       WHERE t.table_schema = current_schema() AND t.table_type = 'BASE TABLE' ORDER BY t.table_name`,
    );
    const result: DbTable[] = [];
    for (const { table_name, table_schema, oid } of tables.rows) {
      const columns = await client.query<{ column_name: string; udt_name: string; is_nullable: string; column_default: string | null; is_identity: string }>(
        'SELECT column_name, udt_name, is_nullable, column_default, is_identity FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position',
        [table_schema, table_name],
      );
      const pk = await client.query<{ column_name: string }>(
        `SELECT a.attname AS column_name FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
         WHERE i.indrelid = $1 AND i.indisprimary`,
        [oid],
      );
      const primary = new Set(pk.rows.map((r) => r.column_name));
      const indexes = await client.query<{ name: string; columns: string[]; unique: boolean }>(
        `SELECT idx.relname AS name, i.indisunique AS "unique",
                array_agg(a.attname::text ORDER BY k.position) AS columns
         FROM pg_index i
         JOIN pg_class idx ON idx.oid = i.indexrelid
         CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, position)
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
         WHERE i.indrelid = $1 AND NOT i.indisprimary
           AND i.indexprs IS NULL AND k.position <= i.indnkeyatts
         GROUP BY idx.relname, i.indisunique ORDER BY idx.relname`,
        [oid],
      );
      const fks = await client.query<{ column_name: string; target: string; target_column: string }>(
        `SELECT source.attname AS column_name, target.relname AS target, dest.attname AS target_column
         FROM pg_constraint c
         JOIN pg_class target ON target.oid = c.confrelid
         CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(source_num, target_num, position)
         JOIN pg_attribute source ON source.attrelid = c.conrelid AND source.attnum = k.source_num
         JOIN pg_attribute dest ON dest.attrelid = c.confrelid AND dest.attnum = k.target_num
         WHERE c.conrelid = $1 AND c.contype = 'f' ORDER BY c.oid, k.position`,
        [oid],
      );
      const checksRes = await client.query<{ check_clause: string }>(
        `SELECT pg_get_constraintdef(c.oid) AS check_clause FROM pg_constraint c
         WHERE c.conrelid = $1 AND c.contype = 'c' ORDER BY c.oid`,
        [oid],
      );
      result.push({
        name: table_name,
        columns: columns.rows.map((c) => ({
          name: c.column_name,
          type: c.udt_name,
          primary: primary.has(c.column_name),
          nullable: c.is_nullable === 'YES',
          default: c.is_identity === 'YES' ? 'identity' : c.column_default,
        })),
        indexes: indexes.rows,
        foreignKeys: fks.rows.map((f) => ({ column: f.column_name, table: f.target, target: f.target_column })),
        checks: checksRes.rows.map((c) => c.check_clause.replace(/^CHECK\s*\(/i, '').replace(/\)$/, '')),
      });
    }
    return result;
  } finally {
    try {
      if (connected) await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  }
}

export interface DbOptions {
  dbFile?: string;
  dbUrlFile?: string;
}

function readExceptions(dir: string): DbException[] {
  const file = join(dir, 'af-verify.json');
  if (!existsSync(file)) return [];
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('af-verify.json must be an object');
  if (!('db' in parsed)) return [];
  const db = parsed.db;
  if (!db || typeof db !== 'object' || Array.isArray(db) || Object.keys(db).some((key) => key !== 'exceptions')) throw new Error('db must contain only exceptions');
  const exceptions = 'exceptions' in db ? db.exceptions : [];
  if (!Array.isArray(exceptions)) throw new Error('db.exceptions must be a list');
  checkDatabase('sqlite', [], exceptions);
  return exceptions as DbException[];
}

function format(report: DbReport): string {
  const lines = report.findings.map((f) => `rule ${f.rule}: ${f.table}${f.column ? `.${f.column}` : ''}: present ${f.present}; wanted ${f.wanted}`);
  lines.push(...report.hints.map((h) => `hint: ${h}`));
  lines.push(...report.notCompared.map((t) => `core table, not compared: ${t}`));
  lines.push(report.notChecked);
  return lines.join('\n');
}

export function dbCheck(dir: string, options: DbOptions): CheckFn {
  return async () => {
    const started = Date.now();
    const finish = (ok: boolean, output: string, detail?: string): CheckResult => ({ name: 'db', ok, detail, output, durationMs: Date.now() - started });
    let tables: DbTable[];
    let backend: DbBackend;
    try {
      if (Boolean(options.dbUrlFile) === Boolean(options.dbFile)) return finish(false, '', 'db requires exactly one file source');
      const exceptions = readExceptions(dir);
      if (options.dbUrlFile) {
        const url = readFileSync(options.dbUrlFile, 'utf8').trim();
        tables = await inspectPg(url);
        backend = 'pg';
      } else if (options.dbFile) {
        tables = inspectSqlite(options.dbFile);
        backend = 'sqlite';
      } else {
        return finish(false, '', 'strict-db requires --db-url-file <file> or --db-file <file>');
      }
      const report = checkDatabase(backend, tables, exceptions);
      const output = format(report);
      if (report.findings.length > 0) return finish(false, output, `${report.findings.length} finding${report.findings.length === 1 ? '' : 's'}`);
      return finish(true, output);
    } catch (error) {
      return finish(false, 'af-verify: strict-db could not read structure or configuration; connection details withheld');
    }
  };
}
