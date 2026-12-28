import type { PgTransactionClient, SqliteTransactionClient, TransactionClient } from './transaction.js';

export type NormalizeColumnTarget = 'timestamptz' | 'uuid' | 'jsonb' | 'boolean' | 'text';

export interface NormalizeColumnSpec {
  to: NormalizeColumnTarget;
  rename?: string;
  default?: string;
}

export interface NormalizeColumnsOptions {
  table: string;
  columns: Record<string, NormalizeColumnSpec>;
}

export interface NormalizeColumnsResult {
  table: string;
  rows: number;
  columns: string[];
  renamedColumns: Array<{ from: string; to: string }>;
  rewiredForeignKeys: Array<{ table: string; constraint: string; column: string }>;
}

export class NormalizeColumnsError extends Error {
  readonly table: string;
  readonly column?: string;

  constructor(table: string, message: string, column?: string) {
    super(message);
    this.name = 'NormalizeColumnsError';
    this.table = table;
    this.column = column;
  }
}

const VALID_TARGETS = new Set<NormalizeColumnTarget>([
  'timestamptz',
  'uuid',
  'jsonb',
  'boolean',
  'text',
]);

const PG_TARGET_UDT: Record<NormalizeColumnTarget, string> = {
  timestamptz: 'timestamptz',
  uuid: 'uuid',
  jsonb: 'jsonb',
  boolean: 'bool',
  text: 'text',
};

const PG_TARGET_SQL_TYPE: Record<NormalizeColumnTarget, string> = {
  timestamptz: 'timestamptz',
  uuid: 'uuid',
  jsonb: 'jsonb',
  boolean: 'boolean',
  text: 'text',
};

const PG_NUMERIC_UDT = new Set(['int2', 'int4', 'int8', 'float4', 'float8', 'numeric']);

const PG_FK_ACTION: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
};

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function validateOptions(options: NormalizeColumnsOptions): Array<[string, NormalizeColumnSpec]> {
  const { table, columns } = options;
  if (!table || typeof table !== 'string') {
    throw new NormalizeColumnsError(String(table), 'Table name must be a non-empty string');
  }
  const entries = Object.entries(columns);
  if (entries.length === 0) {
    throw new NormalizeColumnsError(table, `columns mapping for "${table}" must not be empty`);
  }

  const seenRenames = new Set<string>();
  for (const [col, spec] of entries) {
    if (!col) {
      throw new NormalizeColumnsError(table, `Column name for "${table}" must not be empty`);
    }
    if (!spec || !VALID_TARGETS.has(spec.to)) {
      throw new NormalizeColumnsError(
        table,
        `Unsupported target type "${String(spec?.to)}" for "${table}"."${col}"`,
        col,
      );
    }
    if (spec.rename !== undefined) {
      if (!spec.rename || typeof spec.rename !== 'string') {
        throw new NormalizeColumnsError(
          table,
          `Invalid rename target for "${table}"."${col}"`,
          col,
        );
      }
      if (seenRenames.has(spec.rename)) {
        throw new NormalizeColumnsError(
          table,
          `Duplicate rename target "${spec.rename}" on table "${table}"`,
          col,
        );
      }
      seenRenames.add(spec.rename);
    }
  }

  return entries;
}

const ISO_DATE_PATTERN = '[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])' +
  '([T ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]{1,6})?)?' +
  '(Z|[+-]([01][0-9]|2[0-3])(:?[0-5][0-9])?)?)?';
const ISO_DATE_RE = new RegExp(`^${ISO_DATE_PATTERN}$`);

export function parseUtcDateToMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!ISO_DATE_RE.test(trimmed)) return null;
  const year = Number(trimmed.slice(0, 4));
  const month = Number(trimmed.slice(5, 7));
  const day = Number(trimmed.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year === 0 || day > days[month - 1]!) return null;
  let normalized = trimmed.replace(' ', 'T');
  if (normalized.length === 10) normalized += 'T00:00:00';
  normalized = normalized.replace(/([+-]\d{2})$/, '$1:00');
  normalized = normalized.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(normalized)) normalized += 'Z';
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

