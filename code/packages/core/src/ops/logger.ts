/**
 * Structured JSON logger for `@agent-fabric/core/ops`.
 *
 * Every record is a single-line JSON object with the stable keys `ts`, `level`,
 * `service`, and `msg`, plus any caller-supplied fields. Sensitive keys
 * (passwords, tokens, cookies, API keys, …) and secret-looking values are
 * redacted before the line is written so logs are safe to ship off-box.
 */

import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { isPlainObject } from '../auth/util.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'] as const;

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_SEGMENTS = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'credential',
  'credentials',
  'signature',
  'csrf',
  'nonce',
  'salt',
  'sessionid',
  'privatekey',
  'signingkey',
  'passphrase',
  'dsn',
]);

const COMPACT_SENSITIVE_KEYS = [
  'apikey',
  'connectionstring',
  'databaseurl',
  'privatekey',
  'signingkey',
  'sessionid',
  'passphrase',
  'encryptionkey',
  'clientsecret',
  'accesstoken',
  'refreshtoken',
] as const;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^bearer\s+/i,
  /^(?:[a-z0-9]+_)*live_[A-Za-z0-9_-]{8,}$/,
  /^whsec_[A-Za-z0-9_-]{6,}$/,
  /^sk-[A-Za-z0-9_-]{8,}$/,
  /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
  /^enc:v[12]:/,
  /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
];

export const REDACTED = '[REDACTED]';

export interface LoggerOptions {
  /** Minimum level emitted; records below it are dropped. Defaults to `LOG_LEVEL`, else `info`. */
  level?: LogLevel | string;
  /** Extra fields merged into every record (e.g. request id, version). */
  fields?: Record<string, unknown>;
  /** Output sink; defaults to `process.stdout.write`. */
  sink?: (line: string) => void;
  /** Clock injection for deterministic timestamps. */
  now?: () => Date;
  /** Redact records as {@link SecretDetectionOptions.keepIds} describes. Defaults to `false`. */
  keepIds?: boolean;
}

export interface LogRecord {
  ts: string;
  level: LogLevel;
  service: string;
  msg: string;
  [key: string]: unknown;
}

