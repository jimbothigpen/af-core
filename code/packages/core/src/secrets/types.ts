/**
 * Shared types, errors, and OpenBao reference parsing for `@agent-fabric/core/secrets`.
 */

export type SecretBackend = 'local' | 'sql' | 'openbao';

export type SecretStoreErrorCode =
  | 'invalid_config'
  | 'invalid_ref'
  | 'auth_failed'
  | 'request_failed'
  | 'not_found';

export interface SecretStoreErrorOptions {
  status?: number;
  cause?: unknown;
}

/**
 * Typed error thrown by {@link SecretStore} implementations and reference helpers.
 *
 * Messages intentionally omit secret values, AppRole `secret_id`s, and OpenBao tokens.
 */
export class SecretStoreError extends Error {
  readonly code: SecretStoreErrorCode;
  readonly status?: number;

  constructor(code: SecretStoreErrorCode, message: string, options: SecretStoreErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SecretStoreError';
    this.code = code;
    if (options.status !== undefined) {
      this.status = options.status;
    }
  }
}

export interface SecretStoreHealth {
  ok: boolean;
  backend: SecretBackend;
  latencyMs: number;
  status?: number;
  detail?: string;
}

export interface SecretStore {
  readonly backend: SecretBackend;
  init?(seed?: Record<string, string>): Promise<void>;
  get(key: string): Promise<string | null>;
  getJson?(path: string): Promise<Record<string, unknown> | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Permanently removes a secret with all its versions, where the store supports it. */
  destroy?(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
  resolveRef(value: string): Promise<string>;
  healthCheck(): Promise<SecretStoreHealth>;
}

export const BAO_REF_PREFIX = 'bao:';

export type BaoRef = `${typeof BAO_REF_PREFIX}${string}`;

export interface ParsedBaoRef {
  mount: string;
  path: string;
  field?: string;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function assertSafePathSegment(segment: string, contextLabel: string): void {
  if (segment === '') {
    throw new SecretStoreError('invalid_ref', `${contextLabel} must not contain empty path segments`);
  }
  if (segment === '.' || segment === '..') {
    throw new SecretStoreError('invalid_ref', `${contextLabel} must not contain path traversal segments`);
  }
  if (segment.includes('\\')) {
    throw new SecretStoreError('invalid_ref', `${contextLabel} must not contain backslashes`);
  }
  if (segment.includes('%')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new SecretStoreError('invalid_ref', `${contextLabel} contains malformed percent-encoding`);
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      CONTROL_CHARS_RE.test(decoded)
    ) {
      throw new SecretStoreError('invalid_ref', `${contextLabel} contains unsafe encoded path characters`);
    }
  }
}

/**
 * Validates and splits a relative secret path (no `bao:` prefix, no `#field`).
 * Rejects control characters, `?`, `&`, `#`, backslashes, empty segments, and `.`/`..` traversal.
 */
export function parseRelativeSecretPath(
  rawPath: string,
  options: { allowEmpty?: boolean; allowTrailingSlash?: boolean; label?: string } = {},
): string[] {
  const { allowEmpty = false, allowTrailingSlash = false, label = 'Secret path' } = options;

  if (CONTROL_CHARS_RE.test(rawPath)) {
    throw new SecretStoreError('invalid_ref', `${label} must not contain control characters`);
  }
  if (rawPath.includes('?') || rawPath.includes('&') || rawPath.includes('#')) {
    throw new SecretStoreError('invalid_ref', `${label} must not contain query or fragment delimiters`);
  }
  if (rawPath.includes('\\')) {
    throw new SecretStoreError('invalid_ref', `${label} must not contain backslashes`);
  }

  let normalized = rawPath;
  if (allowTrailingSlash && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }

  if (normalized === '') {
    if (allowEmpty) return [];
    throw new SecretStoreError('invalid_ref', `${label} must not be empty`);
  }

  const segments = normalized.split('/');
  for (const segment of segments) {
    assertSafePathSegment(segment, label);
  }
  return segments;
}

/** True when `value` uses the opaque `bao:` OpenBao secret reference prefix. */
export function isBaoRef(value: unknown): value is BaoRef {
  return typeof value === 'string' && value.startsWith(BAO_REF_PREFIX);
}

/**
 * Parses an opaque OpenBao secret reference (`bao:<mount>/<path>[#<field>]`).
 *
 * Rejects missing mount/path, empty segments, `.`/`..` path traversal,
 * control characters, `?`, `&`, backslashes, and empty/malformed `#field` fragments.
 */
export function parseBaoRef(ref: string): ParsedBaoRef {
  if (!isBaoRef(ref)) {
    throw new SecretStoreError('invalid_ref', `OpenBao reference must start with "${BAO_REF_PREFIX}"`);
  }
  if (CONTROL_CHARS_RE.test(ref)) {
    throw new SecretStoreError('invalid_ref', 'OpenBao reference must not contain control characters');
  }
  if (ref.includes('?') || ref.includes('&')) {
    throw new SecretStoreError('invalid_ref', 'OpenBao reference must not contain query characters');
  }
  if (ref.includes('\\')) {
    throw new SecretStoreError('invalid_ref', 'OpenBao reference must not contain backslashes');
  }

  const body = ref.slice(BAO_REF_PREFIX.length);
  const hashIndex = body.indexOf('#');
  let target = body;
  let field: string | undefined;

  if (hashIndex !== -1) {
    target = body.slice(0, hashIndex);
    field = body.slice(hashIndex + 1);
    if (field === '' || field.includes('#')) {
      throw new SecretStoreError('invalid_ref', 'OpenBao reference field fragment must be a non-empty key name');
    }
  }

  if (target === '') {
    throw new SecretStoreError('invalid_ref', 'OpenBao reference must specify <mount>/<path>');
  }

  const segments = target.split('/');
  if (segments.length < 2) {
    throw new SecretStoreError('invalid_ref', 'OpenBao reference must include both <mount> and <path>');
  }

  for (const segment of segments) {
    assertSafePathSegment(segment, 'OpenBao reference');
  }

  const [mount, ...pathSegments] = segments;
  return {
    mount: mount!,
    path: pathSegments.join('/'),
    ...(field !== undefined ? { field } : {}),
  };
}