// ---------------------------------------------------------------------------
// PostgreSQL implementation
// ---------------------------------------------------------------------------

interface PgColumnMeta {
  attname: string;
  attnum: number;
  udt_name: string;
  default_expr: string | null;
}

interface PgReferencingFk {
  table_name: string;
  constraint_name: string;
  local_columns: string[];
  foreign_columns: string[];
  confupdtype: string;
  confdeltype: string;
  condeferrable: boolean;
  condeferred: boolean;
}

async function ensurePgValidators(tx: PgTransactionClient): Promise<boolean> {
  const { rows } = await tx.client.query<{ server_version_num: string }>(
    `SHOW server_version_num`,
  );
  const versionNum = Number.parseInt(rows[0]?.server_version_num ?? '0', 10);
  if (versionNum >= 160000) {
    return true;
  }

  await tx.client.query(`
    CREATE OR REPLACE FUNCTION pg_temp._af_is_valid_jsonb(v text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE AS $$
    BEGIN
      PERFORM v::jsonb;
      RETURN true;
    EXCEPTION WHEN others THEN
      RETURN false;
    END $$
  `);
  await tx.client.query(`
    CREATE OR REPLACE FUNCTION pg_temp._af_is_valid_timestamptz(v text) RETURNS boolean
    LANGUAGE plpgsql STABLE AS $$
    BEGIN
      PERFORM btrim(v)::timestamptz;
      RETURN true;
    EXCEPTION WHEN others THEN
      RETURN false;
    END $$
  `);
  return false;
}

function buildPgValidPredicate(
  qCol: string,
  sourceUdt: string,
  to: NormalizeColumnTarget,
  hasPgInputIsValid: boolean,
): string | null {
  switch (to) {
    case 'text':
      return null;
    case 'uuid':
      return `CASE WHEN ${qCol}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ${qCol}::text = ${qCol}::text::uuid::text ELSE false END`;
    case 'boolean':
      return `lower(btrim(${qCol}::text)) IN ('true','t','yes','y','on','1','false','f','no','n','off','0')`;
    case 'jsonb':
      return hasPgInputIsValid
        ? `pg_input_is_valid(${qCol}::text, 'jsonb')`
        : `pg_temp._af_is_valid_jsonb(${qCol}::text)`;
    case 'timestamptz':
      if (PG_NUMERIC_UDT.has(sourceUdt)) {
        return `(${qCol}::double precision BETWEEN -210866760000000 AND 9223372036854775)`;
      }
      return `(btrim(${qCol}::text) ~ '^${ISO_DATE_PATTERN}$') AND ${hasPgInputIsValid
        ? `pg_input_is_valid(btrim(${qCol}::text), 'timestamptz')`
        : `pg_temp._af_is_valid_timestamptz(${qCol}::text)`}`;
  }
}

