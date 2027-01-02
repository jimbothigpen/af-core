import { is, SQL } from 'drizzle-orm';
import { getTableConfig as pgGetTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { getTableConfig as sqliteGetTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { DbClient, PgDbClient, SqliteDbClient } from './client.js';

export interface DeclaredTable {
  readonly pg: PgTable;
  readonly sqlite: SQLiteTable;
}

export interface DeclaredTableCheckResult {
  table: string;
  exists: boolean;
  matches: boolean;
  differences: string[];
}

type DefaultSpec =
  | { kind: 'none' }
  | { kind: 'expr' }
  | { kind: 'literal'; value: unknown };

interface ColumnSnapshot {
  name: string;
  type: string;
  notNull: boolean;
  defaultSpec: DefaultSpec;
}

interface IndexSnapshot {
  name: string | null;
  unique: boolean;
  columns: string[];
  partial: boolean;
}

interface ForeignKeySnapshot {
  columns: string[];
  targetTable: string;
  targetColumns: string[];
  onDelete: string;
  onUpdate: string;
}

interface TableSnapshot {
  columns: Map<string, ColumnSnapshot>;
  primaryKey: string[];
  indexes: IndexSnapshot[];
  foreignKeys: ForeignKeySnapshot[];
  checks: Set<string>;
}

function normalizePgTypeName(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (s.endsWith('[]')) {
    return `${normalizePgTypeName(s.slice(0, -2))}[]`;
  }
  switch (s) {
    case 'int':
    case 'int4':
    case 'serial':
      return 'integer';
    case 'int8':
    case 'bigserial':
      return 'bigint';
    case 'int2':
    case 'smallserial':
      return 'smallint';
    case 'float4':
      return 'real';
    case 'float8':
      return 'double precision';
    case 'bool':
      return 'boolean';
    case 'timestamptz':
      return 'timestamp with time zone';
    case 'timestamp':
      return 'timestamp without time zone';
    case 'varchar':
      return 'character varying';
    default:
      if (s.startsWith('varchar(')) {
        return `character varying${s.slice('varchar'.length)}`;
      }
      return s;
  }
}

/**
 * SQLite's documented type affinity rules (https://www.sqlite.org/datatype3.html).
 */
function normalizeSqliteAffinity(rawType: string): string {
  const upper = rawType.trim().toUpperCase();
  if (!upper || upper.includes('BLOB')) return 'blob';
  if (upper.includes('INT')) return 'integer';
  if (upper.includes('CHAR') || upper.includes('CLOB') || upper.includes('TEXT')) return 'text';
  if (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) return 'real';
  return 'numeric';
}

function normalizeAction(action: string | undefined | null): string {
  return (action ?? 'no action').trim().toLowerCase();
}

function pgFkActionFromCode(code: string): string {
  switch (code) {
    case 'c':
      return 'cascade';
    case 'r':
      return 'restrict';
    case 'n':
      return 'set null';
    case 'd':
      return 'set default';
    case 'a':
    default:
      return 'no action';
  }
}

function unquoteSqlString(quoted: string): string {
  return quoted.slice(1, -1).replace(/''/g, "'");
}

function parsePgDefault(raw: string | null, normalizedType: string): DefaultSpec {
  if (raw === null) return { kind: 'none' };
  let trimmed = raw.trim();
  if (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(1, -1).trim();
    if (/^-?\d+(?:\.\d+)?$/.test(inner)) {
      trimmed = inner;
    }
  }
  const strMatch = /^('(?:[^']|'')*')(?:::[a-zA-Z0-9_.\s[\]"]+)*$/.exec(trimmed);
  if (strMatch) {
    const unquoted = unquoteSqlString(strMatch[1]!);
    // The empty array. Other array literals stay as text.
    if (normalizedType.endsWith('[]') && unquoted === '{}') return { kind: 'literal', value: [] };
    if (normalizedType === 'jsonb' || normalizedType === 'json') {
      try {
        return { kind: 'literal', value: JSON.parse(unquoted) };
      } catch {
        return { kind: 'literal', value: unquoted };
      }
    }
    if (
      normalizedType === 'timestamp with time zone' ||
      normalizedType === 'timestamp without time zone'
    ) {
      const ms = Date.parse(unquoted);
      if (!Number.isNaN(ms)) {
        return { kind: 'literal', value: new Date(ms) };
      }
    }
    return { kind: 'literal', value: unquoted };
  }
  const boolMatch = /^(true|false)(?:::[a-zA-Z0-9_.\s]+)?$/i.exec(trimmed);
  if (boolMatch) {
    return { kind: 'literal', value: boolMatch[1]!.toLowerCase() === 'true' };
  }
  const numMatch = /^(-?\d+(?:\.\d+)?)(?:::[a-zA-Z0-9_.\s]+)?$/.exec(trimmed);
  if (numMatch) {
    return { kind: 'literal', value: Number(numMatch[1]) };
  }
  return { kind: 'expr' };
}

function parseSqliteDefault(raw: string | null): DefaultSpec {
  if (raw === null) return { kind: 'none' };
  const trimmed = raw.trim();
  if (/^'(?:[^']|'')*'$/.test(trimmed)) {
    return { kind: 'literal', value: unquoteSqlString(trimmed) };
  }
  if (/^(true|false)$/i.test(trimmed)) {
    return { kind: 'literal', value: trimmed.toLowerCase() === 'true' };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return { kind: 'literal', value: Number(trimmed) };
  }
  return { kind: 'expr' };
}

