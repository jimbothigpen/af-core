/**
 * Structured JSON logger for `@agent-fabric/core/ops`.
 *
 * Every record is a single-line JSON object with the stable keys `ts`, `level`,
 * `service`, and `msg`, plus any caller-supplied fields. Sensitive keys
 * (passwords, tokens, cookies, API keys, …) and secret-looking values are
 * redacted before the line is written so logs are safe to ship off-box.
 */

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
]);

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^bearer\s+/i,
  /^(?:[a-z0-9]+_)*live_[A-Za-z0-9_-]{8,}$/,
  /^sk-[A-Za-z0-9_-]{8,}$/,
  /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
  /^enc:v1:/,
  /^-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export const REDACTED = '[REDACTED]';

export interface LoggerOptions {
  /** Minimum level emitted; records below it are dropped. Defaults to `info`. */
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when a field name should be redacted based on its word segments. */
export function isSensitiveKey(key: string): boolean {
  const compact = key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  if (compact.includes('apikey')) return true;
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

// A secret must start a token. Letters of the Latin script (accented ones too),
// digits, `_` and `-` continue a token, so `disk-usage-report` is one word.
// Other scripts do not: a key written straight after CJK text is still found.
// A literal `\n`, `\r` or `\t` escape (serialized text) also ends the word.
const TOKEN_START = String.raw`(?:(?<![\p{Script=Latin}\p{M}0-9_-])|(?<=\\[nrt]))`;

// Each body is greedy over every token character, so a match also ends a token.
const TEXT_SECRET_PATTERN = new RegExp(
  `${TOKEN_START}(?:(?:[A-Za-z0-9]+_)*live_|sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}`,
  'gu',
);
const TEXT_BEARER_PATTERN = new RegExp(`${TOKEN_START}Bearer\\s+[A-Za-z0-9._~+/=-]+`, 'giu');

// A block with no END line (truncated output) is redacted to the end of the text.
const TEXT_PEM_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

/**
 * Redacts secrets inside a free-text string: PEM private key blocks, bearer
 * credentials, and `sk-`, `live_`, `ghp_` and `github_pat_` tokens. Token
 * prefixes match only at the start of a word, never inside one.
 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(TEXT_PEM_PATTERN, REDACTED)
    .replace(TEXT_BEARER_PATTERN, `Bearer ${REDACTED}`)
    .replace(TEXT_SECRET_PATTERN, REDACTED);
}

/**
 * Deeply redacts sensitive keys and secret-looking values.
 *
 * Handles cycles, `Error` instances, `Date`s, and plain arrays/objects. The
 * input is never mutated.
 */
export function redactSensitiveFields<T>(input: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof input === 'string') {
    return looksLikeSecret(input) ? (REDACTED as unknown as T) : (redactSensitiveText(input) as unknown as T);
  }
  if (input instanceof Date) return input;
  if (input instanceof Error) {
    return {
      name: input.name,
      message: redactSensitiveText(input.message),
      ...(input.stack ? { stack: redactSensitiveText(input.stack) } : {}),
    } as unknown as T;
  }
  if (Array.isArray(input)) {
    return input.map((item) => redactSensitiveFields(item, seen)) as unknown as T;
  }
  if (isPlainObject(input)) {
    if (seen.has(input)) return (REDACTED as unknown as T);
    seen.add(input);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redactSensitiveFields(value, seen);
    }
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
  const level = normalizeLevel(options.level, 'info');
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