export interface Logger {
  readonly level: LogLevel;
  readonly service: string;
  /** Creates a child logger with merged base fields. */
  child(fields: Record<string, unknown>): Logger;
  /** Writes a record unconditionally at `level`. */
  log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void;
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

function normalizeLevel(value: LogLevel | string | undefined, fallback: LogLevel): LogLevel {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim().toLowerCase() as LogLevel;
  return normalized in LEVEL_WEIGHT ? normalized : fallback;
}

/** True when a field name should be redacted based on its word segments. */
export function isSensitiveKey(key: string): boolean {
  const compact = key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  if (COMPACT_SENSITIVE_KEYS.some((needle) => compact.includes(needle))) {
    return true;
  }
  const segments = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return segments.some((segment) => SENSITIVE_SEGMENTS.has(segment));
}

function looksLikeSecret(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Not in the middle of a word, a hyphenated word or a snake_case name. A line
 * break written inside a quoted string (`\n`) does not count as part of a word.
 */
const START = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]))`;

/**
 * Tells a generated key from a name that happens to share its prefix
 * (`sk-learn-notes`, `go_live_checklist`): one unbroken part of it is at least
 * 8 long with a digit or a capital, or at least 16 long.
 */
const generated = (body: string) =>
  body.split(/[^A-Za-z0-9]+/).some((part) => part.length >= 16 || (part.length >= 8 && /[A-Z0-9]/.test(part)));

/** Stands in for a pattern that the chosen options switch off. */
const NEVER = /(?!)/g;

const PEM_LABEL = '[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----';
/** Header to footer; without a footer, redact through the end of the text. */
const PEM = new RegExp(`-----BEGIN ${PEM_LABEL}[\\s\\S]*?(?:-----END ${PEM_LABEL}|$)`, 'g');

const T = '[A-Za-z0-9._~+/=-]';

/** After `Authorization:` anything is a token; elsewhere require a digit, inner symbol, or 16+ chars. */
const AUTH_BEARER = new RegExp(`(Authorization["']?\\s*[:=]\\s*["']?)${START}(Bearer)[ \\t]+(${T}*[A-Za-z0-9_~+/=-])`, 'gi');
const BEARER = new RegExp(
  `(?<![A-Za-z0-9_])(Bearer)\\s+(?=${T}*[0-9]|${T}*[A-Za-z0-9][._~+/=-]+[A-Za-z0-9]|${T}{16,})${T}+`,
  'giu',
);

const PREFIXED = new RegExp(`${START}(?:(?:sk|pk)-|(?:[A-Za-z0-9]+_)*live_)([A-Za-z0-9_-]{8,})`, 'g');

const WHOLE = new RegExp(
  `${START}(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}` +
    '|whsec_[A-Za-z0-9_-]{6,}|af_live_[A-Za-z0-9_-]{8,}' +
    // Slack, GitLab, AWS, Google, npm, Hugging Face.
    '|xox[a-z]-[A-Za-z0-9-]{8,}|xapp-[A-Za-z0-9-]{8,}|glpat-[A-Za-z0-9_-]{16,}' +
    '|(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])|AIza[A-Za-z0-9_-]{35}' +
    '|(?:npm|hf)_[A-Za-z0-9]{30,}' +
    // Vault and OpenBao; the short form needs a digit, so that code such as `s.someName` stays.
    '|hv[sbr]\\.[A-Za-z0-9_-]{20,}|[sbr]\\.(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{24}(?![A-Za-z0-9])' +
    // A JSON web token, and core's encrypted-value form.
    '|eyJ[A-Za-z0-9_-]+\\.eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+|enc:v[12]:[A-Za-z0-9+/=_:-]+)',
  'g',
);

const TEXT_SECRET_NAMES =
  'password|passwd|passphrase|secret|token|(?:api|private|encryption|signing|secret|access|master)[_-]?key|session[_-]?id';

/**
 * `password=`, `token=`, `secret=`, `api_key=`, also as the last part of a longer name
 * (`CLIENT_SECRET=`, `accessToken=`): the `=` makes it a labelled value. An
 * unquoted value ends at white space, at the next `name=` or before closing punctuation.
 */
const LABELLED = new RegExp(
  `((?:${TEXT_SECRET_NAMES})[ \\t]*=[ \\t]*)(?!=)` +
    `("[^"\\n]*"|'[^'\\n]*'|\\[REDACTED\\]` +
    `|(?:(?![,;&][\\w.-]+=)[^\\s"'])*(?:(?![,;&][\\w.-]+=)[^\\s"',;&.)\\]}]))`,
  'gi',
);

/** JSON-style `"password":"..."` (including escaped `\"` quotes) and similar quoted secret fields inside free text. */
const JSON_LABELLED = new RegExp(
  String.raw`((?:\\"|["'])(?:[\w-]*?(?:${TEXT_SECRET_NAMES}))(?:\\"|["'])[ \t]*:[ \t]*)` +
    String.raw`("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\\"(?:\\\\\\"|\\[^"\n]|[^"\\\n])*\\")`,
  'gi',
);

/** Header-style `x-api-key: ...` inside free text. */
const HEADER_SECRET = new RegExp(
  `((?:x-api-key)[ \\t]*:[ \\t]*)` +
    `("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\\[REDACTED\\]` +
    `|(?:(?![,;&][\\w.-]+=)[^\\s"'])*(?:(?![,;&][\\w.-]+=)[^\\s"',;&.)\\]}]))`,
  'gi',
);

/** Redacts the password portion of `scheme://user:password@host` inside free text. (af-verify-scrub-ignore) */
const URL_PASSWORD = /((?<![a-zA-Z0-9+.-])[a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/[^:\s/@"']*:)([^\s/@"']+)(@)/g;

export type SecretKind =
  | 'pem'
  | 'url-password'
  | 'bearer'
  | 'prefixed-key'
  | 'token'
  | 'json-labelled'
  | 'header'
  | 'labelled';

export interface SecretFinding {
  kind: SecretKind;
  index: number;
  length: number;
}

export interface SecretScanResult {
  hasSecrets: boolean;
  findings: SecretFinding[];
  redacted: string;
}

export interface StripInternalPathsOptions {
  /** Replacement string for stripped paths. Defaults to `'[PATH]'`. */
  replacement?: string;
  /** Strip V8 stack trace frame lines (`at ...`). Defaults to `false`. */
  stripStackFrames?: boolean;
  /** Additional path prefixes (such as `process.cwd()`) to strip. */
  prefixes?: readonly string[];
}

export interface SecretDetectionOptions {
  strict?: boolean;
  /**
   * Keep ordinary ids: every `Bearer` value and `Basic` credential is removed,
   * whatever its length, and values are not judged by their length or prefix, so a key or token that
   * nothing around it names as a secret stays. PEM private keys, URL passwords
   * and labelled secrets are still removed. Overrides `strict`.
   */
  keepIds?: boolean;
}

export interface RedactingTransformOptions extends SecretDetectionOptions {
  /** Also strip internal filesystem paths from each chunk/line. Defaults to `false`. */
  stripPaths?: boolean;
  /** Options passed to `stripInternalPaths` when `stripPaths` is `true`. */
  pathOptions?: StripInternalPathsOptions;
  /** Maximum characters to buffer while waiting for a newline or PEM footer. Defaults to `65536`. */
  maxBufferBytes?: number;
}

/** What ends a credential in free text: white space, a quote, a backslash, a bracket, `,` or `;`. */
const CREDENTIAL = String.raw`[^\s"'\x60,;\\<>()[\]{}]+`;

/**
 * Any `Bearer` value, also where the word is part of a longer one (`x-Bearer abc`).
 */
const ANY_BEARER = new RegExp(`(Bearer)(\\s+(?:[^\\s"']*Bearer\\s+)*["']?)${CREDENTIAL}`, 'gi');

/** `Basic` and what follows it; the first group is set where an `Authorization` header names it. */
const ANY_BASIC = new RegExp(
  `(Authorization\\\\?["']?\\s*[:=]\\s*\\\\?["']?)?(Basic)(\\s+(?:[^\\s"']*Basic\\s+)*["']?)(?!Bearer\\s)(${CREDENTIAL})`,
  'gi',
);

/**
 * True for base64 of `user:password` (RFC 7617: a colon and no control
 * characters). `Basic` is an ordinary word, so what follows it in prose stays.
 */
function isBasicCredential(value: string): boolean {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.includes(':') && !bytes.some((byte) => byte < 32 || byte === 127);
}

function applyRedactions(text: string, options: SecretDetectionOptions, findings?: SecretFinding[]): string {
  const record = (kind: SecretKind, index: number, length: number): void => {
    if (findings) findings.push({ kind, index, length });
  };

  return text
    .replace(PEM, (all, offset: number) => {
      record('pem', offset, all.length);
      return REDACTED;
    })
    .replace(URL_PASSWORD, (_all, prefix: string, pass: string, at: string, offset: number) => {
      record('url-password', offset + prefix.length, pass.length);
      return `${prefix}${REDACTED}${at}`;
    })
    .replace(options.keepIds ? ANY_BASIC : NEVER, (all, header: string | undefined, word: string, gap: string, value: string, offset: number) => {
      const credential = value.replace(/\.+$/, '');
      if (!header && !isBasicCredential(credential)) return all;
      record('header', offset, all.length);
      return `${header ?? ''}${word} ${/["']$/.exec(gap)?.[0] ?? ''}${REDACTED}${value.slice(credential.length)}`;
    })
    .replace(options.keepIds ? ANY_BEARER : NEVER, (all, word: string, gap: string, offset: number) => {
      record('bearer', offset, all.length);
      // The gap holds repeated words and an opening quote; only the quote is kept.
      return `${word} ${/["']$/.exec(gap)?.[0] ?? ''}${REDACTED}`;
    })
    .replace(options.keepIds ? NEVER : AUTH_BEARER, (_all, header: string, word: string, token: string, offset: number) => {
      record('bearer', offset + header.length, word.length + 1 + token.length);
      return `${header}${word} ${REDACTED}`;
    })
    .replace(options.keepIds ? NEVER : BEARER, (all, word: string, offset: number) => {
      record('bearer', offset, all.length);
      return `${word} ${REDACTED}`;
    })
    .replace(options.keepIds ? NEVER : PREFIXED, (all, body: string, offset: number) => {
      if (!generated(body)) return all;
      record('prefixed-key', offset, all.length);
      return REDACTED;
    })
    .replace(options.keepIds ? NEVER : WHOLE, (all, offset: number) => {
      record('token', offset, all.length);
      return REDACTED;
    })
    .replace(JSON_LABELLED, (_all, label: string, quoted: string, offset: number) => {
      const quote = quoted.startsWith('\\"') ? '\\"' : quoted[0]!;
      const replacement = `${quote}${REDACTED}${quote}`;
      if (quoted !== replacement) {
        record('json-labelled', offset + label.length, quoted.length);
      }
      return `${label}${replacement}`;
    })
    .replace(HEADER_SECRET, (all, label: string, _val: string, offset: number) => {
      const value = all.slice(label.length);
      if (value !== REDACTED) {
        record('header', offset + label.length, value.length);
      }
      return `${label}${REDACTED}`;
    })
    .replace(LABELLED, (all, label: string, _val: string, offset: number) => {
      const value = all.slice(label.length);
      if (value !== REDACTED) {
        record('labelled', offset + label.length, value.length);
      }
      return `${label}${REDACTED}`;
    });
}

/**
 * Redacts secrets inside a free-text string: PEM private key blocks, URL
 * passwords, bearer credentials, prefixed API keys, GitHub/Slack/GitLab/AWS/Google/npm/Hugging Face/Vault/OpenBao/JWT/whsec/af_live/enc:v1/enc:v2 tokens,
 * header secrets (`x-api-key:`), JSON-labelled secrets (`"password":"..."`),
 * and labelled secrets (`password=`, `token=`, `secret=`, `api_key=`).
 */
const STRICT_MARKERS = /(?<![A-Za-z0-9_-])(?:af_live_[A-Za-z0-9_-]*|hv[sbr]\.[A-Za-z0-9_-]*|(?:gh[pousr]_|github_pat_|whsec_|glpat-|sk-|pk-|xox[a-z]-|xapp-|npm_|hf_)[A-Za-z0-9_-]*|enc:v[12]:[A-Za-z0-9+/=_:-]*|Bearer(?:[ \t]+[A-Za-z0-9._~+/=-]+)?|PRIVATE[ \t]+KEY)(?![A-Za-z0-9_-])/gi;
const STRICT_BLOB = /(?<![A-Za-z0-9_.\\/+=-])[A-Za-z0-9_+=-]{40,}(?!\.?[A-Za-z0-9_\\/+=-])/g;

function applyStrictRedactions(text: string, findings?: SecretFinding[]): string {
  return text.replace(STRICT_MARKERS, (value, index: number) => {
    findings?.push({ kind: 'token', index, length: value.length });
    return REDACTED;
  }).replace(STRICT_BLOB, (value, index: number) => {
    if (/^[a-f0-9]{40}$/i.test(value)) return value;
    findings?.push({ kind: 'token', index, length: value.length });
    return REDACTED;
  });
}

export function redactText(text: string, options: SecretDetectionOptions = {}): string {
  const redacted = applyRedactions(text, options);
  return options.strict && !options.keepIds ? applyStrictRedactions(redacted) : redacted;
}

/** Alias of {@link redactText} kept for backwards compatibility. */
export const redactSensitiveText = redactText;

/** Returns `true` when `text` contains any unredacted secret pattern. */
export function containsSecret(text: string, options: SecretDetectionOptions = {}): boolean {
  return redactText(text, options) !== text;
}

/**
 * Scans `text` for unredacted secrets, returning non-secret finding metadata
 * (`kind`, `index`, `length`) alongside the redacted output.
 */
export function scanTextForSecrets(text: string, options: SecretDetectionOptions = {}): SecretScanResult {
  const findings: SecretFinding[] = [];
  const baseline = applyRedactions(text, options, findings);
  const redacted = options.strict && !options.keepIds ? applyStrictRedactions(baseline, findings) : baseline;
  return {
    hasSecrets: findings.length > 0,
    findings,
    redacted,
  };
}

const DEFAULT_PATH_REPLACEMENT = '[PATH]';
const STACK_FRAME_LINE =
  /\r?\n?[ \t]*at[ \t]+(?:async[ \t]+)?(?:[^\r\n]+\((?:file:\/\/\/|\/|[A-Za-z]:[\\/]|node:)[^)\r\n]+\)|(?:file:\/\/\/|\/|[A-Za-z]:[\\/]|node:)\S+:\d+:\d+)[ \t]*(?=\r?\n|$)/g;
const FILE_URL_PATH = /file:\/\/\/[^\s)"'\],;<>]+/g;
const WINDOWS_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:\\[^\s)"'\],;<>]+|(?<![A-Za-z0-9_])[A-Za-z]:\/(?:Users|Windows|Program Files|[^\s)"'\],;<>]+\/[^\s)"'\],;<>]+)/g;
const UNIX_INTERNAL_PATH =
  /(?<![A-Za-z0-9_:/])\/(?:Users|home|var|tmp|opt|etc|srv|root|mnt|app|workspace|workspaces|private|Library|System|Volumes|proc|sys|dev|run|usr)\b(?:\/[^\s)"'\],;<>]+)*(?::\d+(?::\d+)?)?/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips internal filesystem paths (Unix roots, Windows drive paths, `file://` URLs,
 * and optional custom prefixes) and optionally V8 stack trace frames from `text`.
 */
export function stripInternalPaths(text: string, options: StripInternalPathsOptions = {}): string {
  const replacement = options.replacement ?? DEFAULT_PATH_REPLACEMENT;
  let out = text;

  if (options.stripStackFrames) {
    out = out.replace(STACK_FRAME_LINE, '').replace(/^\r?\n/, '');
  }

  if (options.prefixes && options.prefixes.length > 0) {
    for (const prefix of options.prefixes) {
      if (!prefix) continue;
      const re = new RegExp(`${escapeRegExp(prefix)}(?:[\\\\/][^\\s)"'\\],;<>]+)*`, 'g');
      out = out.replace(re, replacement);
    }
  }

  return out
    .replace(FILE_URL_PATH, replacement)
    .replace(WINDOWS_PATH, replacement)
    .replace(UNIX_INTERNAL_PATH, replacement);
}

/** Alias of {@link stripInternalPaths}. */
export const redactPaths = stripInternalPaths;

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

function hasUnclosedPem(text: string): boolean {
  PEM_BEGIN_RE.lastIndex = 0;
  let lastBegin = -1;
  let match: RegExpExecArray | null;
  while ((match = PEM_BEGIN_RE.exec(text)) !== null) {
    lastBegin = match.index;
  }
  if (lastBegin === -1) return false;
  PEM_END_RE.lastIndex = lastBegin;
  return PEM_END_RE.exec(text) === null;
}

/**
 * Creates a Node.js `Transform` stream that redacts secrets (and optionally
 * internal filesystem paths) across line and chunk boundaries.
 */
export function createRedactingTransform(options: RedactingTransformOptions = {}): Transform {
  const decoder = new StringDecoder('utf8');
  const maxBufferBytes = options.maxBufferBytes ?? 65_536;
  let buffer = '';

  const redactChunk = (text: string): string => {
    let out = redactText(text, options);
    if (options.stripPaths) {
      out = stripInternalPaths(out, options.pathOptions);
    }
    return out;
  };

  return new Transform({
    transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);

      if (hasUnclosedPem(buffer) && buffer.length < maxBufferBytes) {
        callback();
        return;
      }

      const lastNewline = buffer.lastIndexOf('\n');
      if (lastNewline !== -1) {
        const ready = buffer.slice(0, lastNewline + 1);
        buffer = buffer.slice(lastNewline + 1);
        this.push(redactChunk(ready));
      } else if (buffer.length >= maxBufferBytes) {
        this.push(redactChunk(buffer));
        buffer = '';
      }

      callback();
    },
    flush(callback) {
      buffer += decoder.end();
      if (buffer.length > 0) {
        this.push(redactChunk(buffer));
        buffer = '';
      }
      callback();
    },
  });
}