function declaredDefaultSpec(value: unknown): DefaultSpec {
  if (value === undefined) return { kind: 'none' };
  if (is(value, SQL)) return { kind: 'expr' };
  return { kind: 'literal', value };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (k) =>
      Object.prototype.hasOwnProperty.call(b, k) &&
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

function literalsEqual(declared: unknown, actual: unknown): boolean {
  if (declared instanceof Date) {
    if (actual instanceof Date) return declared.getTime() === actual.getTime();
    if (typeof actual === 'number') return declared.getTime() === actual;
    if (typeof actual === 'string') {
      const ms = Date.parse(actual);
      return !Number.isNaN(ms) && declared.getTime() === ms;
    }
    return false;
  }
  if (typeof declared === 'boolean') {
    if (typeof actual === 'boolean') return declared === actual;
    if (typeof actual === 'number') return (declared && actual === 1) || (!declared && actual === 0);
    return false;
  }
  if (typeof declared === 'object' && declared !== null) {
    if (typeof actual === 'string') {
      try {
        return deepEqual(declared, JSON.parse(actual));
      } catch {
        return false;
      }
    }
    return deepEqual(declared, actual);
  }
  return Object.is(declared, actual);
}

function buildDeclaredSnapshot(
  backend: 'postgres' | 'sqlite',
  declared: DeclaredTable,
): { table: string; schema: string | undefined; snapshot: TableSnapshot } {
  if (backend === 'postgres') {
    const cfg = pgGetTableConfig(declared.pg);
    const columns = new Map<string, ColumnSnapshot>();
    const pkCols: string[] = [];
    const indexes: IndexSnapshot[] = [];

    for (const col of cfg.columns) {
      columns.set(col.name, {
        name: col.name,
        type: normalizePgTypeName(col.getSQLType()),
        notNull: col.notNull,
        // A serial column's sequence default is part of its type.
        defaultSpec: /serial/i.test(col.getSQLType())
          ? { kind: 'expr' }
          : declaredDefaultSpec(col.default),
      });
      if (col.primary) pkCols.push(col.name);
      if (col.isUnique && col.uniqueName) {
        indexes.push({
          name: col.uniqueName,
          unique: true,
          columns: [col.name],
          partial: false,
        });
      }
    }

    const primaryKey =
      cfg.primaryKeys.length > 0 ? cfg.primaryKeys[0]!.columns.map((c) => c.name) : pkCols;

    for (const u of cfg.uniqueConstraints) {
      indexes.push({
        name: u.getName() ?? null,
        unique: true,
        columns: u.columns.map((c) => c.name),
        partial: false,
      });
    }
    for (const idx of cfg.indexes) {
      indexes.push({
        name: idx.config.name ?? null,
        unique: Boolean(idx.config.unique),
        columns: idx.config.columns.map((c) => ('name' in c && typeof c.name === 'string' ? c.name : '(expr)')),
        partial: Boolean(idx.config.where),
      });
    }

    const foreignKeys: ForeignKeySnapshot[] = cfg.foreignKeys.map((fk) => {
      const ref = fk.reference();
      return {
        columns: ref.columns.map((c) => c.name),
        targetTable: pgGetTableConfig(ref.foreignTable).name,
        targetColumns: ref.foreignColumns.map((c) => c.name),
        onDelete: normalizeAction(fk.onDelete),
        onUpdate: normalizeAction(fk.onUpdate),
      };
    });

    const checks = new Set(cfg.checks.map((c) => c.name));

    return {
      table: cfg.name,
      schema: cfg.schema,
      snapshot: { columns, primaryKey, indexes, foreignKeys, checks },
    };
  }

  const cfg = sqliteGetTableConfig(declared.sqlite);
  const columns = new Map<string, ColumnSnapshot>();
  const pkCols: string[] = [];
  const indexes: IndexSnapshot[] = [];

  for (const col of cfg.columns) {
    columns.set(col.name, {
      name: col.name,
      type: normalizeSqliteAffinity(col.getSQLType()),
      notNull: col.notNull,
      defaultSpec: declaredDefaultSpec(col.default),
    });
    if (col.primary) pkCols.push(col.name);
    if (col.isUnique && col.uniqueName) {
      indexes.push({
        name: col.uniqueName,
        unique: true,
        columns: [col.name],
        partial: false,
      });
    }
  }

  const primaryKey =
    cfg.primaryKeys.length > 0 ? cfg.primaryKeys[0]!.columns.map((c) => c.name) : pkCols;

  for (const u of cfg.uniqueConstraints) {
    indexes.push({
      name: u.getName() ?? null,
      unique: true,
      columns: u.columns.map((c) => c.name),
      partial: false,
    });
  }
  for (const idx of cfg.indexes) {
    indexes.push({
      name: idx.config.name ?? null,
      unique: Boolean(idx.config.unique),
      columns: idx.config.columns.map((c) => ('name' in c && typeof c.name === 'string' ? c.name : '(expr)')),
      partial: Boolean(idx.config.where),
    });
  }

  const foreignKeys: ForeignKeySnapshot[] = cfg.foreignKeys.map((fk) => {
    const ref = fk.reference();
    return {
      columns: ref.columns.map((c) => c.name),
      targetTable: sqliteGetTableConfig(ref.foreignTable).name,
      targetColumns: ref.foreignColumns.map((c) => c.name),
      onDelete: normalizeAction(fk.onDelete),
      onUpdate: normalizeAction(fk.onUpdate),
    };
  });

  const checks = new Set(cfg.checks.map((c) => c.name));

  return {
    table: cfg.name,
    schema: undefined,
    snapshot: { columns, primaryKey, indexes, foreignKeys, checks },
  };
}

function compareSnapshots(
  backend: 'postgres' | 'sqlite',
  declared: TableSnapshot,
  actual: TableSnapshot,
): string[] {
  const differences: string[] = [];
  const declaredPkSet = new Set(declared.primaryKey);

  for (const [name, dCol] of declared.columns) {
    const aCol = actual.columns.get(name);
    if (!aCol) {
      differences.push(`missing column "${name}" (expected ${dCol.type})`);
      continue;
    }
    if (aCol.type !== dCol.type) {
      differences.push(`column "${name}" has type ${aCol.type}, expected ${dCol.type}`);
    }
    if (!(backend === 'sqlite' && declaredPkSet.has(name)) && aCol.notNull !== dCol.notNull) {
      differences.push(
        `column "${name}" is ${aCol.notNull ? 'NOT NULL' : 'nullable'}, expected ${dCol.notNull ? 'NOT NULL' : 'nullable'}`,
      );
    }
    if (dCol.defaultSpec.kind === 'none' && aCol.defaultSpec.kind !== 'none') {
      differences.push(`column "${name}" has unexpected SQL default`);
    } else if (dCol.defaultSpec.kind !== 'none' && aCol.defaultSpec.kind === 'none') {
      differences.push(`column "${name}" is missing expected SQL default`);
    } else if (dCol.defaultSpec.kind === 'literal') {
      if (aCol.defaultSpec.kind === 'expr') {
        differences.push(
          `column "${name}" has non-literal SQL default, expected ${JSON.stringify(dCol.defaultSpec.value)}`,
        );
      } else if (
        aCol.defaultSpec.kind === 'literal' &&
        !literalsEqual(dCol.defaultSpec.value, aCol.defaultSpec.value)
      ) {
        differences.push(
          `column "${name}" has default ${JSON.stringify(aCol.defaultSpec.value)}, expected ${JSON.stringify(dCol.defaultSpec.value)}`,
        );
      }
    }
  }

  for (const [name, aCol] of actual.columns) {
    if (!declared.columns.has(name)) {
      differences.push(`unexpected column "${name}" (${aCol.type})`);
    }
  }

  if (declared.primaryKey.join(',') !== actual.primaryKey.join(',')) {
    differences.push(
      `primary key columns [${actual.primaryKey.join(', ')}] do not match expected [${declared.primaryKey.join(', ')}]`,
    );
  }

  // Indexes and unique constraints
  const remainingDeclaredIdx = [...declared.indexes];
  const unmatchedActualIdx: IndexSnapshot[] = [];

  for (const aIdx of actual.indexes) {
    if (aIdx.name !== null) {
      const matchPos = remainingDeclaredIdx.findIndex((d) => d.name === aIdx.name);
      if (matchPos !== -1) {
        const dIdx = remainingDeclaredIdx.splice(matchPos, 1)[0]!;
        if (aIdx.unique !== dIdx.unique) {
          differences.push(
            `index "${aIdx.name}" has unique=${aIdx.unique}, expected unique=${dIdx.unique}`,
          );
        }
        if (aIdx.columns.join(',') !== dIdx.columns.join(',')) {
          differences.push(
            `index "${aIdx.name}" has columns [${aIdx.columns.join(', ')}], expected [${dIdx.columns.join(', ')}]`,
          );
        }
        if (aIdx.partial !== dIdx.partial) {
          differences.push(
            `index "${aIdx.name}" has partial=${aIdx.partial}, expected partial=${dIdx.partial}`,
          );
        }
      } else {
        unmatchedActualIdx.push(aIdx);
      }
    } else {
      unmatchedActualIdx.push(aIdx);
    }
  }

  // SQLite autoindexes (name === null) match by (unique: true, columns, partial: false)
  const stillUnmatchedActualIdx: IndexSnapshot[] = [];
  for (const aIdx of unmatchedActualIdx) {
    if (aIdx.name === null) {
      const matchPos = remainingDeclaredIdx.findIndex(
        (d) =>
          d.unique === aIdx.unique &&
          d.partial === aIdx.partial &&
          d.columns.join(',') === aIdx.columns.join(','),
      );
      if (matchPos !== -1) {
        remainingDeclaredIdx.splice(matchPos, 1);
        continue;
      }
    }
    stillUnmatchedActualIdx.push(aIdx);
  }

  for (const dIdx of remainingDeclaredIdx) {
    differences.push(
      `missing index or unique constraint "${dIdx.name ?? '(unnamed)'}" (${dIdx.unique ? 'unique ' : ''}[${dIdx.columns.join(', ')}])`,
    );
  }
  for (const aIdx of stillUnmatchedActualIdx) {
    differences.push(
      `unexpected index or unique constraint "${aIdx.name ?? '(auto)'}" (${aIdx.unique ? 'unique ' : ''}[${aIdx.columns.join(', ')}])`,
    );
  }

  // Foreign keys
  const fkSig = (fk: ForeignKeySnapshot) =>
    `${fk.columns.join(',')}->${fk.targetTable}(${fk.targetColumns.join(',')})`;
  const remainingDeclaredFk = [...declared.foreignKeys];
  for (const aFk of actual.foreignKeys) {
    const sig = fkSig(aFk);
    const matchPos = remainingDeclaredFk.findIndex((d) => fkSig(d) === sig);
    if (matchPos === -1) {
      differences.push(`unexpected foreign key on ${sig}`);
    } else {
      const dFk = remainingDeclaredFk.splice(matchPos, 1)[0]!;
      if (aFk.onDelete !== dFk.onDelete || aFk.onUpdate !== dFk.onUpdate) {
        differences.push(
          `foreign key on ${sig} has onDelete=${aFk.onDelete}, onUpdate=${aFk.onUpdate}, expected onDelete=${dFk.onDelete}, onUpdate=${dFk.onUpdate}`,
        );
      }
    }
  }
  for (const dFk of remainingDeclaredFk) {
    differences.push(`missing foreign key on ${fkSig(dFk)}`);
  }

  // Checks (by name)
  for (const name of declared.checks) {
    if (!actual.checks.has(name)) {
      differences.push(`missing check constraint "${name}"`);
    }
  }
  for (const name of actual.checks) {
    if (!declared.checks.has(name)) {
      differences.push(`unexpected check constraint "${name}"`);
    }
  }

  return differences;
}

async function readPgSnapshot(
  client: PgDbClient,
  table: string,
  schema: string | undefined,
): Promise<TableSnapshot | null> {
  const relRes = await client.pool.query<{ oid: number }>(
    `SELECT c.oid::int AS oid
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = COALESCE($1, current_schema())
       AND c.relname = $2
       AND c.relkind IN ('r', 'p')`,
    [schema ?? null, table],
  );
  if (relRes.rows.length === 0) return null;
  const oid = relRes.rows[0]!.oid;

  const colRes = await client.pool.query<{
    attnum: number;
    attname: string;
    attnotnull: boolean;
    type_name: string;
    default_expr: string | null;
  }>(
    `SELECT
       a.attnum::int AS attnum,
       a.attname,
       a.attnotnull,
       pg_catalog.format_type(a.atttypid, a.atttypmod) AS type_name,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expr
     FROM pg_catalog.pg_attribute a
     LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [oid],
  );

  const columns = new Map<string, ColumnSnapshot>();
  const attnumToName = new Map<number, string>();
  for (const row of colRes.rows) {
    const type = normalizePgTypeName(row.type_name);
    attnumToName.set(row.attnum, row.attname);
    columns.set(row.attname, {
      name: row.attname,
      type,
      notNull: row.attnotnull,
      defaultSpec: parsePgDefault(row.default_expr, type),
    });
  }

  const idxRes = await client.pool.query<{
    name: string;
    indisunique: boolean;
    indisprimary: boolean;
    indkey: string;
    is_partial: boolean;
  }>(
    `SELECT
       ic.relname AS name,
       i.indisunique,
       i.indisprimary,
       i.indkey::text AS indkey,
       (i.indpred IS NOT NULL) AS is_partial
     FROM pg_catalog.pg_index i
     JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
     WHERE i.indrelid = $1`,
    [oid],
  );

  let primaryKey: string[] = [];
  const indexes: IndexSnapshot[] = [];
  for (const row of idxRes.rows) {
    const cols = row.indkey
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((numStr) => {
        const num = Number(numStr);
        return num === 0 ? '(expr)' : (attnumToName.get(num) ?? `(attnum:${num})`);
      });
    if (row.indisprimary) {
      primaryKey = cols;
    } else {
      indexes.push({
        name: row.name,
        unique: row.indisunique,
        columns: cols,
        partial: row.is_partial,
      });
    }
  }

  const conRes = await client.pool.query<{
    conname: string;
    contype: string;
    conkey: number[] | null;
    target_table: string | null;
    confkey: number[] | null;
    confdeltype: string;
    confupdtype: string;
    target_cols: string[] | null;
  }>(
    `SELECT
       c.conname,
       c.contype::text AS contype,
       c.conkey::int[] AS conkey,
       ft.relname AS target_table,
       c.confkey::int[] AS confkey,
       c.confdeltype::text AS confdeltype,
       c.confupdtype::text AS confupdtype,
       CASE WHEN c.contype = 'f' THEN (
         SELECT ARRAY(
           SELECT fa.attname::text
           FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_catalog.pg_attribute fa ON fa.attrelid = c.confrelid AND fa.attnum = k.attnum
           ORDER BY k.ord
         )
       ) ELSE NULL END AS target_cols
     FROM pg_catalog.pg_constraint c
     LEFT JOIN pg_catalog.pg_class ft ON ft.oid = c.confrelid
     WHERE c.conrelid = $1 AND c.contype IN ('f', 'c')`,
    [oid],
  );

  const foreignKeys: ForeignKeySnapshot[] = [];
  const checks = new Set<string>();
  for (const row of conRes.rows) {
    if (row.contype === 'c') {
      checks.add(row.conname);
    } else if (row.contype === 'f' && row.target_table) {
      foreignKeys.push({
        columns: (row.conkey ?? []).map((n) => attnumToName.get(n) ?? `(attnum:${n})`),
        targetTable: row.target_table,
        targetColumns: row.target_cols ?? [],
        onDelete: pgFkActionFromCode(row.confdeltype),
        onUpdate: pgFkActionFromCode(row.confupdtype),
      });
    }
  }

  return { columns, primaryKey, indexes, foreignKeys, checks };
}

function extractSqliteCheckNames(createSql: string): Set<string> {
  const names = new Set<string>();
  const re = /\bCONSTRAINT\s+(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$]*))\s+CHECK\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(createSql)) !== null) {
    const name = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (name) names.add(name);
  }
  return names;
}

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function readSqliteSnapshot(client: SqliteDbClient, table: string): TableSnapshot | null {
  const masterRow = client.sqlite
    .prepare<[string], { name: string; sql: string | null }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
    )
    .get(table);
  if (!masterRow) return null;

  const colRows = client.sqlite
    .prepare<[], { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>(
      `PRAGMA table_info(${quoteSqliteIdent(table)})`,
    )
    .all();

  const columns = new Map<string, ColumnSnapshot>();
  const pkEntries: Array<{ pk: number; name: string }> = [];
  for (const row of colRows) {
    columns.set(row.name, {
      name: row.name,
      type: normalizeSqliteAffinity(row.type),
      notNull: row.notnull !== 0,
      defaultSpec: parseSqliteDefault(row.dflt_value),
    });
    if (row.pk > 0) {
      pkEntries.push({ pk: row.pk, name: row.name });
    }
  }
  pkEntries.sort((a, b) => a.pk - b.pk);
  const primaryKey = pkEntries.map((e) => e.name);

  const idxRows = client.sqlite
    .prepare<[], { name: string; unique: number; origin: string; partial: number }>(
      `PRAGMA index_list(${quoteSqliteIdent(table)})`,
    )
    .all();

  const indexes: IndexSnapshot[] = [];
  for (const idx of idxRows) {
    if (idx.origin === 'pk') continue;
    const infoRows = client.sqlite
      .prepare<[], { seqno: number; name: string | null }>(
        `PRAGMA index_info(${quoteSqliteIdent(idx.name)})`,
      )
      .all();
    infoRows.sort((a, b) => a.seqno - b.seqno);
    indexes.push({
      name: idx.origin === 'u' || idx.name.startsWith('sqlite_autoindex_') ? null : idx.name,
      unique: idx.unique !== 0,
      columns: infoRows.map((r) => r.name ?? '(expr)'),
      partial: idx.partial !== 0,
    });
  }

  const fkRows = client.sqlite
    .prepare<
      [],
      {
        id: number;
        seq: number;
        table: string;
        from: string;
        to: string | null;
        on_update: string;
        on_delete: string;
      }
    >(`PRAGMA foreign_key_list(${quoteSqliteIdent(table)})`)
    .all();

  const fkGroups = new Map<number, typeof fkRows>();
  for (const row of fkRows) {
    const list = fkGroups.get(row.id) ?? [];
    list.push(row);
    fkGroups.set(row.id, list);
  }
  const foreignKeys: ForeignKeySnapshot[] = [];
  for (const group of fkGroups.values()) {
    group.sort((a, b) => a.seq - b.seq);
    const first = group[0]!;
    foreignKeys.push({
      columns: group.map((r) => r.from),
      targetTable: first.table,
      targetColumns: group.map((r) => r.to ?? r.from),
      onDelete: normalizeAction(first.on_delete),
      onUpdate: normalizeAction(first.on_update),
    });
  }

  const checks = masterRow.sql ? extractSqliteCheckNames(masterRow.sql) : new Set<string>();

  return { columns, primaryKey, indexes, foreignKeys, checks };
}

/**
 * Checks, strictly read-only, that a {@link defineTable} declaration matches
 * the table in its migrated PostgreSQL or SQLite database, reporting every
 * difference without altering anything.
 *
 * Expression text of check constraints, partial index `WHERE` predicates, and
 * non-literal SQL defaults cannot be compared reliably across dialects or
 * database formatting, so only their presence is compared. Index sort order,
 * method and operator class are not compared, and on SQLite only named check
 * constraints are seen. Runtime-only
 * `$defaultFn` and `$onUpdateFn` hooks do not exist in the database and are
 * ignored.
 */
export async function checkDeclaredTable(
  client: DbClient,
  declared: DeclaredTable,
): Promise<DeclaredTableCheckResult> {
  const { table, schema, snapshot: declaredSnapshot } = buildDeclaredSnapshot(
    client.backend,
    declared,
  );
  const actualSnapshot =
    client.backend === 'postgres'
      ? await readPgSnapshot(client, table, schema)
      : readSqliteSnapshot(client, table);

  if (!actualSnapshot) {
    return {
      table,
      exists: false,
      matches: false,
      differences: [`table "${table}" does not exist`],
    };
  }

  const differences = compareSnapshots(client.backend, declaredSnapshot, actualSnapshot);
  return {
    table,
    exists: true,
    matches: differences.length === 0,
    differences,
  };
}
