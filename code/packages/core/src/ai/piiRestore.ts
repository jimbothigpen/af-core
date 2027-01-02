/**
 * The `pii_guard` protocol and the way back from its placeholders. `scrubPii` of
 * `@agent-fabric/models` and the agent runner share it. A mapping holds the real
 * values: keep it in memory, and never store or log it.
 */

export class PiiUnavailableError extends Error {
  constructor() {
    super('PII guard unavailable and fail-closed mode is enabled.');
    this.name = 'PiiUnavailableError';
  }
}

export const PII_GUARD_SYSTEM_PROMPT =
  'Detect and redact personally identifiable information (emails, phone numbers, SSNs, street addresses, credit cards, API keys/passwords, personal full names tied to private records) from the user text. Replace each item with a placeholder in square brackets such as [EMAIL_1] and leave all other text exactly as it is. Preserve search intent. Return ONLY valid JSON: {"redactedText":"...","hadPii":boolean,"entityTypes":["..."]}.';

export interface PiiGuardReply {
  text: string;
  redacted: boolean;
  entityTypes: string[];
}

/** Reads a guard model's answer for `text`. Throws on an unusable one; the error never quotes it. */
export function parsePiiGuardReply(rawContent: unknown, text: string): PiiGuardReply {
  if (typeof rawContent !== 'string' || rawContent.trim() === '') {
    throw new Error('Empty PII guard response');
  }
  let parsed: { redactedText?: unknown; hadPii?: unknown; entityTypes?: unknown };
  try {
    const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawContent) as typeof parsed;
  } catch {
    // The parser's own message quotes the answer, which may hold the values.
    throw new Error('Invalid PII guard response: not JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid PII guard response: expected JSON object');
  }
  if (typeof parsed.hadPii !== 'boolean') {
    throw new Error('Invalid PII guard response: missing boolean hadPii');
  }
  const redactedText = typeof parsed.redactedText === 'string' ? parsed.redactedText.trim() : '';
  if (parsed.hadPii) {
    if (!redactedText) {
      throw new Error('Invalid PII guard response: hadPii is true without non-empty redactedText');
    }
    if (redactedText === text.trim()) {
      throw new Error('Invalid PII guard response: hadPii is true with unchanged redactedText');
    }
  }
  return {
    text: redactedText || text,
    redacted: parsed.hadPii,
    entityTypes: Array.isArray(parsed.entityTypes) ? parsed.entityTypes.map(String) : [],
  };
}

/** Text that reads as a placeholder, e.g. `[EMAIL_1]`. */
export const PII_PLACEHOLDER_PATTERN = /\[[A-Z][A-Z0-9_ -]{0,40}\]|<[A-Z][A-Z0-9_ -]{0,40}>/g;

export interface PiiSpan {
  /** The guard's placeholder for this part. */
  placeholder: string;
  /** Position of the replaced value in the original text. */
  start: number;
  end: number;
}

/**
 * Where in `original` the guard put its placeholders, found from the text it left
 * unchanged. `null` when that is not certain: the guard changed other words, or
 * two placeholders can be split in more than one way.
 */
export function locatePiiSpans(original: string, redacted: string): PiiSpan[] | null {
  const lead = original.length - original.trimStart().length;
  const source = original.trim();
  const target = redacted.trim();
  const own = [...target.matchAll(PII_PLACEHOLDER_PATTERN)].filter((match) => !source.includes(match[0]));
  if (own.length === 0) return null;
  const between: string[] = [];
  let from = 0;
  for (const match of own) {
    between.push(target.slice(from, match.index));
    from = match.index + match[0].length;
  }
  between.push(target.slice(from));
  const head = between[0]!;
  const tail = between.at(-1)!;
  const limit = source.length - tail.length;
  if (!source.startsWith(head) || !source.endsWith(tail) || limit <= head.length) return null;

  // The leftmost and the rightmost split must agree, else the split is a guess.
  const left: PiiSpan[] = [];
  let start = head.length;
  for (let i = 1; i < own.length; i += 1) {
    const text = between[i]!;
    const at = text ? source.indexOf(text, start + 1) : -1;
    if (at < 0 || at + text.length >= limit) return null;
    left.push({ placeholder: own[i - 1]![0], start, end: at });
    start = at + text.length;
  }
  left.push({ placeholder: own.at(-1)![0], start, end: limit });
  let end = limit;
  for (let i = own.length - 1; i > 0; i -= 1) {
    const text = between[i]!;
    const at = source.lastIndexOf(text, end - 1 - text.length);
    if (at + text.length !== left[i]!.start) return null;
    end = at;
  }
  return left.map((span) => ({ ...span, start: span.start + lead, end: span.end + lead }));
}

/**
 * Placeholder to real value. Empty when it cannot be derived; a placeholder that
 * stands for two values, or that the original already held, is left out.
 */
export function piiRestoreMapping(original: string, redacted: string): Record<string, string> {
  const values = new Map<string, string | null>();
  for (const { placeholder, start, end } of locatePiiSpans(original, redacted) ?? []) {
    const value = original.slice(start, end);
    const known = values.get(placeholder);
    values.set(placeholder, known === undefined || known === value ? value : null);
  }
  return Object.fromEntries([...values].filter((entry): entry is [string, string] => entry[1] !== null));
}

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface PiiStreamRestorer {
  /** The restored text that is safe to send; the start of a possible placeholder is held back. */
  push(chunk: string): string;
  /** What is still held, at the end of the stream. */
  flush(): string;
}

export interface PiiRestorer {
  /** Puts the real values back. A placeholder that is not in the mapping stays. */
  restore(text: string): string;
  /** As `restore`, for JSON text: the values are escaped for a JSON string. */
  restoreJson(text: string): string;
  /** For a streamed reply, where a placeholder may be split over chunks. */
  stream(): PiiStreamRestorer;
}

export function createPiiRestorer(mapping: Readonly<Record<string, string>>): PiiRestorer {
  const values = new Map(Object.entries(mapping));
  const placeholders = [...values.keys()].sort((a, b) => b.length - a.length);
  const pattern = placeholders.length ? new RegExp(placeholders.map(escapeRegExp).join('|'), 'g') : undefined;
  const replace = (text: string, write: (value: string) => string): string =>
    pattern ? text.replace(pattern, (found) => write(values.get(found)!)) : text;
  const restore = (text: string): string => replace(text, (value) => value);
  return {
    restore,
    restoreJson: (text) => replace(text, (value) => JSON.stringify(value).slice(1, -1)),
    stream() {
      let held = '';
      return {
        push(chunk) {
          const text = held + chunk;
          let cut = text.length;
          for (let at = Math.max(0, text.length - (placeholders[0]?.length ?? 0) + 1); at < text.length; at += 1) {
            const rest = text.slice(at);
            if (placeholders.some((one) => one.length > rest.length && one.startsWith(rest))) {
              cut = at;
              break;
            }
          }
          held = text.slice(cut);
          return restore(text.slice(0, cut));
        },
        flush() {
          const rest = held;
          held = '';
          return rest;
        },
      };
    },
  };
}
