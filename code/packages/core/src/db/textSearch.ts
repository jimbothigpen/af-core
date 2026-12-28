import type { DbBackend } from './client.js';

/** Default maximum character length accepted for a search query. */
export const DEFAULT_TEXT_FILTER_MAX_CHARS = 256;

/** Default maximum number of words/phrases accepted in a search query. */
export const DEFAULT_TEXT_FILTER_MAX_WORDS = 20;

const COLUMN_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)?$/;

export class TextFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TextFilterError';
  }
}

export interface CreateTextFilterOptions {
  /** Target database backend (`'postgres'` or `'sqlite'`). */
  backend: DbBackend;
  /** Column names from application code (validated against a plain identifier pattern). */
  columns: readonly string[];
  /** Untrusted user search string; always bound as SQL parameters. */
  query: string | null | undefined;
  /** Maximum number of words/phrases allowed (default {@link DEFAULT_TEXT_FILTER_MAX_WORDS}). */
  maxWords?: number;
  /** Maximum character length allowed for `query` (default {@link DEFAULT_TEXT_FILTER_MAX_CHARS}). */
  maxChars?: number;
  /** 0-based parameter offset for PostgreSQL `$n` placeholders (default `0`, starting at `$1`). */
  paramOffset?: number;
}

export interface TextFilterResult {
  /** SQL predicate fragment for a `WHERE` clause. */
  sql: string;
  /** Bound parameter values matching the placeholders in `sql`. */
  params: string[];
}

/**
 * Case folding for text search, done by the application. A database `lower()`
 * depends on its ctype: under `'C'` it folds ASCII only.
 *
 * Lower case, one code point at a time, so no result depends on a neighbour.
 * Final sigma (`ς`) folds to `σ`: both are the lower case of `Σ`.
 */
export function foldCase(text: string): string {
  return Array.from(text, (c) => (c === 'ς' ? 'σ' : c.toLowerCase())).join('');
}

let nonAscii: [string, string][] | undefined;

function nonAsciiFolds(): [string, string][] {
  if (nonAscii) return nonAscii;
  nonAscii = [];
  // No case mappings exist above the Supplementary Multilingual Plane.
  for (let code = 0x80; code <= 0x1ffff; code++) {
    const c = String.fromCodePoint(code);
    const folded = foldCase(c);
    if (folded !== c) nonAscii.push([c, folded]);
  }
  return nonAscii;
}

/**
 * Returns the non-ASCII `[from, to]` replacements that can matter when
 * searching for `folded`: those whose folded form shares a code point with it.
 */
export function foldReplacements(folded: string): [string, string][] {
  const wanted = new Set(folded);
  return nonAsciiFolds().filter(([, to]) => Array.from(to).some((c) => wanted.has(c)));
}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TextFilterError(`${name} must be a positive integer`);
  }
  return value;
}

function validateColumns(columns: readonly string[]): void {
  if (columns.length === 0) {
    throw new TextFilterError('columns must not be empty');
  }
  for (const col of columns) {
    if (!COLUMN_NAME_PATTERN.test(col)) {
      throw new TextFilterError(`Invalid column name: ${col}`);
    }
  }
}

/**
 * Splits `query` into whitespace-separated words and `"..."`-quoted phrases.
 * Unclosed double quotes are treated as literal characters.
 */
function tokenizeQuery(query: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = query.length;

  while (i < len) {
    while (i < len && /\s/.test(query[i]!)) i++;
    if (i >= len) break;

    if (query[i] === '"') {
      const close = query.indexOf('"', i + 1);
      if (close !== -1) {
        const phrase = query.slice(i + 1, close);
        if (phrase.trim().length > 0) {
          tokens.push(phrase);
        }
        i = close + 1;
        continue;
      }
    }

    const start = i;
    while (i < len && !/\s/.test(query[i]!)) i++;
    tokens.push(query.slice(start, i));
  }

  return tokens;
}

/**
 * Builds a backend-aware SQL `WHERE` fragment and bound parameters for
 * case-insensitive multi-column text search across words and double-quoted
 * phrases. Returns `null` when `query` is empty.
 */
export function createTextFilter(options: CreateTextFilterOptions): TextFilterResult | null {
  validateColumns(options.columns);

  const maxChars = validatePositiveInt(
    options.maxChars ?? DEFAULT_TEXT_FILTER_MAX_CHARS,
    'maxChars',
  );
  const maxWords = validatePositiveInt(
    options.maxWords ?? DEFAULT_TEXT_FILTER_MAX_WORDS,
    'maxWords',
  );
  const paramOffset = options.paramOffset ?? 0;
  if (!Number.isInteger(paramOffset) || paramOffset < 0) {
    throw new TextFilterError('paramOffset must be a non-negative integer');
  }

  if (options.query == null) return null;
  if (options.query.length > maxChars) {
    throw new TextFilterError(`Text search query exceeds maximum of ${maxChars} characters`);
  }

  const tokens = tokenizeQuery(options.query);
  if (tokens.length === 0) return null;
  if (tokens.length > maxWords) {
    throw new TextFilterError(`Text search query exceeds maximum of ${maxWords} words`);
  }

  const params: string[] = [];
  let pgIndex = paramOffset;
  const nextPlaceholder = (): string =>
    options.backend === 'postgres' ? `$${++pgIndex}` : '?';

  const tokenClauses: string[] = [];

  for (const token of tokens) {
    const needle = foldCase(token);
    const replacements = foldReplacements(needle);
    const colClauses: string[] = [];

    for (const col of options.columns) {
      let folded =
        options.backend === 'postgres'
          ? `translate(${col}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`
          : `lower(${col})`;

      for (const [from, to] of replacements) {
        const pFrom = nextPlaceholder();
        const pTo = nextPlaceholder();
        folded = `replace(${folded}, ${pFrom}, ${pTo})`;
        params.push(from, to);
      }

      const pNeedle = nextPlaceholder();
      params.push(needle);
      colClauses.push(
        options.backend === 'postgres'
          ? `strpos(${folded}, ${pNeedle}) > 0`
          : `instr(${folded}, ${pNeedle}) > 0`,
      );
    }

    tokenClauses.push(colClauses.length === 1 ? colClauses[0]! : `(${colClauses.join(' OR ')})`);
  }

  const sql = tokenClauses.length === 1 ? tokenClauses[0]! : `(${tokenClauses.join(' AND ')})`;
  return { sql, params };
}
