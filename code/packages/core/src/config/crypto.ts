import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { getEnvOrFile } from './env.js';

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
 * When no key is configured the module falls back to a fixed, publicly known
 * development key so that local/standalone SQLite installs work out of the
 * box. Production deployments must set `APP_ENCRYPTION_KEY`; pass
 * `{ requireKey: true }` to make the absence of a key a hard failure.
 */

export const ENCRYPTED_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const DEV_FALLBACK_SEED = 'af-core-development-key-do-not-use-in-production';

const ENCRYPTED_PATTERN = /^enc:v1:([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]*)$/;

export interface EncryptionOptions {
  /** Throw when `APP_ENCRYPTION_KEY` is unset instead of using the dev key. */
  requireKey?: boolean;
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
  const { requireKey = false, env = process.env } = options;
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
