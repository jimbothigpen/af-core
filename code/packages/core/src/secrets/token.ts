/**
 * Zero-dependency HMAC token signing and constant-time verification helpers.
 *
 * This module imports only `node:crypto`, so a bundler can inline it without
 * core's dependencies. It is still part of the package: an unbundled process in
 * an image without `node_modules` cannot import
 * `@agent-fabric/core/secrets/token`. See "Zero-dependency HMAC tokens" in the
 * package README.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export type HmacAlgorithm = 'sha256' | 'sha384' | 'sha512';
export type SecretInput = string | Buffer | Uint8Array;

export interface SignHmacTokenOptions {
  algorithm?: HmacAlgorithm;
}

export interface SignPayloadOptions extends SignHmacTokenOptions {
  /** Optional time-to-live in seconds; sets `exp` (epoch seconds) on the signed payload. */
  ttlSeconds?: number;
  /** Override current time in milliseconds (for deterministic testing). */
  nowMs?: number;
}

export interface VerifyPayloadOptions extends SignHmacTokenOptions {
  /** Override current time in milliseconds (for deterministic testing). */
  nowMs?: number;
  /** Allowed clock skew in seconds when checking `exp`. Defaults to `0`. */
  clockSkewSeconds?: number;
  /** When `true`, reject payloads missing a finite numeric `exp` claim as `malformed`. */
  requireExp?: boolean;
}

export type VerifyPayloadFailureReason = 'malformed' | 'invalid_signature' | 'expired';

export type VerifyPayloadResult<T extends Record<string, unknown> = Record<string, unknown>> =
  | { valid: true; payload: T }
  | { valid: false; reason: VerifyPayloadFailureReason };

function assertSecret(secret: SecretInput): SecretInput {
  if (typeof secret === 'string') {
    if (secret.length === 0) {
      throw new Error('Token signing secret must not be empty');
    }
    return secret;
  }
  if (secret.byteLength === 0) {
    throw new Error('Token signing secret must not be empty');
  }
  return secret;
}

function splitToken(token: string): [string, string] | null {
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }
  const firstDot = token.indexOf('.');
  if (firstDot <= 0 || firstDot === token.length - 1) {
    return null;
  }
  if (token.indexOf('.', firstDot + 1) !== -1) {
    return null;
  }
  return [token.slice(0, firstDot), token.slice(firstDot + 1)];
}

function computeHmacBase64Url(
  encodedPayload: string,
  secret: SecretInput,
  algorithm: HmacAlgorithm,
): string {
  return createHmac(algorithm, secret).update(encodedPayload, 'utf8').digest('base64url');
}

/**
 * Constant-time UTF-8 string comparison that does not leak length differences
 * via early return.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

/**
 * Signs an arbitrary string or binary payload as `<base64url(payload)>.<base64url(hmac)>`.
 */
export function signHmacToken(
  payload: string | Buffer | Uint8Array,
  secret: SecretInput,
  options: SignHmacTokenOptions = {},
): string {
  const validSecret = assertSecret(secret);
  const algorithm = options.algorithm ?? 'sha256';
  const payloadBuffer =
    typeof payload === 'string'
      ? Buffer.from(payload, 'utf8')
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const encodedPayload = payloadBuffer.toString('base64url');
  const signature = computeHmacBase64Url(encodedPayload, validSecret, algorithm);
  return `${encodedPayload}.${signature}`;
}

/**
 * Verifies a token produced by {@link signHmacToken} in constant time and
 * returns the decoded payload bytes, or `null` if malformed or invalid.
 */
export function verifyHmacToken(
  token: string,
  secret: SecretInput,
  options: SignHmacTokenOptions = {},
): Buffer | null {
  const validSecret = assertSecret(secret);
  const parts = splitToken(token);
  if (!parts) {
    return null;
  }
  const [encodedPayload, signature] = parts;
  const algorithm = options.algorithm ?? 'sha256';
  const expectedSignature = computeHmacBase64Url(encodedPayload, validSecret, algorithm);
  if (!timingSafeEqualString(signature, expectedSignature)) {
    return null;
  }
  return Buffer.from(encodedPayload, 'base64url');
}

/**
 * Signs a JSON object payload, optionally setting `exp` (epoch seconds) from `ttlSeconds`.
 */
export function signPayload<T extends Record<string, unknown>>(
  payload: T,
  secret: SecretInput,
  options: SignPayloadOptions = {},
): string {
  const validSecret = assertSecret(secret);
  let body: Record<string, unknown> = payload;
  if (options.ttlSeconds !== undefined) {
    if (!Number.isFinite(options.ttlSeconds) || options.ttlSeconds <= 0) {
      throw new RangeError('ttlSeconds must be a positive finite number');
    }
    const nowMs = options.nowMs ?? Date.now();
    body = {
      ...payload,
      exp: Math.floor(nowMs / 1000 + options.ttlSeconds),
    };
  }
  return signHmacToken(JSON.stringify(body), validSecret, {
    algorithm: options.algorithm,
  });
}

/**
 * Verifies a signed JSON payload token in constant time and validates `exp` if present.
 */
export function verifyPayload<T extends Record<string, unknown> = Record<string, unknown>>(
  token: string,
  secret: SecretInput,
  options: VerifyPayloadOptions = {},
): VerifyPayloadResult<T> {
  const validSecret = assertSecret(secret);
  const parts = splitToken(token);
  if (!parts) {
    return { valid: false, reason: 'malformed' };
  }
  const [encodedPayload, signature] = parts;
  const algorithm = options.algorithm ?? 'sha256';
  const expectedSignature = computeHmacBase64Url(encodedPayload, validSecret, algorithm);
  if (!timingSafeEqualString(signature, expectedSignature)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'malformed' };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { valid: false, reason: 'malformed' };
  }

  const record = parsed as Record<string, unknown>;
  if (record.exp === undefined) {
    if (options.requireExp) {
      return { valid: false, reason: 'malformed' };
    }
  } else {
    if (typeof record.exp !== 'number' || !Number.isFinite(record.exp)) {
      return { valid: false, reason: 'malformed' };
    }
    const nowSec = (options.nowMs ?? Date.now()) / 1000;
    const skew = options.clockSkewSeconds ?? 0;
    if (nowSec - skew >= record.exp) {
      return { valid: false, reason: 'expired' };
    }
  }

  return { valid: true, payload: record as T };
}
