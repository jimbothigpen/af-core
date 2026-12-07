import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  applyOutputBudget,
  compactJson,
} from '../../src/mcp/budget.js';

describe('compactJson', () => {
  it('serializes objects without added whitespace', () => {
    expect(compactJson({ a: 1, b: [1, 2] })).toBe('{"a":1,"b":[1,2]}');
  });

  it('returns strings verbatim', () => {
    expect(compactJson('# Markdown\nbody')).toBe('# Markdown\nbody');
  });

  it('degrades unserializable values to a JSON error object', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(JSON.parse(compactJson(cyclic))).toEqual({
      error: 'unserializable_output',
      type: 'object',
    });
  });
});

describe('applyOutputBudget', () => {
  it('returns the payload untouched when within budget', () => {
    const result = applyOutputBudget({ ok: true }, 100);
    expect(result).toEqual({ text: '{"ok":true}', truncated: false, originalChars: 11 });
  });

  it('defaults to the documented budget', () => {
    const text = 'x'.repeat(DEFAULT_MAX_OUTPUT_CHARS + 10);
    expect(applyOutputBudget(text).truncated).toBe(true);
  });

  it('wraps oversized payloads in a truncated envelope that fits the budget', () => {
    const budget = 200;
    const payload = 'y'.repeat(5_000);
    const result = applyOutputBudget(payload, budget);
    expect(result.truncated).toBe(true);
    expect(result.originalChars).toBe(5_000);
    expect(result.text.length).toBeLessThanOrEqual(budget);
    const parsed = JSON.parse(result.text) as { truncated: boolean; note: string; preview: string };
    expect(parsed.truncated).toBe(true);
    expect(parsed.preview.startsWith('yyyy')).toBe(true);
    expect(parsed.note).toContain('Output truncated');
    expect(payload.startsWith(parsed.preview)).toBe(true);
  });

  it('is deterministic for identical input and budget', () => {
    const payload = JSON.stringify({ rows: Array.from({ length: 500 }, (_, i) => ({ i })) });
    expect(applyOutputBudget(payload, 300)).toEqual(applyOutputBudget(payload, 300));
  });

  it('hard-slices when the budget cannot hold even the empty envelope', () => {
    const result = applyOutputBudget('z'.repeat(1_000), 5);
    expect(result.truncated).toBe(true);
    expect(result.text).toBe('{"tru');
    expect(result.text.length).toBe(5);
  });

  it('rejects non-positive or fractional budgets', () => {
    expect(() => applyOutputBudget('x', 0)).toThrow(RangeError);
    expect(() => applyOutputBudget('x', -1)).toThrow(RangeError);
    expect(() => applyOutputBudget('x', 1.5)).toThrow(RangeError);
  });
});
