import type { DbClient, PgDbClient, SqliteDbClient } from './client.js';
import type { Migration } from './migrate.js';
import { fullTextMetaForm } from './normalize.js';
import type { TransactionClient } from './transaction.js';

const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const META_TABLE = '_af_fulltext_meta';

export class FullTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FullTextError';
  }
}

export interface FullTextMigrationsOptions {
  /** Target table name (validated as a plain SQL identifier). */
  table: string;
  /** Primary key or ID column name on `table` (validated as a plain SQL identifier). */
  idColumn: string;
  /** Text columns to index (non-empty, validated as plain SQL identifiers). */
  columns: readonly string[];
  /** PostgreSQL text search configuration / language (default `'english'`). */
  language?: string;
}

export interface FullTextWhereClause {
  /** Additional SQL predicate fragment (e.g. `tenant_id = ?` or `tenant_id = $1`). */
  sql: string;
  /** Bound parameter values matching placeholders in `sql`. */
  params?: readonly unknown[];
}

export interface SearchFullTextOptions {
  /** Target table name (must have been migrated with {@link fullTextMigrations}). */
  table: string;
  /** Untrusted user search query. */
  query: string | null | undefined;
  /** Optional additional `WHERE` predicate. */
  where?: string | FullTextWhereClause;
  /** Maximum number of results to return (must be a positive integer). */
  limit: number;
  /** Optional override for the ID column (defaults to metadata from `fullTextMigrations`). */
  idColumn?: string;
  /** Optional override for indexed columns (defaults to metadata from `fullTextMigrations`). */
  columns?: readonly string[];
  /** Optional override for PostgreSQL language (defaults to metadata from `fullTextMigrations`). */
  language?: string;
}

export interface FullTextExcerptPart {
  text: string;
  match: boolean;
}

export interface FullTextSearchHit {
  id: string | number;
  rank: number;
  excerpt: string;
  parts: FullTextExcerptPart[];
}

const EXCERPT_MARK_START = '\u0002';
const EXCERPT_MARK_END = '\u0003';

function parseExcerpt(raw: string | null): { excerpt: string; parts: FullTextExcerptPart[] } {
  if (!raw) {
    return { excerpt: '', parts: [] };
  }

  const parts: FullTextExcerptPart[] = [];
  let idx = 0;

  while (idx < raw.length) {
    const startIdx = raw.indexOf(EXCERPT_MARK_START, idx);
    if (startIdx === -1) {
      const tail = raw.slice(idx).replaceAll(EXCERPT_MARK_END, '');
      if (tail.length > 0) {
        parts.push({ text: tail, match: false });
      }
      break;
    }

    if (startIdx > idx) {
      const plain = raw.slice(idx, startIdx).replaceAll(EXCERPT_MARK_END, '');
      if (plain.length > 0) {
        parts.push({ text: plain, match: false });
      }
    }

    const endIdx = raw.indexOf(EXCERPT_MARK_END, startIdx + 1);
    if (endIdx === -1) {
      const rest = raw.slice(startIdx + 1).replaceAll(EXCERPT_MARK_START, '');
      if (rest.length > 0) {
        parts.push({ text: rest, match: true });
      }
      break;
    }

    const matched = raw.slice(startIdx + 1, endIdx).replaceAll(EXCERPT_MARK_START, '');
    if (matched.length > 0) {
      parts.push({ text: matched, match: true });
    }
    idx = endIdx + 1;
  }

  return {
    excerpt: parts.map((p) => p.text).join(''),
    parts,
  };
}

interface FullTextMeta {
  idColumn: string;
  columns: string[];
  language: string;
}

function validateIdentifier(value: string, label: string): string {
  if (!IDENTIFIER_PATTERN.test(value)) {
    throw new FullTextError(`Invalid ${label} name: ${value}`);
  }
  return value;
}

function validateColumns(columns: readonly string[]): string[] {
  if (columns.length === 0) {
    throw new FullTextError('columns must not be empty');
  }
  return columns.map((col) => validateIdentifier(col, 'column'));
}

function validateLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new FullTextError('limit must be a positive integer');
  }
  return limit;
}

/**
 * Quotes every whitespace-separated token for SQLite FTS5 so arbitrary user
 * input (quotes, brackets, operators like `AND`/`OR`/`NOT`, `*`) cannot
 * cause an FTS5 syntax error.
 */