function buildPgUsingExpr(qCol: string, sourceUdt: string, to: NormalizeColumnTarget): string {
  switch (to) {
    case 'timestamptz':
      if (PG_NUMERIC_UDT.has(sourceUdt)) {
        return `to_timestamp(${qCol}::double precision / 1000.0)`;
      }
      return `btrim(${qCol}::text)::timestamptz`;
    case 'uuid':
      return `${qCol}::text::uuid`;
    case 'jsonb':
      return `${qCol}::text::jsonb`;
    case 'boolean':
      return `lower(btrim(${qCol}::text))::boolean`;
    case 'text':
      if (sourceUdt === 'timestamptz') {
        return `to_char(${qCol} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
      }
      return `${qCol}::text`;
  }
}

function buildPgRestoredDefault(
  defaultExpr: string,
  to: NormalizeColumnTarget,
): string | null {
  const trimmed = defaultExpr.trim();
  if (to === 'timestamptz' && /\b(?:now\s*\(\s*\)|clock_timestamp\s*\(\s*\)|CURRENT_TIMESTAMP\b)/i.test(trimmed)) {
    return 'now()';
  }
  if (to === 'uuid' && /\bgen_random_uuid\(\)/i.test(trimmed)) {
    return 'gen_random_uuid()';
  }
  // Literal default such as '{}'::text or 'false'::text or '[]'
  const literalMatch = /^'((?:[^']|'')*)'(?:::[a-zA-Z0-9_ ]+)?$/.exec(trimmed);
  if (literalMatch) {
    return `'${literalMatch[1]}'::${PG_TARGET_SQL_TYPE[to]}`;
  }
  return null;
}

async function normalizePgColumns(
  tx: PgTransactionClient,
  table: string,
  entries: Array<[string, NormalizeColumnSpec]>,
): Promise<NormalizeColumnsResult> {
  const qTable = quoteIdent(table);

  const { rows: tzRows } = await tx.client.query<{ TimeZone: string }>(`SHOW TIME ZONE`);
  const originalTz = tzRows[0]?.TimeZone ?? 'UTC';
  let txFailed = false;

  await tx.client.query(`SET LOCAL TIME ZONE 'UTC'`);

  try {
    const { rows: regRows } = await tx.client.query<{ oid: string | null }>(
      `SELECT to_regclass($1)::text AS oid`,
      [qTable],
    );
    if (!regRows[0]?.oid) {
      throw new NormalizeColumnsError(table, `Table "${table}" does not exist`);
    }

    const { rows: colMetaRows } = await tx.client.query<PgColumnMeta>(
      `SELECT
         a.attname::text AS attname,
         a.attnum::int AS attnum,
         t.typname::text AS udt_name,
         pg_get_expr(d.adbin, d.adrelid) AS default_expr
       FROM pg_attribute a
       JOIN pg_type t ON t.oid = a.atttypid
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = to_regclass($1)
         AND a.attnum > 0
         AND NOT a.attisdropped`,
      [qTable],
    );

    const colMap = new Map(colMetaRows.map((c) => [c.attname, c]));
    for (const [col, spec] of entries) {
      if (!colMap.has(col)) {
        throw new NormalizeColumnsError(
          table,
          `Column "${col}" does not exist on table "${table}"`,
          col,
        );
      }
      if (spec.rename && spec.rename !== col && colMap.has(spec.rename)) {
        const colliding = entries.find(([otherCol]) => otherCol === spec.rename);
        if (!colliding || !colliding[1].rename || colliding[1].rename === spec.rename) {
          throw new NormalizeColumnsError(
            table,
            `Cannot rename "${table}"."${col}" to "${spec.rename}": target column already exists`,
            col,
          );
        }
      }
    }

    const typeChanges = entries.filter(([col, spec]) => {
      const meta = colMap.get(col)!;
      return meta.udt_name !== PG_TARGET_UDT[spec.to];
    });

    const restoredDefaults = new Map<string, string>();
    for (const [col, spec] of typeChanges) {
      const original = colMap.get(col)!.default_expr;
      const restored = spec.default ?? (original === null ? null : buildPgRestoredDefault(original, spec.to));
      if (original !== null && restored === null) {
        throw new NormalizeColumnsError(
          table,
          `Cannot normalize column "${table}"."${col}": cannot carry over default ${original}; supply default explicitly`,
          col,
        );
      }
      if (restored !== null) restoredDefaults.set(col, restored);
    }

    // 1. Count values that do not fit; stop when there is one.
    if (typeChanges.length > 0) {
      const hasPgInputIsValid = await ensurePgValidators(tx);
      for (const [col, spec] of typeChanges) {
        const meta = colMap.get(col)!;
        const qCol = quoteIdent(col);
        const pred = buildPgValidPredicate(qCol, meta.udt_name, spec.to, hasPgInputIsValid);
        if (!pred) continue;
        const { rows: badRows } = await tx.client.query<{ bad_count: string }>(
          `SELECT count(*)::bigint AS bad_count
           FROM ${qTable}
           WHERE ${qCol} IS NOT NULL AND NOT (${pred})`,
        );
        const badCount = Number(badRows[0]?.bad_count ?? 0);
        if (badCount > 0) {
          throw new NormalizeColumnsError(
            table,
            `Cannot normalize column "${table}"."${col}" to ${spec.to}: ${badCount} value(s) do not fit`,
            col,
          );
        }
      }
    }

    const { rows: countRows } = await tx.client.query<{ cnt: string }>(
      `SELECT count(*)::bigint AS cnt FROM ${qTable}`,
    );
    const totalRows = Number(countRows[0]?.cnt ?? 0);

    // 2. Discover referencing foreign keys to any type-changed column.
    const typeChangeByCol = new Map(typeChanges);
    const changedAttnums = typeChanges.map(([col]) => colMap.get(col)!.attnum);

    let referencingFks: PgReferencingFk[] = [];
    if (changedAttnums.length > 0) {
      const { rows: fkRows } = await tx.client.query<PgReferencingFk>(
        `SELECT
           rel.relname::text AS table_name,
           c.conname::text AS constraint_name,
           ARRAY(
             SELECT a.attname::text
             FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
             ORDER BY k.ord
           ) AS local_columns,
           ARRAY(
             SELECT a.attname::text
             FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
             ORDER BY k.ord
           ) AS foreign_columns,
           c.confupdtype::text AS confupdtype,
           c.confdeltype::text AS confdeltype,
           c.condeferrable AS condeferrable,
           c.condeferred AS condeferred
         FROM pg_constraint c
         JOIN pg_class rel ON rel.oid = c.conrelid
         WHERE c.contype = 'f'
           AND c.confrelid = to_regclass($1)
           AND c.confkey::int[] && $2::int[]`,
        [qTable, changedAttnums],
      );
      referencingFks = fkRows;
    }

    const rewiredForeignKeys: Array<{ table: string; constraint: string; column: string }> = [];
    for (const fk of referencingFks) {
      await tx.client.query(
        `ALTER TABLE ${quoteIdent(fk.table_name)} DROP CONSTRAINT ${quoteIdent(fk.constraint_name)}`,
      );
    }

    // 3. Alter column types in a single ALTER TABLE statement (one table scan).
    if (typeChanges.length > 0) {
      const alterClauses: string[] = [];
      const postDefaults: Array<{ col: string; expr: string }> = [];

      for (const [col, spec] of typeChanges) {
        const meta = colMap.get(col)!;
        const qCol = quoteIdent(col);
        if (meta.default_expr !== null) {
          alterClauses.push(`ALTER COLUMN ${qCol} DROP DEFAULT`);
        }
        const restored = restoredDefaults.get(col);
        if (restored !== undefined) postDefaults.push({ col, expr: restored });
        const usingExpr = buildPgUsingExpr(qCol, meta.udt_name, spec.to);
        alterClauses.push(
          `ALTER COLUMN ${qCol} TYPE ${PG_TARGET_SQL_TYPE[spec.to]} USING ${usingExpr}`,
        );
      }

      for (const d of postDefaults) {
        alterClauses.push(`ALTER COLUMN ${quoteIdent(d.col)} SET DEFAULT ${d.expr}`);
      }

      await tx.client.query(`ALTER TABLE ${qTable} ${alterClauses.join(', ')}`);
    }

    // 4. Alter referencing FK columns on other tables (or self-FK columns not in entries).
    const alteredRefCols = new Set<string>();
    for (const fk of referencingFks) {
      const clauses: string[] = [];
      for (let i = 0; i < fk.local_columns.length; i++) {
        const localCol = fk.local_columns[i]!;
        const foreignCol = fk.foreign_columns[i]!;
        const targetSpec = typeChangeByCol.get(foreignCol);
        if (!targetSpec) continue;

        const key = `${fk.table_name}.${localCol}`;
        rewiredForeignKeys.push({
          table: fk.table_name,
          constraint: fk.constraint_name,
          column: localCol,
        });

        // If this is a self-FK and localCol was already altered in step 3, skip altering it again.
        if (fk.table_name === table && typeChangeByCol.has(localCol)) continue;
        if (alteredRefCols.has(key)) continue;
        alteredRefCols.add(key);

        const { rows: refMeta } = await tx.client.query<{ udt_name: string }>(
          `SELECT t.typname::text AS udt_name
           FROM pg_attribute a
           JOIN pg_type t ON t.oid = a.atttypid
           WHERE a.attrelid = to_regclass($1) AND a.attname = $2 AND NOT a.attisdropped`,
          [quoteIdent(fk.table_name), localCol],
        );
        const sourceUdt = refMeta[0]?.udt_name ?? 'text';
        if (sourceUdt !== PG_TARGET_UDT[targetSpec.to]) {
          const qLocal = quoteIdent(localCol);
          const usingExpr = buildPgUsingExpr(qLocal, sourceUdt, targetSpec.to);
          clauses.push(
            `ALTER COLUMN ${qLocal} TYPE ${PG_TARGET_SQL_TYPE[targetSpec.to]} USING ${usingExpr}`,
          );
        }
      }
      if (clauses.length > 0) {
        await tx.client.query(`ALTER TABLE ${quoteIdent(fk.table_name)} ${clauses.join(', ')}`);
      }
    }

    // 5. Rename columns (metadata-only).
    const renameMap = new Map<string, string>();
    const renamedColumns: Array<{ from: string; to: string }> = [];
    for (const [col, spec] of entries) {
      if (spec.rename && spec.rename !== col) {
        await tx.client.query(
          `ALTER TABLE ${qTable} RENAME COLUMN ${quoteIdent(col)} TO ${quoteIdent(spec.rename)}`,
        );
        renameMap.set(col, spec.rename);
        renamedColumns.push({ from: col, to: spec.rename });
      }
    }

    // 6. Recreate referencing foreign keys pointing to final column names.
    for (const fk of referencingFks) {
      const localCols = fk.local_columns
        .map((c) => quoteIdent(fk.table_name === table ? (renameMap.get(c) ?? c) : c))
        .join(', ');
      const foreignCols = fk.foreign_columns
        .map((c) => quoteIdent(renameMap.get(c) ?? c))
        .join(', ');
      const onUpdate = PG_FK_ACTION[fk.confupdtype] ?? 'NO ACTION';
      const onDelete = PG_FK_ACTION[fk.confdeltype] ?? 'NO ACTION';
      const deferSql = fk.condeferrable
        ? ` DEFERRABLE INITIALLY ${fk.condeferred ? 'DEFERRED' : 'IMMEDIATE'}`
        : '';

      await tx.client.query(
        `ALTER TABLE ${quoteIdent(fk.table_name)}
         ADD CONSTRAINT ${quoteIdent(fk.constraint_name)}
         FOREIGN KEY (${localCols}) REFERENCES ${qTable} (${foreignCols})
         ON UPDATE ${onUpdate} ON DELETE ${onDelete}${deferSql}`,
      );
    }

    const changedColumns = entries.map(([col, spec]) => spec.rename ?? col);
    return {
      table,
      rows: totalRows,
      columns: changedColumns,
      renamedColumns,
      rewiredForeignKeys,
    };
  } catch (err) {
    txFailed = true;
    throw err;
  } finally {
    if (!txFailed) {
      await tx.client.query(`SET LOCAL TIME ZONE '${originalTz.replace(/'/g, "''")}'`);
    }
  }
}

