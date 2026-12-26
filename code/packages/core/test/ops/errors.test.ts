import { describe, expect, it } from 'vitest';
import {
  CsrfError,
  LocalUserConflictError,
  LocalUserNotFoundError,
  LocalUserReadOnlyError,
} from '../../src/auth/index.js';
import {
  BodyTooLargeError,
  InvalidJsonError,
  PublicError,
PUBLIC_ERROR_SYMBOL,
  UiDisabledError,
  apiError,
  createLogger,
  json,
  publicError,
} from '../../src/ops/index.js';
import { jsonResponse } from '../../src/ops/response.js';
import { SecretStoreError } from '../../src/secrets/index.js';
import { InvalidCursorError } from '../../src/db/cursor.js';
import { ConfigLockedError } from '../../src/config/manager.js';

describe('ops/response json()', () => {
  it('returns JSON with content-type and cache-control: no-store', async () => {
    const res = json({ ok: true }, 201);
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it('keeps jsonResponse as an alias of json', async () => {
    const res = jsonResponse({ alias: true }, 202);
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({ alias: true });
  });
});

describe('ops/errors apiError() & publicError()', () => {
it.each([
[new InvalidCursorError(), 400, 'invalid_cursor'],
[new ConfigLockedError(), 409, 'config_locked'],
] as const)('publicError maps %s to %i %s', async (err, status, code) => {
const res = publicError(err);
expect(res.status).toBe(status);
expect(res.headers.get('cache-control')).toBe('no-store');
await expect(res.json()).resolves.toEqual({ error: code, message: err.message });
});

it('publicError accepts a marked custom service error', async () => {
class ServiceError extends Error {
readonly [PUBLIC_ERROR_SYMBOL] = true as const;
readonly status = 429;
readonly code = 'service_busy';
readonly retryAfter = 3;
}
const res = publicError(new ServiceError('Try later'));
expect(res.status).toBe(429);
expect(res.headers.get('retry-after')).toBe('3');
await expect(res.json()).resolves.toEqual({ error: 'service_busy', message: 'Try later' });
});

it('publicError hides unmarked status and code properties', async () => {
const lines: string[] = [];
const logger = createLogger('test-svc', { sink: (line) => lines.push(line) });
const err = Object.assign(new Error('Private detail'), { status: 400, code: 'x' });
const res = publicError(err, { logger, requestId: 'req-unmarked' });
expect(res.status).toBe(500);
await expect(res.json()).resolves.toEqual({
error: 'internal_error', message: 'Internal error', requestId: 'req-unmarked',
});
expect(lines).toHaveLength(1);
});
  it('apiError returns {error, message} with no-store and optional Retry-After header', async () => {
    const res = apiError(429, 'rate_limited', 'Too many requests', { retryAfter: 12 });
    expect(res.status).toBe(429);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('retry-after')).toBe('12');
    await expect(res.json()).resolves.toEqual({
      error: 'rate_limited',
      message: 'Too many requests',
    });
  });

  it('publicError keeps PublicError status, code, message, and Retry-After header', async () => {
    const err = new PublicError(503, 'upstream_busy', 'Try again shortly', { retryAfter: 7 });
    const res = publicError(err);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('retry-after')).toBe('7');
    await expect(res.json()).resolves.toEqual({
      error: 'upstream_busy',
      message: 'Try again shortly',
    });
  });

  it('publicError hides database error details and logs redacted detail with matching requestId', async () => {
    const lines: string[] = [];
    const logger = createLogger('test-svc', {
      sink: (line) => lines.push(line),
      now: () => new Date('2026-12-25T00:00:00.000Z'),
    });

    const dbErr = new Error(
      'connection failed to postgres://appuser:supersecret@db.example.test:5432/prod',
    );
    const res = publicError(dbErr, { logger });

    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('internal_error');
    expect(body.message).toBe('Internal error');
    expect(typeof body.requestId).toBe('string');
    expect((body.requestId as string).length).toBeGreaterThan(0);

    const serializedBody = JSON.stringify(body);
    expect(serializedBody).not.toContain('postgres://');
    expect(serializedBody).not.toContain('supersecret');
    expect(serializedBody).not.toContain('db.example.test');

    expect(lines).toHaveLength(1);
    const logRecord = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(logRecord.level).toBe('error');
    expect(logRecord.requestId).toBe(body.requestId);
    expect(lines[0]).not.toContain('supersecret');
    expect(lines[0]).toContain('[REDACTED]');
    expect(lines[0]).toContain('db.example.test');
  });

  it('uses caller-supplied requestId in both log and reply', async () => {
    const lines: string[] = [];
    const logger = createLogger('test-svc', { sink: (line) => lines.push(line) });

    const res = publicError(new Error('boom'), { logger, requestId: 'req-abc-123' });
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: 'internal_error',
      message: 'Internal error',
      requestId: 'req-abc-123',
    });

    expect(lines).toHaveLength(1);
    const logRecord = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(logRecord.requestId).toBe('req-abc-123');
  });

  it('legacyFields copies the message to old field names', async () => {
    const res1 = apiError(400, 'bad_request', 'Invalid email', {
      legacyFields: ['detail', 'error_description'],
    });
    expect(res1.status).toBe(400);
    await expect(res1.json()).resolves.toEqual({
      error: 'bad_request',
      message: 'Invalid email',
      detail: 'Invalid email',
      error_description: 'Invalid email',
    });

    const res2 = publicError(new PublicError(404, 'not_found', 'Missing item'), {
      legacyFields: ['detail'],
    });
    expect(res2.status).toBe(404);
    await expect(res2.json()).resolves.toEqual({
      error: 'not_found',
      message: 'Missing item',
      detail: 'Missing item',
    });

    const lines: string[] = [];
    const logger = createLogger('test-svc', { sink: (line) => lines.push(line) });
    const res3 = publicError(new Error('secret db failure'), {
      logger,
      requestId: 'req-legacy',
      legacyFields: ['detail'],
    });
    expect(res3.status).toBe(500);
    await expect(res3.json()).resolves.toEqual({
      error: 'internal_error',
      message: 'Internal error',
      requestId: 'req-legacy',
      detail: 'Internal error',
    });
  });

  it('publicError maps BodyTooLargeError to 413 payload_too_large with Cache-Control: no-store', async () => {
    const res = publicError(new BodyTooLargeError(10, 20));
    expect(res.status).toBe(413);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({
      error: 'payload_too_large',
      message: 'Request body exceeds the 10-byte limit',
    });
  });

  it('publicError maps all caller-facing status+code errors in core', async () => {
    const cases = [
      {
        err: new InvalidJsonError('Malformed JSON'),
        status: 400,
        code: 'invalid_json',
        message: 'Malformed JSON',
      },
      {
        err: new UiDisabledError(),
        status: 404,
        code: 'ui_disabled',
        message: 'Web UI is disabled (UI_ENABLED=false). Use the REST API or MCP endpoint.',
      },
      {
        err: new CsrfError('csrf_rejected', 'Cross-site request rejected'),
        status: 403,
        code: 'csrf_rejected',
        message: 'Cross-site request rejected',
      },
      {
        err: new LocalUserConflictError(),
        status: 409,
        code: 'conflict',
        message: 'Username already exists',
      },
      {
        err: new LocalUserNotFoundError(),
        status: 404,
        code: 'not_found',
        message: 'Local user not found',
      },
      {
        err: new LocalUserReadOnlyError(),
        status: 403,
        code: 'read_only_user',
        message: 'The env break-glass local admin is read-only; change LOCAL_ADMIN_* instead',
      },
    ];

    for (const tc of cases) {
      const res = publicError(tc.err);
      expect(res.status).toBe(tc.status);
      expect(res.headers.get('cache-control')).toBe('no-store');
      await expect(res.json()).resolves.toEqual({
        error: tc.code,
        message: tc.message,
      });
    }
  });

  it('publicError preserves retryAfter on caller-facing errors when present', async () => {
    const err = Object.assign(new BodyTooLargeError(10, 20), { retryAfter: 15 });
    const res = publicError(err);
    expect(res.status).toBe(413);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('retry-after')).toBe('15');
    await expect(res.json()).resolves.toEqual({
      error: 'payload_too_large',
      message: 'Request body exceeds the 10-byte limit',
    });
  });

  it('publicError does not expose internal SecretStoreError even when status is set', async () => {
    const lines: string[] = [];
    const logger = createLogger('test-svc', { sink: (line) => lines.push(line) });
    const err = new SecretStoreError('auth_failed', 'OpenBao request denied with status 403', {
      status: 403,
    });
    const res = publicError(err, { logger, requestId: 'req-secret-1' });
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({
      error: 'internal_error',
      message: 'Internal error',
      requestId: 'req-secret-1',
    });
    expect(lines).toHaveLength(1);
  });
});
