import { describe, expect, it } from 'vitest';

import { getTokenCount, splitText } from '../../src/ai/index.js';

describe('getTokenCount and splitText', () => {
  it('returns 0 tokens and empty array for empty text', () => {
    expect(getTokenCount('')).toBe(0);
    expect(splitText('')).toEqual([]);
  });

  it('counts tokens accurately for non-empty text', () => {
    const count = getTokenCount('Hello world, this is a test sentence.');
    expect(count).toBeGreaterThan(5);
    expect(count).toBeLessThan(20);
  });

  it('splits multi-sentence text into bounded chunks with overlap', () => {
    const sentences = Array.from(
      { length: 12 },
      (_, i) => `Sentence ${i + 1} has context. `,
    ).join('');

    const chunks = splitText(sentences, 20, 10);
    expect(chunks.length).toBeGreaterThan(2);

    // Adjacent chunks should share overlapping content from the boundary sentence
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1]!;
      const curr = chunks[i]!;
      const hasSharedSentence = prev
        .split(/(?<=\. )/)
        .some((part) => part.trim().length > 0 && curr.includes(part.trim()));
      expect(hasSharedSentence).toBe(true);
    }
  });

  it('makes forward progress on an oversized single segment without delimiters', () => {
    const hugeWord = 'abcdefghij'.repeat(60); // 600 chars, no splitRegex delimiters
    const chunks = splitText(hugeWord, 16, 4);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('').length).toBeGreaterThanOrEqual(hugeWord.length);
  });

  it('handles oversized segments without infinite looping', () => {
    const giantTokenRun = 'supercalifragilisticexpialidocious'.repeat(120);
    const chunks = splitText(giantTokenRun, 64, 8);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length > 0)).toBe(true);
  });

  it('keeps exact token counts for ordinary prose longer than 500 characters', () => {
    const prose = Array.from(
      { length: 20 },
      (_, i) =>
        `Paragraph ${i + 1}: The quick brown fox jumps over the lazy dog near the riverbank.\n`,
    ).join('');

    expect(prose.length).toBe(1551);
    expect(getTokenCount(prose)).toBe(360);
  });

  it('returns every character of an emoji-only string without spaces from splitText with overlap 0', () => {
    const emojis = '😀🚀🎉🔥✨'.repeat(120);
    const chunks = splitText(emojis, 64, 0);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(emojis);
    for (const chunk of chunks) {
      expect(chunk).not.toContain('\uFFFD');
    }
  });

  it('preserves surrogate pairs across 500-char boundaries in getTokenCount and splitText', () => {
    const straddling = 'a'.repeat(499) + '😀'.repeat(300);
    const count = getTokenCount(straddling);
    const chunks = splitText(straddling, 64, 0);

    expect(count).toBeGreaterThan(0);
    expect(chunks.join('')).toBe(straddling);
    for (const chunk of chunks) {
      expect(chunk).not.toContain('\uFFFD');
    }
  });

  it('counts and splits 200,000 repeated characters in under 2 seconds', () => {
    const repeated = 'a'.repeat(200_000);

    const countStart = performance.now();
    const count = getTokenCount(repeated);
    const countElapsedMs = performance.now() - countStart;

    const splitStart = performance.now();
    const chunks = splitText(repeated, 512, 0);
    const splitElapsedMs = performance.now() - splitStart;

    expect(count).toBeGreaterThan(0);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(repeated);
    expect(countElapsedMs).toBeLessThan(2000);
    expect(splitElapsedMs).toBeLessThan(2000);
  });
});