/**
 * A failed query's message carries the SQL and, on the following lines, its
 * parameters. Parameters may hold line breaks, so nothing after the marker is
 * kept, stack frames included.
 */
const FAILED_QUERY = /Failed query:[\s\S]*/;

function redactString(text: string, options: SecretDetectionOptions): string {
  return redactText(text.replace(FAILED_QUERY, `Failed query: ${REDACTED}`), options);
}

/**
 * The shape of a query error such as Drizzle's. Never `instanceof`: a bundled
 * app can hold several copies of the class.
 */
function isQueryShape(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const { query, params } = value as { query?: unknown; params?: unknown };
  return typeof query === 'string' && Array.isArray(params);
}

/**
 * Deeply redacts sensitive keys and secret-looking values.
 *
 * Handles cycles (`'[Circular]'`), `BigInt` values, `Error` instances, `Date`s,
 * and plain arrays/objects. The input is never mutated. The SQL and parameters
 * of a failed query are removed: text from `Failed query:` on, and the `query`
 * and `params` of any object that has a string `query` and an array `params`.
 */
export function redactSensitiveFields<T>(input: T, optionsOrSeen: SecretDetectionOptions | WeakSet<object> = {}, seen: WeakSet<object> = new WeakSet()): T {
  const options = optionsOrSeen instanceof WeakSet ? {} : optionsOrSeen;
  if (optionsOrSeen instanceof WeakSet) seen = optionsOrSeen;
  if (typeof input === 'bigint') {
    return String(input) as unknown as T;
  }
  if (typeof input === 'string') {
    return !options.keepIds && looksLikeSecret(input) ? (REDACTED as unknown as T) : (redactString(input, options) as unknown as T);
  }
  if (input instanceof Date) return input;
  if (input instanceof Error) {
    return {
      name: input.name,
      message: redactString(input.message, options),
      ...(input.stack ? { stack: redactString(input.stack, options) } : {}),
    } as unknown as T;
  }
  if (Array.isArray(input)) {
    if (seen.has(input)) return '[Circular]' as unknown as T;
    seen.add(input);
    const out = input.map((item) => redactSensitiveFields(item, options, seen));
    seen.delete(input);
    return out as unknown as T;
  }
  const queryShape = isQueryShape(input);
  if (queryShape || isPlainObject(input)) {
    if (seen.has(input)) return '[Circular]' as unknown as T;
    seen.add(input);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as object)) {
      out[key] = isSensitiveKey(key) || (queryShape && (key === 'query' || key === 'params')) ? REDACTED : redactSensitiveFields(value, options, seen);
    }
    seen.delete(input);
    return out as T;
  }
  return input;
}

