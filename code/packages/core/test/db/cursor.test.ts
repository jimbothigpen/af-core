import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, InvalidCursorError } from '../../src/db/index.js';

describe('cursor', () => {
  it('round-trips {createdAt, id} with ISO string createdAt as base64url JSON', () => {
    const input = { createdAt: '2026-12-26T01:02:03.456Z', id: 'item-123' };
    const encoded = encodeCursor(input);

    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(encoded)).toEqual(input);
  });

  it('round-trips {createdAt, id} when createdAt is a Date', () => {
    const date = new Date('2026-12-26T01:02:03.456Z');
    const encoded = encodeCursor({ createdAt: date, id: 'item-456' });

    expect(decodeCursor(encoded)).toEqual({
      createdAt: '2026-12-26T01:02:03.456Z',
      id: 'item-456',
    });
  });

  it('throws InvalidCursorError on broken cursors', () => {
    const badCursors = [
      '',
      '   ',
      'not!valid!base64url',
      Buffer.from('not-json', 'utf8').toString('base64url'),
      Buffer.from('null', 'utf8').toString('base64url'),
      Buffer.from('[]', 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ id: 'only-id' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: 'not-a-date', id: '1' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z', id: '' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z', id: 123 }), 'utf8').toString('base64url'),
    ];

    for (const bad of badCursors) {
      expect(() => decodeCursor(bad)).toThrow(InvalidCursorError);
    }
  });
});
