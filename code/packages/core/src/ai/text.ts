import { getEncoding, type Tiktoken } from 'js-tiktoken';

const splitRegex = /(?<=\. |\n|! |\? |; |:\s|\d+\.\s|- |\* )/g;

let cachedEncoder: Tiktoken | null = null;

function getEncoder(): Tiktoken {
  if (!cachedEncoder) {
    cachedEncoder = getEncoding('cl100k_base');
  }
  return cachedEncoder;
}

/** Returns the cl100k_base token count for `text`, falling back to char/4 on error. */
export function getTokenCount(text: string): number {
  try {
    return getEncoder().encode(text).length;
  } catch {
    return Math.ceil(text.length / 4);
  }
}

function splitOversizedSegment(segment: string, maxTokens: number): string[] {
  if (maxTokens <= 0) return [segment];
  try {
    const enc = getEncoder();
    const tokens = enc.encode(segment);
    if (tokens.length <= maxTokens) return [segment];
    const parts: string[] = [];
    for (let i = 0; i < tokens.length; i += maxTokens) {
      parts.push(enc.decode(tokens.slice(i, i + maxTokens)));
    }
    return parts.filter(Boolean);
  } catch {
    const approxChars = Math.max(1, maxTokens * 4);
    const parts: string[] = [];
    for (let i = 0; i < segment.length; i += approxChars) {
      parts.push(segment.slice(i, i + approxChars));
    }
    return parts.filter(Boolean);
  }
}

/**
 * Splits `text` into sentence-aware chunks bounded by `maxTokens` with
 * `overlapTokens` of preceding context.
 */
export function splitText(
  text: string,
  maxTokens = 512,
  overlapTokens = 64,
): string[] {
  const safeMaxTokens = Number.isFinite(maxTokens) ? Math.max(1, Math.floor(maxTokens)) : 512;
  const normalizedOverlap = Number.isFinite(overlapTokens) ? Math.floor(overlapTokens) : 64;
  const safeOverlapTokens = Math.max(0, Math.min(normalizedOverlap, safeMaxTokens - 1));

  const rawSegments = text.split(splitRegex).filter(Boolean);
  if (rawSegments.length === 0) {
    return [];
  }

  // Break any oversized segment so the chunking loop is guaranteed to advance
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (getTokenCount(seg) > safeMaxTokens) {
      segments.push(...splitOversizedSegment(seg, safeMaxTokens));
    } else {
      segments.push(seg);
    }
  }

  const segmentTokenCounts = segments.map(getTokenCount);
  const result: string[] = [];

  let chunkStart = 0;

  while (chunkStart < segments.length) {
    let chunkEnd = chunkStart;
    let currentTokenCount = 0;

    while (chunkEnd < segments.length && currentTokenCount < safeMaxTokens) {
      const nextCount = segmentTokenCounts[chunkEnd] ?? 0;
      if (chunkEnd > chunkStart && currentTokenCount + nextCount > safeMaxTokens) {
        break;
      }

      currentTokenCount += nextCount;
      chunkEnd++;
    }

    // Defensive guarantee of forward progress
    if (chunkEnd === chunkStart) {
      chunkEnd = chunkStart + 1;
    }

    let overlapBeforeStart = Math.max(0, chunkStart - 1);
    let overlapBeforeTokenCount = 0;

    while (
      overlapBeforeStart >= 0 &&
      overlapBeforeTokenCount < safeOverlapTokens
    ) {
      const prevCount = segmentTokenCounts[overlapBeforeStart] ?? 0;
      if (overlapBeforeTokenCount + prevCount > safeOverlapTokens) {
        break;
      }

      overlapBeforeTokenCount += prevCount;
      overlapBeforeStart--;
    }

    const overlapStartIndex = Math.max(0, overlapBeforeStart + 1);

    const overlapBeforeContent = segments
      .slice(overlapStartIndex, chunkStart)
      .join('');

    const chunkContent = segments.slice(chunkStart, chunkEnd).join('');

    result.push(overlapBeforeContent + chunkContent);

    chunkStart = chunkEnd;
  }

  return result;
}
