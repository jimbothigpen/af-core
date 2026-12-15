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
