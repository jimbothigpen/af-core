import { describe, expect, it } from 'vitest';
import { redactDbError, sanitizeDbError } from '../../src/db/index.js';

const URL = 'postgres://app_user:s3cretpw@db.example.com:5432/appdb';
const SQL = 'insert into "af_users" ("email") values ($1)';
const LEAKS = [
  's3cretpw', 'app_user', 'db.example.com', 'appdb', 'postgres://', 'insert into', 'select',
  'af_users', 'email', 'af_users_email_key', 'alice@example.com', '192.0.2.5', '/var/lib',
];

function expectClean(input: unknown): void {
  const output = `${JSON.stringify(sanitizeDbError(input))} ${redactDbError(input)}`;
  for (const leak of LEAKS) expect(output).not.toContain(leak);
}

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), {
    code,
    detail: 'Key (email)=(alice@example.com) already exists.',
    hint: `connect with ${URL}`,
    schema: 'public',
    table: 'af_users',
    column: 'email',
    constraint: 'af_users_email_key',
    query: SQL,
    where: SQL,
  });
}

describe('database error sanitizer', () => {
  it('keeps the SQLSTATE of a pg error and drops every internal detail', () => {
    const error = pgError('23505', 'duplicate key value violates unique constraint "af_users_email_key"');
    expect(sanitizeDbError(error)).toEqual({ code: '23505', message: 'Duplicate value' });
    expect(redactDbError(error)).toBe('Duplicate value (23505)');
    expectClean(error);
  });

  it.each([
    ['23503', 'Related record constraint failed'],
    ['23502', 'Data integrity constraint violated'],
    ['22P02', 'Invalid data value'],
    ['28P01', 'Database authentication failed'],
    ['08006', 'Database connection failed'],
    ['40001', 'Transaction conflict; retry the request'],
    ['53300', 'Database resources exhausted'],
    ['57014', 'Database query canceled'],
    ['57P01', 'Database unavailable'],
    ['42P01', 'Database query failed'],
    ['XX000', 'Database error'],
  ])('maps SQLSTATE %s to a fixed message', (code, message) => {
    const error = pgError(code, `relation "af_users" failed on ${URL}: ${SQL}`);
    expect(sanitizeDbError(error)).toEqual({ code, message });
    expectClean(error);
  });

  it.each([
    ['SQLITE_CONSTRAINT_UNIQUE', 'UNIQUE constraint failed: af_users.email', 'Duplicate value'],
    ['SQLITE_CONSTRAINT_PRIMARYKEY', 'UNIQUE constraint failed: af_users.email', 'Duplicate value'],
    ['SQLITE_CONSTRAINT_FOREIGNKEY', 'FOREIGN KEY constraint failed', 'Related record constraint failed'],
    ['SQLITE_CONSTRAINT_NOTNULL', 'NOT NULL constraint failed: af_users.email', 'Data integrity constraint violated'],
    ['SQLITE_BUSY', 'database is locked', 'Database is busy; retry the request'],
    ['SQLITE_CANTOPEN', 'unable to open /var/lib/appdb.sqlite', 'Database error'],
  ])('sanitizes the SQLite error %s', (code, raw, message) => {
    const error = Object.assign(new Error(raw), { name: 'SqliteError', code });
    expect(sanitizeDbError(error)).toEqual({ code, message });
    expectClean(error);
  });

  it('finds the code on the cause of a query wrapper', () => {
    const error = new Error(`Failed query: ${SQL}\nparams: alice@example.com`, {
      cause: pgError('23505', 'duplicate key'),
    });
    expect(sanitizeDbError(error)).toEqual({ code: '23505', message: 'Duplicate value' });
    expectClean(error);
  });

  it('maps a network error code to a connection failure', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED 192.0.2.5:5432'), { code: 'ECONNREFUSED' });
    expect(sanitizeDbError(error)).toEqual({ code: 'ECONNREFUSED', message: 'Database connection failed' });
    expectClean(error);
  });

  it.each(['af_users', 'USERS', 'email', URL, 'SQLITE_af_users', 23505])(
    'drops the unrecognized code %s',
    (code) => {
      const error = Object.assign(new Error(SQL), { code });
      expect(sanitizeDbError(error)).toEqual({ message: 'Database error' });
      expectClean(error);
    },
  );

  it.each([undefined, null, 42, true, `${URL} ${SQL}`, { message: SQL, detail: URL }, []])(
    'returns a generic result for the non-Error input %j',
    (input) => {
      expect(sanitizeDbError(input)).toEqual({ message: 'Database error' });
      expect(redactDbError(input)).toBe('Database error');
      expectClean(input);
    },
  );

  it('never throws on a cyclic cause or a throwing property', () => {
    const cyclic = new Error(SQL);
    cyclic.cause = cyclic;
    const hostile = Object.defineProperty({}, 'code', {
      get: () => {
        throw new Error(URL);
      },
    });
    expect(sanitizeDbError(cyclic)).toEqual({ message: 'Database error' });
    expect(sanitizeDbError(hostile)).toEqual({ message: 'Database error' });
  });
});
