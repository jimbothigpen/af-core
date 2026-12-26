import { describe, expect, it } from 'vitest';
import { InvalidCursorError } from '../../src/db/cursor.js';
import { publicError } from '../../src/ops/errors.js';
import { paginate } from '../../src/mcp/paginate.js';

describe('paginate', () => {
  it('returns an empty page without nextCursor for an empty list', () => {
    const page = paginate([]);
    expect(page).toEqual({ items: [] });
    expect('nextCursor' in page).toBe(false);
  });

  it('returns all items without nextCursor when they fit in one page', () => {
    const items = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const page = paginate(items, { maxChars: 200 });
    expect(page).toEqual({ items });
    expect('nextCursor' in page).toBe(false);
  });

  it('paginates 500 items over several pages within maxChars', () => {
    const items = Array.from({ length: 500 }, (_, i) => ({
      id: i,
      name: `item-${String(i).padStart(3, '0')}`,
    }));
    const maxChars = 500;
    const collected: typeof items = [];
    let cursor: string | undefined;
    let pages = 0;

    do {
      const page = paginate(items, { cursor, maxChars });
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(maxChars);
      collected.push(...page.items);
      cursor = page.nextCursor;
      pages += 1;
      if (!cursor) {
        expect('nextCursor' in page).toBe(false);
      }
    } while (cursor !== undefined);

    expect(pages).toBeGreaterThan(1);
    expect(collected).toEqual(items);
  });

  it('throws RangeError when a single item is larger than a page', () => {
    const huge = { id: 0, payload: 'x'.repeat(500) };
    expect(() => paginate([huge], { maxChars: 200 })).toThrow(RangeError);
  });

  it('throws RangeError when budget is below 200 characters', () => {
    expect(() => paginate([1, 2, 3], { maxChars: 199 })).toThrow(RangeError);
    expect(() => paginate([1, 2, 3], { maxChars: 0 })).toThrow(RangeError);
    expect(() => paginate([1, 2, 3], { maxChars: -5 })).toThrow(RangeError);
    expect(() => paginate([1, 2, 3], { maxChars: 200.5 })).toThrow(RangeError);
  });

  it.each(['not-a-cursor', '-1', '9007199254740992'])('throws the shared public InvalidCursorError for %s', async (cursor) => {
    let caught: unknown;
    try {
      paginate([1, 2, 3], { cursor });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InvalidCursorError);
    const response = publicError(caught);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_cursor' });
  });
});
