/**
 * Output budgeting for `@agent-fabric/core/mcp`.
 *
 * Tool results are serialized as compact JSON and capped by a deterministic
 * `maxOutputChars` budget. When a payload exceeds the budget it is replaced by
 * a stable envelope `{ truncated: true, note, preview }` whose serialized size
 * never exceeds the budget, so clients always receive valid JSON of a bounded
 * length.
 */

/** Default tool output budget in characters. */
export const DEFAULT_MAX_OUTPUT_CHARS = 24_000;

export interface OutputBudgetResult {
  /** Text to return to the client (already within budget). */
  text: string;
  /** True when the payload was trimmed to fit the budget. */
  truncated: boolean;
  /** Length of the untrimmed payload in characters. */
  originalChars: number;
}

/**
 * Serializes a value to compact JSON (no added whitespace).
 *
 * Strings are returned verbatim so a tool can emit plain text or Markdown.
 * Non-serializable values degrade to a small JSON error object instead of
 * throwing.
 */
export function compactJson(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  } catch {
    return JSON.stringify({ error: 'unserializable_output', type: typeof value });
  }
}

function truncationNote(originalChars: number, keptChars: number): string {
  return `Output truncated: kept ${keptChars} of ${originalChars} characters.`;
}

/**
 * Applies the deterministic `maxOutputChars` budget to a tool result.
 *
 * Within budget the compact serialization is returned untouched. Over budget,
 * the largest prefix of the payload that still fits inside the envelope is
 * retained, so the same input always produces the same output.
 */
export function applyOutputBudget(value: unknown, maxChars: number = DEFAULT_MAX_OUTPUT_CHARS): OutputBudgetResult {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError(`maxOutputChars must be a positive integer, received ${String(maxChars)}`);
  }

  const raw = compactJson(value);
  if (raw.length <= maxChars) {
    return { text: raw, truncated: false, originalChars: raw.length };
  }

  const envelope = { truncated: true, note: '', preview: '' };
  const build = (kept: number): string => {
    envelope.preview = raw.slice(0, kept);
    envelope.note = truncationNote(raw.length, kept);
    return JSON.stringify(envelope);
  };

  // If the smallest envelope already exceeds the budget, hard-slice it.
  const minimal = build(0);
  if (minimal.length > maxChars) {
    return { text: minimal.slice(0, maxChars), truncated: true, originalChars: raw.length };
  }

  // Binary search the longest preview prefix whose envelope fits the budget.
  let low = 0;
  let high = raw.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (build(mid).length <= maxChars) low = mid;
    else high = mid - 1;
  }

  return { text: build(low), truncated: true, originalChars: raw.length };
}