/**
 * Creates a structured JSON logger bound to a service name.
 *
 * @example
 * const log = createLogger('af-rsch');
 * log.info('request', { method: 'GET', authorization: 'Bearer abc' });
 * // {"ts":"…","level":"info","service":"af-rsch","msg":"request","method":"GET","authorization":"[REDACTED]"}
 */
export function createLogger(service: string, options: LoggerOptions = {}): Logger {
  const level = normalizeLevel(options.level ?? process.env.LOG_LEVEL, 'info');
  const sink = options.sink ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());

  const buildLogger = (childFields: Record<string, unknown>): Logger => {
    const emit = (logLevel: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
      if (LEVEL_WEIGHT[logLevel] < LEVEL_WEIGHT[level]) return;
      const extra: Record<string, unknown> = { ...options.fields, ...childFields, ...fields };
      // Reserved keys are owned by the logger and cannot be overridden.
      for (const reserved of ['ts', 'level', 'service', 'msg']) delete extra[reserved];
      const record: LogRecord = {
        ts: now().toISOString(),
        level: logLevel,
        service,
        msg,
        ...extra,
      };
      sink(JSON.stringify(redactSensitiveFields(record, { keepIds: options.keepIds })));
    };

    const logger: Logger = {
      level,
      service,
      child: (fields) => buildLogger({ ...childFields, ...fields }),
      log: emit,
      debug: (msg, fields) => emit('debug', msg, fields),
      info: (msg, fields) => emit('info', msg, fields),
      warn: (msg, fields) => emit('warn', msg, fields),
      error: (msg, fields) => emit('error', msg, fields),
    };
    return logger;
  };

  return buildLogger({});
}