function quoteFts5Query(query: string): string | null {
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' ');
}

function buildConcatExpr(columns: readonly string[], tablePrefix?: string): string {
  const prefix = tablePrefix ? `"${tablePrefix}".` : '';
  return columns.map((col) => `coalesce(${prefix}"${col}", '')`).join(" || ' ' || ");
}

async function runPgFullTextSetup(
  tx: Extract<TransactionClient, { backend: 'postgres' }>,
  table: string,
  idColumn: string,
  columns: readonly string[],
  language: string,
  concatExpr: string,
): Promise<void> {
  const current = await tx.client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 AND column_name = 'columns'`,
    [META_TABLE],
  );
  const column = current.rows.length > 0 ? 'columns' : 'columns_json';
  await tx.client.query(
    `INSERT INTO ${META_TABLE} (table_name, id_column, ${column}, language)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (table_name) DO UPDATE
       SET id_column = EXCLUDED.id_column,
           ${column} = EXCLUDED.${column},
           language = EXCLUDED.language`,
    [table, idColumn, JSON.stringify(columns), language],
  );

  const trgmResult = await tx.client.query(
    `SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`,
  );
  if ((trgmResult.rowCount ?? trgmResult.rows.length) > 0) {
    await tx.client.query(
      `CREATE INDEX IF NOT EXISTS "${table}_search_trgm_idx" ON "${table}" USING GIN ((${concatExpr}) gin_trgm_ops)`,
    );
  }
}

/**
 * Returns migrations for core's `runAdvisoryMigrations` that set up full-text
 * indexing on `table` across PostgreSQL (generated `tsvector` column + GIN
 * index, plus optional `pg_trgm` GIN index when installed) and SQLite (FTS5
 * external-content table kept in sync by triggers, plus initial rebuild).
 */
export function fullTextMigrations(options: FullTextMigrationsOptions): Migration[] {
  const table = validateIdentifier(options.table, 'table');
  const idColumn = validateIdentifier(options.idColumn, 'idColumn');
  const columns = validateColumns(options.columns);
  const language = validateIdentifier(options.language ?? 'english', 'language');

  const ftsTable = `${table}_fts`;
  const colList = columns.map((c) => `"${c}"`).join(', ');
  const newCols = columns.map((c) => `new."${c}"`).join(', ');
  const oldCols = columns.map((c) => `old."${c}"`).join(', ');
  const concatExpr = buildConcatExpr(columns);

  return [
    {
      id: `fulltext_${table}_v1`,
      pg: [
        `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
          table_name text PRIMARY KEY,
          id_column text NOT NULL,
          columns_json text NOT NULL,
          language text NOT NULL
        )`,
        `ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "search_tsv" tsvector GENERATED ALWAYS AS (to_tsvector('${language}'::regconfig, ${concatExpr})) STORED`,
        `CREATE INDEX IF NOT EXISTS "${table}_search_tsv_idx" ON "${table}" USING GIN ("search_tsv")`,
      ],
      sqlite: [
        `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
          table_name text PRIMARY KEY,
          id_column text NOT NULL,
          columns_json text NOT NULL,
          language text NOT NULL
        )`,
        `CREATE VIRTUAL TABLE IF NOT EXISTS "${ftsTable}" USING fts5(${colList}, content='${table}', content_rowid='rowid')`,
        `INSERT INTO "${ftsTable}"("${ftsTable}") VALUES('rebuild')`,
        `CREATE TRIGGER IF NOT EXISTS "${table}_fts_ai" AFTER INSERT ON "${table}" BEGIN
          INSERT INTO "${ftsTable}"(rowid, ${colList}) VALUES (new.rowid, ${newCols});
        END`,
        `CREATE TRIGGER IF NOT EXISTS "${table}_fts_ad" AFTER DELETE ON "${table}" BEGIN
          INSERT INTO "${ftsTable}"("${ftsTable}", rowid, ${colList}) VALUES('delete', old.rowid, ${oldCols});
        END`,
        `CREATE TRIGGER IF NOT EXISTS "${table}_fts_au" AFTER UPDATE OF ${colList} ON "${table}" BEGIN
          INSERT INTO "${ftsTable}"("${ftsTable}", rowid, ${colList}) VALUES('delete', old.rowid, ${oldCols});
          INSERT INTO "${ftsTable}"(rowid, ${colList}) VALUES (new.rowid, ${newCols});
        END`,
      ],
      run(tx) {
        if (tx.backend === 'sqlite') {
          const current = tx.sqlite
            .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'columns'")
            .get(META_TABLE);
          const column = current ? 'columns' : 'columns_json';
          tx.sqlite
            .prepare(
              `INSERT INTO ${META_TABLE} (table_name, id_column, ${column}, language)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(table_name) DO UPDATE SET
                 id_column = excluded.id_column,
                 ${column} = excluded.${column},
                 language = excluded.language`,
            )
            .run(table, idColumn, JSON.stringify(columns), language);
          return undefined;
        }
        return runPgFullTextSetup(tx, table, idColumn, columns, language, concatExpr);
      },
    },
    fullTextMetaForm(META_TABLE),
  ];
}

function readSqliteMeta(client: SqliteDbClient, table: string): FullTextMeta | null {
  const exists = client.sqlite
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(META_TABLE);
  if (!exists) return null;

  const row = client.sqlite
    .prepare<[string], { id_column: string; columns: string; language: string }>(
      `SELECT id_column, columns, language FROM ${META_TABLE} WHERE table_name = ?`,
    )
    .get(table);
  if (!row) return null;

  return {
    idColumn: validateIdentifier(row.id_column, 'idColumn'),
    columns: validateColumns(JSON.parse(row.columns) as string[]),
    language: validateIdentifier(row.language, 'language'),
  };
}

async function readPgMeta(client: PgDbClient, table: string): Promise<FullTextMeta | null> {
  const exists = await client.pool.query<{ reg: string | null }>(
    `SELECT to_regclass($1)::text AS reg`,
    [META_TABLE],
  );
  if (!exists.rows[0]?.reg) return null;

  const res = await client.pool.query<{
    id_column: string;
    columns: string[];
    language: string;
  }>(`SELECT id_column, columns, language FROM ${META_TABLE} WHERE table_name = $1`, [table]);
  const row = res.rows[0];
  if (!row) return null;

  return {
    idColumn: validateIdentifier(row.id_column, 'idColumn'),
    columns: validateColumns(row.columns),
    language: validateIdentifier(row.language, 'language'),
  };
}

function resolveWhereClause(where: string | FullTextWhereClause | undefined): {
  sql: string;
  params: unknown[];
} {
  if (where === undefined) {
    return { sql: '', params: [] };
  }
  if (typeof where === 'string') {
    return { sql: where.trim(), params: [] };
  }
  return {
    sql: where.sql.trim(),
    params: where.params ? [...where.params] : [],
  };
}

function searchSqliteFullText(
  client: SqliteDbClient,
  table: string,
  idColumn: string,
  query: string,
  whereSql: string,
  whereParams: unknown[],
  limit: number,
): FullTextSearchHit[] {
  const ftsQuery = quoteFts5Query(query);
  if (!ftsQuery) {
    return [];
  }

  const ftsTable = `${table}_fts`;
  const whereSuffix = whereSql ? ` AND (${whereSql})` : '';
  const sql = `
    SELECT "${table}"."${idColumn}" AS id,
           -bm25("${ftsTable}") AS rank,
           snippet("${ftsTable}", -1, char(2), char(3), '...', 16) AS excerpt
    FROM "${ftsTable}"
    JOIN "${table}" ON "${table}".rowid = "${ftsTable}".rowid
    WHERE "${ftsTable}" MATCH ?${whereSuffix}
    ORDER BY rank DESC
    LIMIT ?
  `;
  const rows = client.sqlite
    .prepare<unknown[], { id: string | number; rank: number; excerpt: string | null }>(sql)
    .all(ftsQuery, ...whereParams, limit);

  return rows.map((row) => {
    const { excerpt, parts } = parseExcerpt(row.excerpt);
    return {
      id: row.id,
      rank: Number(row.rank),
      excerpt,
      parts,
    };
  });
}

async function searchPgFullText(
  client: PgDbClient,
  table: string,
  idColumn: string,
  columns: readonly string[],
  language: string,
  query: string,
  whereSql: string,
  whereParams: unknown[],
  limit: number,
): Promise<FullTextSearchHit[]> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return [];
  }

  const trgmRes = await client.pool.query(
    `SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`,
  );
  const hasPgTrgm = (trgmRes.rowCount ?? trgmRes.rows.length) > 0;

  const qIdx = whereParams.length + 1;
  const limitIdx = whereParams.length + 2;
  const concatExpr = buildConcatExpr(columns, table);
  const tsQueryExpr = `websearch_to_tsquery('${language}'::regconfig, $${qIdx})`;
  const matchExpr = hasPgTrgm
    ? `("${table}"."search_tsv" @@ ${tsQueryExpr} OR $${qIdx} <% (${concatExpr}))`
    : `"${table}"."search_tsv" @@ ${tsQueryExpr}`;
  const rankExpr = hasPgTrgm
    ? `(ts_rank("${table}"."search_tsv", ${tsQueryExpr}) + word_similarity($${qIdx}, ${concatExpr}) * 0.1)`
    : `ts_rank("${table}"."search_tsv", ${tsQueryExpr})`;
  const excerptExpr = `ts_headline('${language}'::regconfig, translate(${concatExpr}, chr(2) || chr(3), ''), ${tsQueryExpr}, 'StartSel=' || chr(2) || ', StopSel=' || chr(3) || ', MaxWords=35, MinWords=10, ShortWord=3, MaxFragments=1')`;
  const whereSuffix = whereSql ? ` AND (${whereSql})` : '';

  const sql = `
    SELECT "${table}"."${idColumn}" AS id,
           ${rankExpr} AS rank,
           ${excerptExpr} AS excerpt
    FROM "${table}"
    WHERE ${matchExpr}${whereSuffix}
    ORDER BY rank DESC
    LIMIT $${limitIdx}
  `;
  const res = await client.pool.query<{
    id: string | number;
    rank: number | string;
    excerpt: string | null;
  }>(sql, [...whereParams, trimmedQuery, limit]);

  return res.rows.map((row) => {
    const { excerpt, parts } = parseExcerpt(row.excerpt);
    return {
      id: row.id,
      rank: Number(row.rank),
      excerpt,
      parts,
    };
  });
}

/**
 * Searches a table indexed by {@link fullTextMigrations}, returning matching
 * rows ordered by rank descending with a highlighted excerpt.
 */
export async function searchFullText(
  client: DbClient,
  options: SearchFullTextOptions,
): Promise<FullTextSearchHit[]> {
  const table = validateIdentifier(options.table, 'table');
  const limit = validateLimit(options.limit);

  if (options.query === null || options.query === undefined || options.query.trim() === '') {
    return [];
  }

  const { sql: whereSql, params: whereParams } = resolveWhereClause(options.where);

  if (client.backend === 'sqlite') {
    const meta =
      options.idColumn !== undefined
        ? {
            idColumn: validateIdentifier(options.idColumn, 'idColumn'),
            columns: options.columns ? validateColumns(options.columns) : [],
            language: validateIdentifier(options.language ?? 'english', 'language'),
          }
        : readSqliteMeta(client, table);
    if (!meta) {
      throw new FullTextError(`Full-text index is not configured for table "${table}"`);
    }
    return searchSqliteFullText(
      client,
      table,
      meta.idColumn,
      options.query,
      whereSql,
      whereParams,
      limit,
    );
  }

  const needsMeta =
    options.idColumn === undefined ||
    options.columns === undefined ||
    options.language === undefined;
  const meta = needsMeta ? await readPgMeta(client, table) : null;

  const idColumn = options.idColumn
    ? validateIdentifier(options.idColumn, 'idColumn')
    : meta?.idColumn;
  const columns = options.columns
    ? validateColumns(options.columns)
    : meta?.columns;
  const language = options.language
    ? validateIdentifier(options.language, 'language')
    : (meta?.language ?? 'english');

  if (!idColumn || !columns || columns.length === 0) {
    throw new FullTextError(`Full-text index is not configured for table "${table}"`);
  }

  return searchPgFullText(
    client,
    table,
    idColumn,
    columns,
    language,
    options.query,
    whereSql,
    whereParams,
    limit,
  );
}
