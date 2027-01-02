import { describe, expect, it } from 'vitest';
import { createLogger, publicError, redactSensitiveFields } from '../../src/ops/index.js';

const SQL = 'select "id" from "sessions" where "sessions"."token_hash" = $1';
const HASH = 'f3a9c1d2e4b5a6978877665544332211';

/** The shape of drizzle's query error; deliberately not drizzle's class. */
class QueryError extends Error {
  readonly query = SQL;
  readonly params = [HASH];
  constructor() {
    super(`Failed query: ${SQL}\nparams: ${HASH}`, { cause: new Error('connection terminated') });
  }
}

function logged(msg: string, fields?: Record<string, unknown>): string {
  const lines: string[] = [];
  createLogger('svc', { sink: (line) => lines.push(line) }).error(msg, fields);
  expect(lines).toHaveLength(1);
  return lines[0]!;
}

function expectClean(output: string): void {
  expect(output).not.toContain('sessions');
  expect(output).not.toContain(HASH);
  expect(output).toContain('[REDACTED]');
}

describe('createLogger and failed database queries', () => {
  const error = new QueryError();

  it.each([
    ['an Error field', { error }],
    ['a nested Error', { context: { list: [{ error }] } }],
    ['the message string', { detail: error.message }],
    ['the stack string', { detail: error.stack }],
    ['a wrapping message', { error: new Error(`save failed: ${error.message}`, { cause: error }) }],
    ['a plain copy with cause', { error: { message: error.message, cause: { query: SQL, params: [HASH] } } }],
    ['a query + params object', { failed: { query: SQL, params: [HASH] } }],
    ['a query + params class instance', { failed: new (class { query = SQL; params = [HASH]; })() }],
    ['top-level query and params fields', { query: SQL, params: [HASH] }],
  ])('redacts %s', (_name, fields) => {
    expectClean(logged('save failed', fields));
  });

  it('redacts the record message', () => {
    expectClean(logged(error.message));
  });

  it('keeps the text before the failed query and unrelated query fields', () => {
    expect(logged('x', { detail: `save failed: ${error.message}` })).toContain('save failed: Failed query: [REDACTED]');
    expect(redactSensitiveFields({ query: 'weather', params: { q: 1 } })).toEqual({ query: 'weather', params: { q: 1 } });
  });
});

describe('publicError and failed database queries', () => {
  it.each([
    ['an Error', new QueryError()],
    ['a query + params object', { message: new QueryError().message, query: SQL, params: [HASH] }],
    ['a string', new QueryError().message],
  ])('logs %s to a custom logger without SQL or parameters', async (_name, thrown) => {
    const calls: unknown[] = [];
    const res = publicError(thrown, {
      logger: { error: (msg, fields) => calls.push([msg, fields]) },
      logMessage: new QueryError().message,
    });
    expect(res.status).toBe(500);
    expectClean(JSON.stringify(calls));
  });
});
