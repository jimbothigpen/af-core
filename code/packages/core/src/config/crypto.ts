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
export const ENCRYPTED_V2_PREFIX = 'enc:v2:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+=*$/;
const DEV_FALLBACK_SEED = 'af-core-development-key-do-not-use-in-production';

const ENCRYPTED_PATTERN = /^enc:v1:([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]*)$/;
const ENCRYPTED_V2_PATTERN = /^enc:v2:([^:]+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]*)$/;

export type EncryptionFormat = 'enc:v1' | 'enc:v2';
export type DecryptionCodec = 'enc:v1' | 'enc:v2' | 'msgs-v1' | 'task-columns';

export interface EncryptionKeyEntry {
  id: string;
  key: string | Buffer;
}

export interface TaskColumnsEncryptedSecret {
  encryptedValue: string;
  iv: string;
  authTag: string;
}

export interface EncryptionOptions {
  /** Throw when `APP_ENCRYPTION_KEY` is unset instead of using the dev key (defaults to `true`). */
  requireKey?: boolean;
  /** Explicit opt-in to fall back to the development key when `APP_ENCRYPTION_KEY` is unset (ignored in production). */
  allowInsecureDevKey?: boolean;
  /** Override the environment (useful for tests). */
  env?: NodeJS.ProcessEnv;
  /** Ordered key ring (`keys[0]` is used for writing; any matching `id` can decrypt `enc:v2:`). */
  keys?: readonly EncryptionKeyEntry[];
  /** Wire format used by `encryptSecret` (defaults to `'enc:v1'`). */
  writeFormat?: EncryptionFormat;
  /** Codec used by `decryptSecret` (defaults to `'enc:v1'`, which also reads `'enc:v2'`). */
  codec?: DecryptionCodec;
  /** Explicit key override (used by `'msgs-v1'` / `'task-columns'` or single-key calls). */
  key?: string | Buffer;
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

function resolveBufferKey(key: string | Buffer, deriveFromString: (value: string) => Buffer): Buffer {
  if (Buffer.isBuffer(key)) {
    if (key.length !== 32) throw new EncryptionKeyError('Encryption key Buffer must be 32 bytes');
    return key;
  }
  return deriveFromString(key);
}

function decodeMsgsKey(value: string): Buffer {
  if (HEX_KEY.test(value)) return Buffer.from(value, 'hex');
  if (BASE64_PATTERN.test(value)) {
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length === 32) return decoded;
  }
  if (value.length >= MIN_ENCRYPTION_KEY_CHARS) {
    return createHash('sha256').update(value).digest();
  }
  throw new EncryptionKeyError(
    'Encryption key must be a base64-encoded 32-byte key, 64-char hex key, or passphrase of at least 16 characters',
  );
}

function decodeTaskColumnsKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) {
    throw new EncryptionKeyError('TASK_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }
  return key;
}

function resolveCodecKey(
  options: EncryptionOptions,
  deriveFromString: (value: string) => Buffer,
  envNames: readonly string[],
  missingMessage: string,
): Buffer {
  if (options.key !== undefined) return resolveBufferKey(options.key, deriveFromString);
  if (options.keys && options.keys.length > 0) {
    return resolveBufferKey(options.keys[0]!.key, deriveFromString);
  }
  const env = options.env ?? process.env;
  for (const name of envNames) {
    const val = getEnvOrFile(name, env);
    if (val !== undefined && val !== '') return deriveFromString(val);
  }
  throw new EncryptionKeyError(missingMessage);
}

function aesGcmEncrypt(plaintext: string, key: Buffer): { iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

function aesGcmDecrypt(iv: Buffer, tag: Buffer, ciphertext: Buffer, key: Buffer): string {
  if (iv.length !== IV_BYTES) throw new Error(`Malformed encrypted secret: IV must be ${IV_BYTES} bytes`);
  if (tag.length !== TAG_BYTES) throw new Error(`Malformed encrypted secret: tag must be ${TAG_BYTES} bytes`);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new EncryptionKeyError('Failed to decrypt secret: authentication failed (wrong key or tampered ciphertext)');
  }
}

/** True when the value already uses the `enc:v1:` or `enc:v2:` wire format. */
export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === 'string' && (ENCRYPTED_PATTERN.test(value) || ENCRYPTED_V2_PATTERN.test(value));
}

