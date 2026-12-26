/**
 * Cursor-based pagination for `@agent-fabric/core/mcp` list results.
 *
 * Slices an array of items into pages whose compact JSON representation
 * `{ items, nextCursor? }` fits within `maxChars`.
 */

import { InvalidCursorError } from '../db/cursor.js';
import { DEFAULT_MAX_OUTPUT_CHARS, assertOutputBudget, compactJson } from './budget.js';

export interface PaginateOptions {
  /** Opaque cursor returned by a previous `paginate` call. */
  cursor?: string;
  /** Maximum serialized character budget for the page. Defaults to 24,000. */
  maxChars?: number;
}

export interface PaginateResult<T> {
  /** Items included in the current page. */
  items: T[];
  /** Opaque cursor for the next page, omitted on the final page. */
  nextCursor?: string;
}

const EMPTY_ITEMS_JSON_CHARS = 12; // '{"items":[]}'.length
const NEXT_CURSOR_OVERHEAD_CHARS = 16; // ',"nextCursor":""'.length

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^\d+$/.test(cursor)) {
    throw new InvalidCursorError();
  }
  const index = Number(cursor);
  if (!Number.isSafeInteger(index)) {
    throw new InvalidCursorError();
  }
  return index;
}

function serializedItemLength(item: unknown): number {
  if (typeof item === 'string') return JSON.stringify(item).length;
  return compactJson(item).length;
}

/**
 * Returns a single page of `items` whose JSON representation fits within `maxChars`.
 *
 * Throws `InvalidCursorError` if `cursor` is invalid. Throws `RangeError` if
 * `maxChars` is below 200 or a single item cannot fit within `maxChars`.
 */
export function paginate<T>(items: readonly T[], options: PaginateOptions = {}): PaginateResult<T> {
  const maxChars = options.maxChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  assertOutputBudget(maxChars, 'maxChars');

  const startIndex = parseCursor(options.cursor);
  if (startIndex >= items.length) {
    return { items: [] };
  }

  let itemsChars = 0;
  let endIndex = startIndex;

  for (let i = startIndex; i < items.length; i += 1) {
    const itemLen = serializedItemLength(items[i]);
    const nextItemsChars = itemsChars + (endIndex > startIndex ? 1 : 0) + itemLen;
    const hasMore = i + 1 < items.length;
    const cursorChars = hasMore ? NEXT_CURSOR_OVERHEAD_CHARS + String(i + 1).length : 0;
    const totalChars = EMPTY_ITEMS_JSON_CHARS + nextItemsChars + cursorChars;

    if (totalChars > maxChars) {
      if (endIndex === startIndex) {
        throw new RangeError(
          `Item at index ${startIndex} requires ${totalChars} chars, exceeding maxChars budget of ${maxChars}`,
        );
      }
      break;
    }

    itemsChars = nextItemsChars;
    endIndex = i + 1;
  }

  const pageItems = items.slice(startIndex, endIndex);
  if (endIndex < items.length) {
    return { items: pageItems, nextCursor: String(endIndex) };
  }
  return { items: pageItems };
}
