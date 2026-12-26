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
});