// ---------------------------------------------------------------------------
// SQLite implementation
// ---------------------------------------------------------------------------

interface SqliteColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function rewriteSqliteCreateTableDdl(
  createSql: string,
  table: string,
  tmpTable: string,
  typeOverrides: Map<string, 'INTEGER' | 'TEXT'>,
): string {
  // Replace table name right after CREATE TABLE [IF NOT EXISTS]
  const headerRe = new RegExp(
    `^(CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)(?:"${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"|\`${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\`|${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`,
    'i',
  );
  let rewritten = createSql.replace(headerRe, `$1${quoteIdent(tmpTable)}`);

  for (const [col, newType] of typeOverrides) {
    const escaped = col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Match column definition at start of column list or after a comma
    const colRe = new RegExp(
      `((?:^|\\(|,)\\s*(?:"${escaped}"|\`${escaped}\`|\\[${escaped}\\]|${escaped})\\s+)(?:TEXT|VARCHAR(?:\\s*\\([^)]*\\))?|CHAR(?:\\s*\\([^)]*\\))?|INTEGER|INT|BIGINT|REAL|NUMERIC|BLOB|ANY)\\b`,
      'gi',
    );
    rewritten = rewritten.replace(colRe, `$1${newType}`);
  }

  return rewritten;
}

