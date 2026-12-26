/**
 * Opaque keyset pagination cursor helpers over `{ createdAt, id }`.
 */

import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';

export class InvalidCursorError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 400 as const;
  readonly code = 'invalid_cursor' as const;
  constructor(message = 'Invalid pagination cursor') {
    super(message);
    this.name = 'InvalidCursorError';
  }
}

export interface CursorInput {
  createdAt: Date | string;
  id: string;
}

export interface PageCursor {
  createdAt: string;
  id: string;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function normalizeCreatedAt(value: Date | string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new InvalidCursorError('Cursor createdAt must be a valid Date');
    }
    return value.toISOString();
  }
  if (typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))) {
    return value;
  }
  throw new InvalidCursorError('Cursor createdAt must be a valid Date or ISO date string');
}

/** Encodes `{ createdAt, id }` as an opaque base64url JSON cursor. */
export function encodeCursor(cursor: CursorInput): string {
  if (!cursor || typeof cursor !== 'object') {
    throw new InvalidCursorError('Cursor payload must be an object');
  }
  if (typeof cursor.id !== 'string' || cursor.id.length === 0) {
    throw new InvalidCursorError('Cursor id must be a non-empty string');
  }
  const payload: PageCursor = {
    createdAt: normalizeCreatedAt(cursor.createdAt),
    id: cursor.id,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/** Decodes an opaque base64url JSON cursor into `{ createdAt, id }`. */
export function decodeCursor(cursor: string): PageCursor {
  if (typeof cursor !== 'string' || cursor.length === 0 || !BASE64URL_RE.test(cursor)) {
    throw new InvalidCursorError();
  }

  let parsed: unknown;
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    throw new InvalidCursorError();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidCursorError();
  }

  const record = parsed as Record<string, unknown>;
  const { createdAt, id } = record;
  if (
    typeof createdAt !== 'string' ||
    createdAt.length === 0 ||
    Number.isNaN(Date.parse(createdAt)) ||
    typeof id !== 'string' ||
    id.length === 0
  ) {
    throw new InvalidCursorError();
  }

  return { createdAt, id };
}
