import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ENCRYPTED_PREFIX,
  decryptSecret,
  decryptSecretsInObject,
  encryptSecret,
  encryptSecretsInObject,
  EncryptionKeyError,
  getEncryptionKey,
  hasEncryptionKey,
  isEncryptedSecret,
  requireEncryptionKey,
  safeEqual,
} from '../../src/config/crypto.js';

const HEX_KEY = 'a'.repeat(64);
const OTHER_HEX_KEY = 'b'.repeat(64);
const dir = mkdtempSync(join(tmpdir(), 'af-core-crypto-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ APP_ENCRYPTION_KEY: HEX_KEY, ...extra });

describe('key derivation', () => {
  it('uses a 64-char hex value as the raw key', () => {
    const key = getEncryptionKey({ env: env() });
    expect(key).toHaveLength(32);
    expect(key.equals(Buffer.from(HEX_KEY, 'hex'))).toBe(true);
  });

  it('hashes a passphrase with SHA-256', () => {
    const key = getEncryptionKey({ env: env({ APP_ENCRYPTION_KEY: 'a passphrase' }) });
    expect(key).toHaveLength(32);
    expect(key.equals(Buffer.from(HEX_KEY, 'hex'))).toBe(false);
  });

  it('reads the key from APP_ENCRYPTION_KEY_FILE', () => {
    const path = join(dir, 'key.txt');
    writeFileSync(path, `${OTHER_HEX_KEY}\n`, 'utf8');
    const key = getEncryptionKey({ env: { APP_ENCRYPTION_KEY_FILE: path } });
    expect(key.equals(Buffer.from(OTHER_HEX_KEY, 'hex'))).toBe(true);
  });

  it('reports whether a key is configured', () => {
    expect(hasEncryptionKey(env())).toBe(true);
    expect(hasEncryptionKey({})).toBe(false);
  });

  it('fails closed by default when no key exists (CORE-009)', () => {
    expect(() => getEncryptionKey({ env: {} })).toThrow(/APP_ENCRYPTION_KEY/);
    expect(() => encryptSecret('x', { env: {} })).toThrow(/APP_ENCRYPTION_KEY/);
    expect(() => getEncryptionKey({ requireKey: true, env: {} })).toThrow(/APP_ENCRYPTION_KEY/);
    expect(() => encryptSecret('x', { requireKey: true, env: {} })).toThrow(/APP_ENCRYPTION_KEY/);
  });

  it('falls back to a development key only when explicitly opted in outside production', () => {
    const key = getEncryptionKey({ env: {}, allowInsecureDevKey: true });
    expect(key).toHaveLength(32);
    const cipher = encryptSecret('dev', { env: {}, allowInsecureDevKey: true });
    expect(decryptSecret(cipher, { env: {}, allowInsecureDevKey: true })).toBe('dev');

    const legacyOptOutCipher = encryptSecret('dev2', { env: {}, requireKey: false });
    expect(decryptSecret(legacyOptOutCipher, { env: {}, requireKey: false })).toBe('dev2');

    expect(() =>
      getEncryptionKey({ env: { NODE_ENV: 'production' }, allowInsecureDevKey: true }),
    ).toThrow(/APP_ENCRYPTION_KEY/);
  });
});

describe('encryptSecret / decryptSecret', () => {
  it('round-trips UTF-8 content', () => {
    const plaintext = 'hunter2 — ünïcode ✓';
    const encrypted = encryptSecret(plaintext, { env: env() });
    expect(decryptSecret(encrypted, { env: env() })).toBe(plaintext);
  });

  it('produces the documented enc:v1 wire format', () => {
    const encrypted = encryptSecret('secret', { env: env() });
    expect(encrypted.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    const parts = encrypted.split(':');
    expect(parts).toHaveLength(5);
    expect(parts[0]).toBe('enc');
    expect(parts[1]).toBe('v1');
    expect(Buffer.from(parts[2]!, 'base64')).toHaveLength(12); // IV
    expect(Buffer.from(parts[3]!, 'base64')).toHaveLength(16); // auth tag
    expect(parts[4]!.length).toBeGreaterThan(0);
  });

  it('uses a fresh IV per call', () => {
    const a = encryptSecret('same', { env: env() });
    const b = encryptSecret('same', { env: env() });
    expect(a).not.toBe(b);
    expect(decryptSecret(a, { env: env() })).toBe('same');
    expect(decryptSecret(b, { env: env() })).toBe('same');
  });

  it('fails authentication when the ciphertext is tampered with', () => {
    const encrypted = encryptSecret('secret', { env: env() });
    const parts = encrypted.split(':');
    const cipher = Buffer.from(parts[4]!, 'base64');
    cipher[0] = cipher[0]! ^ 0xff;
    parts[4] = cipher.toString('base64');
    expect(() => decryptSecret(parts.join(':'), { env: env() })).toThrow();
  });

  it('fails authentication with the wrong key', () => {
    const encrypted = encryptSecret('secret', { env: env() });
    expect(() => decryptSecret(encrypted, { env: env({ APP_ENCRYPTION_KEY: OTHER_HEX_KEY }) })).toThrow();
  });

  it('returns plaintext values unchanged', () => {
    expect(decryptSecret('not-encrypted', { env: env() })).toBe('not-encrypted');
  });

  it('rejects malformed encrypted payloads', () => {
    expect(() => decryptSecret('enc:v1:bad', { env: env() })).toThrow(/Malformed/);
  });
});

describe('isEncryptedSecret', () => {
  it('detects the wire format only', () => {
    expect(isEncryptedSecret(encryptSecret('x', { env: env() }))).toBe(true);
    expect(isEncryptedSecret('plain')).toBe(false);
    expect(isEncryptedSecret(42)).toBe(false);
  });
});

describe('object helpers', () => {
  const sample = {
    name: 'service',
    nested: { apiKey: 'sk-test', list: ['one', 'two'], count: 3 },
    empty: '',
  };

  it('round-trips nested objects', () => {
    const encrypted = encryptSecretsInObject(sample, { env: env() });
    expect(encrypted.name.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(encrypted.nested.apiKey.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(encrypted.nested.list.every((v) => v.startsWith(ENCRYPTED_PREFIX))).toBe(true);
    expect(encrypted.nested.count).toBe(3);
    expect(encrypted.empty).toBe('');
    expect(decryptSecretsInObject(encrypted, { env: env() })).toEqual(sample);
  });

  it('does not double-encrypt already encrypted values', () => {
    const once = encryptSecretsInObject({ a: 'value' }, { env: env() });
    const twice = encryptSecretsInObject(once, { env: env() });
    expect(twice).toEqual(once);
  });
});

describe('safeEqual', () => {
  it('compares equal and unequal strings', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('requireEncryptionKey (X11)', () => {
  it('accepts a configured 64-char hex key', () => {
    expect(requireEncryptionKey({ APP_ENCRYPTION_KEY: HEX_KEY }).length).toBe(32);
  });

  it('accepts a sufficiently long passphrase', () => {
    expect(requireEncryptionKey({ APP_ENCRYPTION_KEY: 'correct-horse-battery-staple' }).length).toBe(32);
  });

  it('refuses a missing key', () => {
    expect(() => requireEncryptionKey({})).toThrow(EncryptionKeyError);
    expect(() => requireEncryptionKey({ APP_ENCRYPTION_KEY: '   ' })).toThrow(/required/);
  });

  it('refuses the public development seed and placeholder values', () => {
    expect(() =>
      requireEncryptionKey({ APP_ENCRYPTION_KEY: 'af-core-development-key-do-not-use-in-production' }),
    ).toThrow(/development key/);
    expect(() => requireEncryptionKey({ APP_ENCRYPTION_KEY: 'your-secret-here' })).toThrow(EncryptionKeyError);
  });

  it('refuses a short key', () => {
    expect(() => requireEncryptionKey({ APP_ENCRYPTION_KEY: 'short' })).toThrow(/at least/);
  });

  it('reads the key from a file', () => {
    const file = join(dir, 'enc.key');
    writeFileSync(file, HEX_KEY);
    expect(requireEncryptionKey({ APP_ENCRYPTION_KEY_FILE: file }).length).toBe(32);
  });
});

describe('legacy codecs (core-211)', () => {
  // Fixed sample values generated once with the af-msgs v1 appendix code.
  const MSGS_HEX_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const MSGS_HEX_CIPHER = 'v1.6lFVPUcRBXbalxgx.LX7joNYbp8udcYy5thc1fg.i_PwYw6nSqYIfU5ldwlS';

  const MSGS_B64_KEY = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=';
  const MSGS_B64_CIPHER = 'v1.RXEvLMnABGc-oQg6.xbfXWQSCKVj1MAZnw8Et3Q.Q8MWD41LT_i78vLe7wS7';

  const MSGS_PASS_KEY = 'af-msgs-passphrase-16plus';
  const MSGS_PASS_CIPHER = 'v1.9_rGq46tFP_b8t6_.KwKP0A9WyGhc37dYGAZ2Bw.o-E3dzG5N0Zm4OBz3m3T3w';

  // Fixed sample value generated once with the af-task task-columns appendix code.
  const TASK_B64_KEY = 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=';
  const TASK_COLUMNS_SECRET = {
    encryptedValue: 'cZEVX22hX/8NsuyVL8Egyx+pCQ==',
    iv: '7qZXqSE3WJmzgIg2',
    authTag: '5+6VDUJcSRjAa47mwTAyIA==',
  };

  it('decrypts fixed msgs-v1 samples with hex, base64, and passphrase keys', () => {
    expect(decryptSecret(MSGS_HEX_CIPHER, { codec: 'msgs-v1', key: MSGS_HEX_KEY })).toBe('msgs-hex-secret');
    expect(decryptSecret(MSGS_B64_CIPHER, { codec: 'msgs-v1', key: MSGS_B64_KEY })).toBe('msgs-b64-secret');
    expect(decryptSecret(MSGS_PASS_CIPHER, { codec: 'msgs-v1', key: MSGS_PASS_KEY })).toBe('msgs-pass-secret');
  });

  it('gives a clear error when msgs-v1 uses the wrong key or malformed payload', () => {
    expect(() => decryptSecret(MSGS_HEX_CIPHER, { codec: 'msgs-v1', key: OTHER_HEX_KEY })).toThrow(/wrong key/i);
    expect(() => decryptSecret('v1.bad', { codec: 'msgs-v1', key: MSGS_HEX_KEY })).toThrow(/Invalid/i);
    expect(() => decryptSecret(MSGS_HEX_CIPHER, { codec: 'msgs-v1', key: 'too-short' })).toThrow(/Encryption key/);
  });

  it('decrypts fixed task-columns sample with explicit key or TASK_ENCRYPTION_KEY env', () => {
    expect(decryptSecret(TASK_COLUMNS_SECRET, { codec: 'task-columns', key: TASK_B64_KEY })).toBe(
      'task-columns-secret',
    );
    expect(
      decryptSecret(TASK_COLUMNS_SECRET, { codec: 'task-columns', env: { TASK_ENCRYPTION_KEY: TASK_B64_KEY } }),
    ).toBe('task-columns-secret');
  });

  it('gives a clear error when task-columns uses the wrong key or invalid key', () => {
    const wrongTaskKey = Buffer.alloc(32, 1).toString('base64');
    expect(() => decryptSecret(TASK_COLUMNS_SECRET, { codec: 'task-columns', key: wrongTaskKey })).toThrow(/wrong key/i);
    expect(() => decryptSecret(TASK_COLUMNS_SECRET, { codec: 'task-columns', key: 'not-32-bytes' })).toThrow(
      /32-byte/,
    );
  });
});

describe('enc:v2 and key rotation (core-211)', () => {
  it('keeps writeFormat default as enc:v1', () => {
    const encrypted = encryptSecret('default-format', { keys: [{ id: 'k1', key: HEX_KEY }] });
    expect(encrypted.startsWith('enc:v1:')).toBe(true);
    expect(decryptSecret(encrypted, { keys: [{ id: 'k1', key: HEX_KEY }] })).toBe('default-format');
  });

  it('round-trips enc:v2 carrying the first key id', () => {
    const keys = [{ id: 'k1', key: HEX_KEY }];
    const encrypted = encryptSecret('v2-secret', { writeFormat: 'enc:v2', keys });
    expect(encrypted.startsWith('enc:v2:k1:')).toBe(true);
    expect(isEncryptedSecret(encrypted)).toBe(true);
    expect(decryptSecret(encrypted, { keys })).toBe('v2-secret');
    expect(decryptSecret(encrypted, { codec: 'enc:v2', keys })).toBe('v2-secret');
  });

  it('writes with the first key and reads older secrets with the second key', () => {
    const oldEncrypted = encryptSecret('old-secret', {
      writeFormat: 'enc:v2',
      keys: [{ id: 'k1', key: HEX_KEY }],
    });
    const rotatedKeys = [
      { id: 'k2', key: OTHER_HEX_KEY },
      { id: 'k1', key: HEX_KEY },
    ];
    const newEncrypted = encryptSecret('new-secret', { writeFormat: 'enc:v2', keys: rotatedKeys });
    expect(newEncrypted.startsWith('enc:v2:k2:')).toBe(true);
    expect(decryptSecret(newEncrypted, { keys: rotatedKeys })).toBe('new-secret');
    expect(decryptSecret(oldEncrypted, { keys: rotatedKeys })).toBe('old-secret');

    const obj = encryptSecretsInObject({ a: 'val' }, { writeFormat: 'enc:v2', keys: rotatedKeys });
    expect(obj.a.startsWith('enc:v2:k2:')).toBe(true);
    expect(decryptSecretsInObject(obj, { keys: rotatedKeys })).toEqual({ a: 'val' });
  });

  it('gives a clear error for unknown key id or wrong key in enc:v2', () => {
    const encrypted = encryptSecret('v2-secret', {
      writeFormat: 'enc:v2',
      keys: [{ id: 'k1', key: HEX_KEY }],
    });
    expect(() => decryptSecret(encrypted, { keys: [{ id: 'k2', key: OTHER_HEX_KEY }] })).toThrow(
      /Unknown encryption key id "k1"/,
    );
    expect(() => decryptSecret(encrypted, { keys: [{ id: 'k1', key: OTHER_HEX_KEY }] })).toThrow(/wrong key/i);
  });
});