/** Encrypts a UTF-8 string into `enc:v1:<iv>:<tag>:<cipher>` or `enc:v2:<id>:<iv>:<tag>:<cipher>`. */
export function encryptSecret(plaintext: string, options: EncryptionOptions = {}): string {
  const writeFormat = options.writeFormat ?? 'enc:v1';
  if (writeFormat === 'enc:v2') {
    if (!options.keys || options.keys.length === 0) {
      throw new EncryptionKeyError('keys must contain at least one { id, key } entry when writeFormat is enc:v2');
    }
    const primary = options.keys[0]!;
    if (!primary.id || primary.id.includes(':')) {
      throw new EncryptionKeyError('Encryption key id must be non-empty and must not contain ":"');
    }
    const key = resolveBufferKey(primary.key, deriveKey);
    const { iv, tag, ciphertext } = aesGcmEncrypt(plaintext, key);
    return `${ENCRYPTED_V2_PREFIX}${primary.id}:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  const key = options.keys?.length
    ? resolveBufferKey(options.keys[0]!.key, deriveKey)
    : options.key !== undefined
      ? resolveBufferKey(options.key, deriveKey)
      : getEncryptionKey(options);
  const { iv, tag, ciphertext } = aesGcmEncrypt(plaintext, key);
  return `${ENCRYPTED_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

function decryptMsgsV1(value: string, options: EncryptionOptions): string {
  const parts = value.split('.');
  if (parts.length !== 4) throw new Error('Invalid encrypted secret');
  const [version, ivValue, tagValue, ciphertextValue] = parts;
  if (version !== 'v1' || !ivValue || !tagValue || !ciphertextValue) {
    throw new Error('Invalid encrypted secret');
  }
  const key = resolveCodecKey(
    options,
    decodeMsgsKey,
    ['MSGS_ENCRYPTION_KEY', 'APP_ENCRYPTION_KEY'],
    'Encryption key is required for msgs-v1 codec',
  );
  return aesGcmDecrypt(
    Buffer.from(ivValue, 'base64url'),
    Buffer.from(tagValue, 'base64url'),
    Buffer.from(ciphertextValue, 'base64url'),
    key,
  );
}

function decryptTaskColumns(value: TaskColumnsEncryptedSecret, options: EncryptionOptions): string {
  if (
    !isPlainObject(value) ||
    typeof value.encryptedValue !== 'string' ||
    typeof value.iv !== 'string' ||
    value.iv.length === 0 ||
    typeof value.authTag !== 'string' ||
    value.authTag.length === 0
  ) {
    throw new Error('Invalid task-columns encrypted secret: expected { encryptedValue, iv, authTag }');
  }
  const key = resolveCodecKey(
    options,
    decodeTaskColumnsKey,
    ['TASK_ENCRYPTION_KEY', 'LDGR_ENCRYPTION_KEY'],
    'TASK_ENCRYPTION_KEY is required for task-columns codec',
  );
  return aesGcmDecrypt(
    Buffer.from(value.iv, 'base64'),
    Buffer.from(value.authTag, 'base64'),
    Buffer.from(value.encryptedValue, 'base64'),
    key,
  );
}

function decryptEncV2(value: string, options: EncryptionOptions): string {
  const match = ENCRYPTED_V2_PATTERN.exec(value);
  if (!match) throw new Error('Malformed encrypted secret: expected enc:v2:<keyId>:<iv>:<tag>:<cipher>');
  const [, keyId, ivB64, tagB64, cipherB64] = match as unknown as [string, string, string, string, string];
  if (!options.keys || options.keys.length === 0) {
    throw new EncryptionKeyError(`Cannot decrypt enc:v2 secret: no keys configured for key id "${keyId}"`);
  }
  const entry = options.keys.find((k) => k.id === keyId);
  if (!entry) {
    throw new EncryptionKeyError(`Unknown encryption key id "${keyId}"`);
  }
  const key = resolveBufferKey(entry.key, deriveKey);
  return aesGcmDecrypt(Buffer.from(ivB64, 'base64'), Buffer.from(tagB64, 'base64'), Buffer.from(cipherB64, 'base64'), key);
}

function decryptEncV1(value: string, options: EncryptionOptions): string {
  const match = ENCRYPTED_PATTERN.exec(value);
  if (!match) throw new Error('Malformed encrypted secret: expected enc:v1:<iv>:<tag>:<cipher>');
  const [, ivB64, tagB64, cipherB64] = match as unknown as [string, string, string, string];
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(cipherB64, 'base64');

  if (options.keys && options.keys.length > 0) {
    let lastError: unknown;
    for (const entry of options.keys) {
      try {
        return aesGcmDecrypt(iv, tag, ciphertext, resolveBufferKey(entry.key, deriveKey));
      } catch (err) {
        if (!(err instanceof EncryptionKeyError)) throw err;
        lastError = err;
      }
    }
    throw lastError;
  }

  const key = options.key !== undefined ? resolveBufferKey(options.key, deriveKey) : getEncryptionKey(options);
  return aesGcmDecrypt(iv, tag, ciphertext, key);
}

/**
 * Decrypts a secret using the selected codec (`'enc:v1'` default, `'enc:v2'`,
 * `'msgs-v1'`, or `'task-columns'`). For `'enc:v1'` (default), plaintext values
 * are returned unchanged and `'enc:v2:'` values are also accepted.
 */
export function decryptSecret(value: string | TaskColumnsEncryptedSecret, options: EncryptionOptions = {}): string {
  const codec = options.codec ?? 'enc:v1';
  if (codec === 'task-columns') {
    return decryptTaskColumns(value as TaskColumnsEncryptedSecret, options);
  }
  if (typeof value !== 'string') {
    throw new Error(`Invalid encrypted secret: expected string for codec "${codec}"`);
  }
  if (codec === 'msgs-v1') {
    return decryptMsgsV1(value, options);
  }
  if (codec === 'enc:v2' || value.startsWith(ENCRYPTED_V2_PREFIX)) {
    return decryptEncV2(value, options);
  }
  if (!value.startsWith(ENCRYPTED_PREFIX)) return value;
  return decryptEncV1(value, options);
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

/** Recursively decrypts every `enc:v1:` or `enc:v2:` string leaf. */
export function decryptSecretsInObject<T>(input: T, options: EncryptionOptions = {}): T {
  return mapStrings(input, (value) =>
    value.startsWith(ENCRYPTED_PREFIX) || value.startsWith(ENCRYPTED_V2_PREFIX)
      ? decryptSecret(value, options)
      : value,
  ) as T;
}

/** Constant-time comparison for hashed secrets (e.g. API key digests). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
