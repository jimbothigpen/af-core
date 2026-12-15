import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { getEnvOrFile } from './env.js';
import { MIN_SECRET_CHARS, validateSecret } from './secret-validation.js';

/**
 * AES-256-GCM secret encryption.
 *
 * Wire format: `enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>` with a 12-byte random
 * IV and a 16-byte authentication tag. The key comes from
 * `APP_ENCRYPTION_KEY` (or `APP_ENCRYPTION_KEY_FILE`):
 *
 * - 64 hex characters are used as the raw 32-byte key.
 * - Anything else is treated as a passphrase and hashed with SHA-256.
 *
 * By default `getEncryptionKey()` fails closed when no key is configured.
 * Production deployments must set `APP_ENCRYPTION_KEY`; pass
 * `{ allowInsecureDevKey: true }` (outside production) or `{ requireKey: false }`
 * to explicitly opt into the fixed development key for local/test usage.
 */

export const ENCRYPTED_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const DEV_FALLBACK_SEED = 'af-core-development-key-do-not-use-in-production';

const ENCRYPTED_PATTERN = /^enc:v1:([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]*)$/;

export interface EncryptionOptions {
  /** Throw when `APP_ENCRYPTION_KEY` is unset instead of using the dev key (defaults to `true`). */
  requireKey?: boolean;
  /** Explicit opt-in to fall back to the development key when `APP_ENCRYPTION_KEY` is unset (ignored in production). */
  allowInsecureDevKey?: boolean;
  /** Override the environment (useful for tests). */
  env?: NodeJS.ProcessEnv;
}

const keyCache = new Map<string, Buffer>();

function deriveKey(secret: string): Buffer {
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const key = HEX_KEY.test(secret) ? Buffer.from(secret, 'hex') : createHash('sha256').update(secret).digest();
  keyCache.set(secret, key);
  return key;
}

/** Resolves the 32-byte encryption key, or throws when required and absent. */
export function getEncryptionKey(options: EncryptionOptions = {}): Buffer {
  const { env = process.env, allowInsecureDevKey = false } = options;
  const requireKey = options.requireKey ?? !(allowInsecureDevKey && env.NODE_ENV !== 'production');
  const secret = getEnvOrFile('APP_ENCRYPTION_KEY', env);
  if (secret === undefined || secret === '') {
    if (requireKey) {
      throw new Error('APP_ENCRYPTION_KEY (or APP_ENCRYPTION_KEY_FILE) is required but was not set');
    }
    return deriveKey(DEV_FALLBACK_SEED);
  }
  return deriveKey(secret);
}

/** True when a key is configured (used to decide whether encryption is available). */
export function hasEncryptionKey(env: NodeJS.ProcessEnv = process.env): boolean {
  const secret = getEnvOrFile('APP_ENCRYPTION_KEY', env);
  return secret !== undefined && secret !== '';
}

export class EncryptionKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EncryptionKeyError';
  }
}

/** Minimum accepted passphrase length for a real (non-dev) key. */
export const MIN_ENCRYPTION_KEY_CHARS = MIN_SECRET_CHARS;

/**
 * Resolves the encryption key for a deployment that stores secrets at rest.
 *
 * Refuses the implicit development key, the published dev seed, placeholders,
 * and short values. Use this at boot in any service that persists encrypted secrets.
 */
export function requireEncryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const secret = getEnvOrFile('APP_ENCRYPTION_KEY', env);
  const validation = validateSecret(secret, {
    minLength: MIN_ENCRYPTION_KEY_CHARS,
    name: 'APP_ENCRYPTION_KEY',
  });
  if (!validation.valid) {
    if (validation.reason === 'empty') {
      throw new EncryptionKeyError(
        'APP_ENCRYPTION_KEY (or APP_ENCRYPTION_KEY_FILE) is required when secrets are stored at rest',
      );
    }
    if (secret?.trim().toLowerCase() === DEV_FALLBACK_SEED) {
      throw new EncryptionKeyError('APP_ENCRYPTION_KEY is set to the public development key; use a unique secret');
    }
    if (validation.reason === 'placeholder') {
      throw new EncryptionKeyError('APP_ENCRYPTION_KEY is set to a placeholder or development key; use a unique secret');
    }
    throw new EncryptionKeyError(
      `APP_ENCRYPTION_KEY must be at least ${MIN_ENCRYPTION_KEY_CHARS} characters (64 hex characters recommended)`,
    );
  }
  return deriveKey(secret as string);
}

/** True when the value already uses the `enc:v1:` wire format. */
export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === 'string' && ENCRYPTED_PATTERN.test(value);
}

/** Encrypts a UTF-8 string into `enc:v1:<iv>:<tag>:<cipher>`. */
export function encryptSecret(plaintext: string, options: EncryptionOptions = {}): string {
  const key = getEncryptionKey(options);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypts an `enc:v1:` value. Plaintext values are returned unchanged so the
 * function is safe to apply to mixed legacy data.
 */
export function decryptSecret(value: string, options: EncryptionOptions = {}): string {
  if (!value.startsWith(ENCRYPTED_PREFIX)) return value;
  const match = ENCRYPTED_PATTERN.exec(value);
  if (!match) throw new Error('Malformed encrypted secret: expected enc:v1:<iv>:<tag>:<cipher>');
  const [, ivB64, tagB64, cipherB64] = match as unknown as [string, string, string, string];
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(cipherB64, 'base64');
  if (iv.length !== IV_BYTES) throw new Error(`Malformed encrypted secret: IV must be ${IV_BYTES} bytes`);
  if (tag.length !== TAG_BYTES) throw new Error(`Malformed encrypted secret: tag must be ${TAG_BYTES} bytes`);
  const key = getEncryptionKey(options);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapStrings(value: unknown, transform: (input: string) => string): unknown {
  if (typeof value === 'string') return transform(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, transform));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = mapStrings(item, transform);
    return out;
  }
  return value;
}

/** Recursively encrypts every non-empty string leaf that is not yet encrypted. */
export function encryptSecretsInObject<T>(input: T, options: EncryptionOptions = {}): T {
  return mapStrings(input, (value) =>
    value !== '' && !isEncryptedSecret(value) ? encryptSecret(value, options) : value,
  ) as T;
}

/** Recursively decrypts every `enc:v1:` string leaf. */
export function decryptSecretsInObject<T>(input: T, options: EncryptionOptions = {}): T {
  return mapStrings(input, (value) => (value.startsWith(ENCRYPTED_PREFIX) ? decryptSecret(value, options) : value)) as T;
}

/** Constant-time comparison for hashed secrets (e.g. API key digests). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
