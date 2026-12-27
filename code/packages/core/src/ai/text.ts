import { getEncoding, type Tiktoken } from 'js-tiktoken';

const splitRegex = /(?<=\. |\n|! |\? |; |:\s|\d+\.\s|- |\* )/g;
/** A run of one kind of character is encoded in pieces of this size: the encoder's time grows with its square. */
const PIECE_CHARS = 32;
const LONG_RUN_RE = /\p{L}{65,}|[^\s\p{L}\p{N}]{65,}|\s{65,}/gu;

let cachedEncoder: Tiktoken | null = null;

function getEncoder(): Tiktoken {
  if (!cachedEncoder) {
    cachedEncoder = getEncoding('cl100k_base');
  }
  return cachedEncoder;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function cutIntoPieces(text: string): string[] {
  const chars = Array.from(text);
  const pieces: string[] = [];
  for (let i = 0; i < chars.length; i += PIECE_CHARS) {
    pieces.push(chars.slice(i, i + PIECE_CHARS).join(''));
  }
  return pieces;
}

/** Cuts only the long runs of `text` into short pieces, never inside a surrogate pair; the rest stays whole. */
function splitLongRuns(text: string): string[] {
  const pieces: string[] = [];
  let last = 0;
  for (const match of text.matchAll(LONG_RUN_RE)) {
    if (match.index > last) pieces.push(text.slice(last, match.index));
    for (const piece of cutIntoPieces(match[0])) pieces.push(piece);
    last = match.index + match[0].length;
  }
  if (last < text.length) pieces.push(text.slice(last));
  return pieces;
}

function countTokens(enc: Tiktoken, text: string): number {
  return splitLongRuns(text).reduce((total, piece) => total + enc.encode(piece).length, 0);
}

function getCodePointBoundaries(text: string, start: number): number[] {
  const boundaries: number[] = [];
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    i += isHighSurrogate(code) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1)) ? 2 : 1;
    boundaries.push(i);
  }
  return boundaries;
}

interface SegmentWithCount {
  text: string;
  tokens: number;
}

function splitPieceByTokens(
  enc: Tiktoken,
  piece: string,
  maxTokens: number,
): SegmentWithCount[] {
  const pieceTokens = enc.encode(piece).length;
  if (pieceTokens <= maxTokens) {
    return [{ text: piece, tokens: pieceTokens }];
  }

  const parts: SegmentWithCount[] = [];
  let start = 0;

  while (start < piece.length) {
    const boundaries = getCodePointBoundaries(piece, start);
    let lo = 0;
    let hi = boundaries.length - 1;
    let best = boundaries[0]!;
    let bestTokens = enc.encode(piece.slice(start, best)).length;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const end = boundaries[mid]!;
      const count = enc.encode(piece.slice(start, end)).length;
      if (count <= maxTokens) {
        best = end;
        bestTokens = count;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    parts.push({ text: piece.slice(start, best), tokens: bestTokens });
    start = best;
  }

  return parts;
}

/** Returns the cl100k_base token count for `text`, falling back to char/4 on error. */
export function getTokenCount(text: string): number {
  if (text.length === 0) return 0;
  try {
    return countTokens(getEncoder(), text);
  } catch {
    return Math.ceil(text.length / 4);
  }
}

function splitOversizedSegment(
  segment: string,
  maxTokens: number,
): SegmentWithCount[] {
  if (maxTokens <= 0) {
    return [{ text: segment, tokens: getTokenCount(segment) }];
  }
  // Cut before white space, as the encoder does, so that words stay whole and the counts add up.
  const pieces = segment.split(/(?<=\S)(?=\s)/).flatMap((word) => (word.length > 64 ? cutIntoPieces(word) : [word]));
  try {
    const enc = getEncoder();
    const parts: SegmentWithCount[] = [];
    for (const piece of pieces) {
      parts.push(...splitPieceByTokens(enc, piece, maxTokens));
    }
    return parts.filter((part) => part.text.length > 0);
  } catch {
    const approxChars = Math.max(1, maxTokens * 4);
    const chars = Array.from(segment);
    const parts: SegmentWithCount[] = [];
    for (let i = 0; i < chars.length; i += approxChars) {
      const part = chars.slice(i, i + approxChars).join('');
      parts.push({ text: part, tokens: Math.ceil(part.length / 4) });
    }
    return parts;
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
  const segmentTokenCounts: number[] = [];
  for (const seg of rawSegments) {
    const count = getTokenCount(seg);
    if (count > safeMaxTokens) {
      for (const part of splitOversizedSegment(seg, safeMaxTokens)) {
        segments.push(part.text);
        segmentTokenCounts.push(part.tokens);
      }
    } else {
      segments.push(seg);
      segmentTokenCounts.push(count);
    }
  }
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
