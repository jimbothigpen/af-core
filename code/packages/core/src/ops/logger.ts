/**
 * Structured JSON logger for `@agent-fabric/core/ops`.
 *
 * Every record is a single-line JSON object with the stable keys `ts`, `level`,
 * `service`, and `msg`, plus any caller-supplied fields. Sensitive keys
 * (passwords, tokens, cookies, API keys, …) and secret-looking values are
 * redacted before the line is written so logs are safe to ship off-box.
 */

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
  `${START}(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}` +
    '|whsec_[A-Za-z0-9_-]{6,}|af_live_[A-Za-z0-9_-]{8,}' +
    // Slack, GitLab, AWS, Google, npm, Hugging Face.
    '|xox[abeoprs]-[A-Za-z0-9-]{8,}|xapp-[A-Za-z0-9-]{8,}|glpat-[A-Za-z0-9_-]{16,}' +
    '|(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])|AIza[A-Za-z0-9_-]{35}' +
    '|(?:npm|hf)_[A-Za-z0-9]{30,}' +
    // Vault and OpenBao; the short form needs a digit, so that code such as `s.someName` stays.
    '|hv[sbr]\\.[A-Za-z0-9_-]{20,}|[sbr]\\.(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{24}(?![A-Za-z0-9])' +
    // A JSON web token, and core's encrypted-value form.
    '|eyJ[A-Za-z0-9_-]+\\.eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+|enc:v[12]:[A-Za-z0-9+/=_:-]+)',
  'g',
);

const TEXT_SECRET_NAMES =
  'password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|encryption[_-]?key|signing[_-]?key|session[_-]?id';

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

/**
 * Redacts secrets inside a free-text string: PEM private key blocks, URL
 * passwords, bearer credentials, prefixed API keys, GitHub/Slack/GitLab/AWS/Google/npm/Hugging Face/Vault/OpenBao/JWT/whsec/af_live/enc:v1/enc:v2 tokens,
 * header secrets (`x-api-key:`), JSON-labelled secrets (`"password":"..."`),
 * and labelled secrets (`password=`, `token=`, `secret=`, `api_key=`).
 */
export function redactText(text: string): string {
  return text
    .replace(PEM, REDACTED)
    .replace(URL_PASSWORD, `$1${REDACTED}$3`)
    .replace(AUTH_BEARER, (_all, header: string, word: string) => `${header}${word} ${REDACTED}`)
    .replace(BEARER, (_all, word: string) => `${word} ${REDACTED}`)
    .replace(PREFIXED, (all, body: string) => (generated(body) ? REDACTED : all))
    .replace(WHOLE, REDACTED)
    .replace(JSON_LABELLED, (_all, label: string, quoted: string) => {
      const quote = quoted.startsWith('\\"') ? '\\"' : quoted[0]!;
      return `${label}${quote}${REDACTED}${quote}`;
    })
    .replace(HEADER_SECRET, (_all, label: string) => `${label}${REDACTED}`)
    .replace(LABELLED, (_all, label: string) => `${label}${REDACTED}`);
}

/** Alias of {@link redactText} kept for backwards compatibility. */
export const redactSensitiveText = redactText;

/**
 * Deeply redacts sensitive keys and secret-looking values.
 *
 * Handles cycles (`'[Circular]'`), `BigInt` values, `Error` instances, `Date`s,
 * and plain arrays/objects. The input is never mutated.
 */
export function redactSensitiveFields<T>(input: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof input === 'bigint') {
    return String(input) as unknown as T;
  }
  if (typeof input === 'string') {
    return looksLikeSecret(input) ? (REDACTED as unknown as T) : (redactText(input) as unknown as T);
  }
  if (input instanceof Date) return input;
  if (input instanceof Error) {
    return {
      name: input.name,
      message: redactText(input.message),
      ...(input.stack ? { stack: redactText(input.stack) } : {}),
    } as unknown as T;
  }
  if (Array.isArray(input)) {
    if (seen.has(input)) return '[Circular]' as unknown as T;
    seen.add(input);
    const out = input.map((item) => redactSensitiveFields(item, seen));
    seen.delete(input);
    return out as unknown as T;
  }
  if (isPlainObject(input)) {
    if (seen.has(input)) return '[Circular]' as unknown as T;
    seen.add(input);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redactSensitiveFields(value, seen);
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
      sink(JSON.stringify(redactSensitiveFields(record)));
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