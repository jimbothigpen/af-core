/**
 * Database error sanitizer for logs, MCP, and A2A responses.
 *
 * Nothing from the thrown value is copied into the message: driver messages,
 * `detail`, `query` and the like carry connection strings, SQL, table, column
 * and constraint names, and row values. Only a recognized error code is kept,
 * and the message is a fixed text chosen by that code.
 */

/** A database error with every internal detail removed. */
export interface SanitizedDbError {
  /** PostgreSQL SQLSTATE, SQLite result code or network error code, when recognized. */
  code?: string;
  /** Fixed, caller-safe text. */
  message: string;
}

const GENERIC = 'Database error';
const CONNECTION = 'Database connection failed';
const DUPLICATE = 'Duplicate value';
const RELATED = 'Related record constraint failed';
const INTEGRITY = 'Data integrity constraint violated';
const BUSY = 'Database is busy; retry the request';

/** SQLSTATE values with a text of their own. */
const SQLSTATES: Readonly<Record<string, string>> = {
  '23503': RELATED,
  '23505': DUPLICATE,
  '57014': 'Database query canceled',
};

/** SQLSTATE classes (first two characters); a code of any other class is dropped. */
const SQLSTATE_CLASSES: Readonly<Record<string, string>> = {
  '08': CONNECTION,
  '22': 'Invalid data value',
  '23': INTEGRITY,
  '25': GENERIC,
  '28': 'Database authentication failed',
  '3D': GENERIC,
  '3F': GENERIC,
  '40': 'Transaction conflict; retry the request',
  '42': 'Database query failed',
  '53': 'Database resources exhausted',
  '54': 'Database query failed',
  '55': GENERIC,
  '57': 'Database unavailable',
  '58': GENERIC,
  P0: GENERIC,
  XX: GENERIC,
};

const NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
]);

const SQLITE_CODE = /^SQLITE(?:_[A-Z]+)+$/;

/** Wrappers such as Drizzle's query error keep the driver error in `cause`. */
const MAX_CAUSE_DEPTH = 5;

function sqliteMessage(code: string): string {
  if (/^SQLITE_(?:BUSY|LOCKED)/.test(code)) return BUSY;
  if (/^SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)$/.test(code)) return DUPLICATE;
  if (/^SQLITE_CONSTRAINT_FOREIGNKEY$/.test(code)) return RELATED;
  if (code.startsWith('SQLITE_CONSTRAINT')) return INTEGRITY;
  return GENERIC;
}

function classify(code: string): SanitizedDbError | undefined {
  if (NETWORK_CODES.has(code)) return { code, message: CONNECTION };
  if (SQLITE_CODE.test(code)) return { code, message: sqliteMessage(code) };
  // Every SQLSTATE has a digit or is XX...; this keeps five-letter words out.
  if (!/^[0-9A-Z]{5}$/.test(code) || !/[0-9]|^XX/.test(code)) return undefined;
  const classMessage = SQLSTATE_CLASSES[code.slice(0, 2)];
  if (classMessage === undefined) return undefined;
  return { code, message: SQLSTATES[code] ?? classMessage };
}

/** Reduces any thrown value to a recognized code and a fixed message. Never throws. */
export function sanitizeDbError(error: unknown): SanitizedDbError {
  let current = error;
  try {
    for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
      if (typeof current !== 'object' || current === null) break;
      const { code, cause } = current as { code?: unknown; cause?: unknown };
      const found = typeof code === 'string' ? classify(code) : undefined;
      if (found) return found;
      current = cause;
    }
  } catch {
    // A hostile getter or proxy: answer with the generic result.
  }
  return { message: GENERIC };
}

/** {@link sanitizeDbError} as one line: `message (code)`, or `message` without a code. */
export function redactDbError(error: unknown): string {
  const { code, message } = sanitizeDbError(error);
  return code ? `${message} (${code})` : message;
}