function normalizeSqliteColumns(
  tx: SqliteTransactionClient,
  table: string,
  entries: Array<[string, NormalizeColumnSpec]>,
): NormalizeColumnsResult {
  const qTable = quoteIdent(table);
  const masterRow = tx.sqlite
    .prepare<[string], { sql: string | null }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
    )
    .get(table);

  if (!masterRow?.sql) {
    throw new NormalizeColumnsError(table, `Table "${table}" does not exist`);
  }

  const pragmaCols = tx.sqlite
    .prepare<[], SqliteColumnInfo>(`PRAGMA table_info(${qTable})`)
    .all();
  const colMap = new Map(pragmaCols.map((c) => [c.name, c]));

  for (const [col, spec] of entries) {
    if (!colMap.has(col)) {
      throw new NormalizeColumnsError(
        table,
        `Column "${col}" does not exist on table "${table}"`,
        col,
      );
    }
    if (spec.rename && spec.rename !== col && colMap.has(spec.rename)) {
      const colliding = entries.find(([otherCol]) => otherCol === spec.rename);
      if (!colliding || !colliding[1].rename || colliding[1].rename === spec.rename) {
        throw new NormalizeColumnsError(
          table,
          `Cannot rename "${table}"."${col}" to "${spec.rename}": target column already exists`,
          col,
        );
      }
    }
  }

  const dateToIntCols = entries.filter(([, spec]) => spec.to === 'timestamptz').map(([col]) => col);
  const dateToTextCols = entries
    .filter(([col, spec]) => {
      if (spec.to !== 'text') return false;
      const info = colMap.get(col)!;
      return info.type.toUpperCase().includes('INT');
    })
    .map(([col]) => col);

  // 1. Validate date values before touching schema/data.
  const toMs = (val: unknown, col: string): number | null => {
    if (val === null) return null;
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new NormalizeColumnsError(
          table,
          `Cannot normalize column "${table}"."${col}" to timestamptz: value does not fit`,
          col,
        );
      }
      return Math.trunc(val);
    }
    if (typeof val === 'string') {
      const ms = parseUtcDateToMs(val);
      if (ms === null) {
        throw new NormalizeColumnsError(
          table,
          `Cannot normalize column "${table}"."${col}" to timestamptz: value does not fit`,
          col,
        );
      }
      return ms;
    }
    throw new NormalizeColumnsError(
      table,
      `Cannot normalize column "${table}"."${col}" to timestamptz: unsupported value type ${typeof val}`,
      col,
    );
  };
  const toIso = (val: unknown, col: string): unknown => {
    if (typeof val === 'number' && Number.isFinite(val)) return new Date(val).toISOString();
    if (typeof val !== 'string') return val;
    const ms = parseUtcDateToMs(val);
    if (ms === null) {
      throw new NormalizeColumnsError(
        table,
        `Cannot revert column "${table}"."${col}" to text: value does not fit`,
        col,
      );
    }
    return new Date(ms).toISOString();
  };

  const conversions = new Map<string, 'af_normalize_ms' | 'af_normalize_iso'>();
  for (const col of dateToIntCols) conversions.set(col, 'af_normalize_ms');
  for (const col of dateToTextCols) conversions.set(col, 'af_normalize_iso');

  for (const [col, fn] of conversions) {
    const convert = fn === 'af_normalize_ms' ? toMs : toIso;
    const values = tx.sqlite
      .prepare<[], { val: unknown }>(`SELECT ${quoteIdent(col)} AS val FROM ${qTable}`)
      .iterate();
    let badCount = 0;
    for (const { val } of values) {
      try {
        convert(val, col);
      } catch (err) {
        if (!(err instanceof NormalizeColumnsError)) throw err;
        badCount++;
      }
    }
    if (badCount > 0) {
      throw new NormalizeColumnsError(
        table,
        `Cannot normalize column "${table}"."${col}" to ${fn === 'af_normalize_ms' ? 'timestamptz' : 'text'}: ${badCount} value(s) do not fit`,
        col,
      );
    }
  }

  // Values are converted row by row inside SQL, so no row has to be found again by rowid.
  tx.sqlite.function('af_normalize_ms', (val: unknown, col: unknown) => toMs(val, col as string));
  tx.sqlite.function('af_normalize_iso', (val: unknown, col: unknown) => toIso(val, col as string));
  const convertExpr = (col: string): string => {
    const fn = conversions.get(col);
    return fn ? `${fn}(${quoteIdent(col)}, '${col.replace(/'/g, "''")}')` : quoteIdent(col);
  };

  // 2. Rebuild table if any date column needs its SQLite declared type changed (TEXT <-> INTEGER).
  const typeOverrides = new Map<string, 'INTEGER' | 'TEXT'>();
  for (const col of dateToIntCols) {
    if (!colMap.get(col)!.type.toUpperCase().includes('INT')) {
      typeOverrides.set(col, 'INTEGER');
    }
  }
  for (const col of dateToTextCols) {
    typeOverrides.set(col, 'TEXT');
  }

  // Dropping the old table would run ON DELETE actions in the tables that reference it.
  // A RESTRICT self reference makes SQLite refuse the drop, so it stops here too.
  if (typeOverrides.size > 0 && tx.sqlite.pragma('foreign_keys', { simple: true })) {
    const referenced = tx.sqlite
      .prepare<[string, string]>(
        `SELECT 1 FROM sqlite_master AS m, pragma_foreign_key_list(m.name) AS f
         WHERE m.type = 'table' AND f."table" = ? COLLATE NOCASE
           AND (m.name <> ? COLLATE NOCASE OR f.on_delete = 'RESTRICT')`,
      )
      .get(table, table);
    if (referenced) {
      throw new NormalizeColumnsError(
        table,
        `Cannot convert table "${table}" while SQLite PRAGMA foreign_keys is ON; set sqliteForeignKeysOff: true on the Migration`,
      );
    }
  }

  const countRows = (where = ''): number =>
    tx.sqlite.prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${qTable} ${where}`).get()!.n;
  const rowsBefore = countRows();
  const convertedRows =
    conversions.size > 0
      ? countRows(
          `WHERE ${[...conversions.keys()].map((col) => `${quoteIdent(col)} IS NOT NULL`).join(' OR ')}`,
        )
      : 0;

  if (typeOverrides.size > 0) {
    const oldTable = `_af_norm_old_${table}_${Date.now()}`;
    const qOld = quoteIdent(oldTable);
    const savedObjects = tx.sqlite
      .prepare<[string], { type: string; sql: string }>(
        `SELECT type, sql FROM sqlite_master
         WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL`,
      )
      .all(table);

    const rebuiltSql = rewriteSqliteCreateTableDdl(masterRow.sql, table, table, typeOverrides);
    const allColNames = pragmaCols.map((c) => quoteIdent(c.name)).join(', ');
    const selectList = pragmaCols.map((c) => convertExpr(c.name)).join(', ');

    // The old table moves out of the way first. A new table under a temporary name
    // would be a child of the old one on a self reference, and DROP TABLE would
    // then delete or blank its rows. legacy_alter_table keeps REFERENCES in other
    // tables pointing at the original name.
    const legacyAlter = tx.sqlite.pragma('legacy_alter_table', { simple: true });
    tx.sqlite.pragma('legacy_alter_table = ON');
    try {
      tx.sqlite.exec(`ALTER TABLE ${qTable} RENAME TO ${qOld}`);
    } finally {
      tx.sqlite.pragma(`legacy_alter_table = ${legacyAlter ? 'ON' : 'OFF'}`);
    }
    tx.sqlite.exec(rebuiltSql);
    tx.sqlite.exec(`INSERT INTO ${qTable} (${allColNames}) SELECT ${selectList} FROM ${qOld}`);
    tx.sqlite.exec(`DROP TABLE ${qOld}`);
    for (const obj of savedObjects) {
      tx.sqlite.exec(obj.sql);
    }
  } else {
    for (const col of conversions.keys()) {
      tx.sqlite.exec(
        `UPDATE ${qTable} SET ${quoteIdent(col)} = ${convertExpr(col)} WHERE ${quoteIdent(col)} IS NOT NULL`,
      );
    }
  }

  // A conflict clause such as ON CONFLICT REPLACE can drop rows without an error.
  const rowsAfter = countRows();
  if (rowsAfter !== rowsBefore) {
    throw new NormalizeColumnsError(
      table,
      `Cannot convert table "${table}": row count changed from ${rowsBefore} to ${rowsAfter}`,
    );
  }

  // 3. Rename columns (SQLite 3.25+ updates indexes, constraints, and triggers automatically).
  const renamedColumns: Array<{ from: string; to: string }> = [];
  for (const [col, spec] of entries) {
    if (spec.rename && spec.rename !== col) {
      tx.sqlite.exec(
        `ALTER TABLE ${qTable} RENAME COLUMN ${quoteIdent(col)} TO ${quoteIdent(spec.rename)}`,
      );
      renamedColumns.push({ from: col, to: spec.rename });
    }
  }

  const changedColumns = entries
    .filter(([col, spec]) => spec.to === 'timestamptz' || (spec.rename && spec.rename !== col) || dateToTextCols.includes(col))
    .map(([col, spec]) => spec.rename ?? col);

  const fkViolations = tx.sqlite.prepare<[], { table: string }>('PRAGMA foreign_key_check').all();
  if (fkViolations.length > 0) {
    const tables = [...new Set(fkViolations.map((v) => v.table))].join(', ');
    throw new NormalizeColumnsError(
      table,
      `Cannot convert table "${table}": PRAGMA foreign_key_check failed in: ${tables}`,
    );
  }

  return {
    table,
    rows: convertedRows,
    columns: changedColumns,
    renamedColumns,
    rewiredForeignKeys: [],
  };
}

/**
 * Normalizes a service table's columns inside a migration `run(tx)` call.
 *
 * - PostgreSQL: counts invalid values first and stops if any do not fit, then
 *   runs `ALTER TABLE ... ALTER COLUMN ... TYPE ... USING`, moves referencing
 *   foreign keys in the same call, and preserves indexes. Text dates without a
 *   timezone are interpreted as UTC.
 * - SQLite: renames columns and converts text dates to integer milliseconds
 *   (UTC when no timezone is present).
 * - The inverse call (`to: 'text'` with `rename` back) reverts columns; IDs
 *   keep their values.
 */
export function normalizeColumns(
  tx: SqliteTransactionClient,
  options: NormalizeColumnsOptions,
): NormalizeColumnsResult;
export function normalizeColumns(
  tx: PgTransactionClient,
  options: NormalizeColumnsOptions,
): Promise<NormalizeColumnsResult>;
export function normalizeColumns(
  tx: TransactionClient,
  options: NormalizeColumnsOptions,
): NormalizeColumnsResult | Promise<NormalizeColumnsResult>;
export function normalizeColumns(
  tx: TransactionClient,
  options: NormalizeColumnsOptions,
): NormalizeColumnsResult | Promise<NormalizeColumnsResult> {
  const entries = validateOptions(options);
  if (tx.backend === 'postgres') {
    return normalizePgColumns(tx, options.table, entries);
  }
  return normalizeSqliteColumns(tx, options.table, entries);
}
