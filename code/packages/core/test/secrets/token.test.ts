import { describe, expect, it } from 'vitest';
import {
  signHmacToken,
  signPayload,
  timingSafeEqualString,
  verifyHmacToken,
  verifyPayload,
} from '../../src/secrets/token.js';

const SECRET = 'test-signing-secret-0123456789abcdef';

describe('secrets/token', () => {
  describe('timingSafeEqualString', () => {
    it('returns true for identical strings and false for different strings', () => {
      expect(timingSafeEqualString('abc-123', 'abc-123')).toBe(true);
      expect(timingSafeEqualString('', '')).toBe(true);
      expect(timingSafeEqualString('abc-123', 'abc-124')).toBe(false);
      expect(timingSafeEqualString('abc-123', 'abc-1234')).toBe(false);
      expect(timingSafeEqualString('abc', '')).toBe(false);
    });
  });

  describe('signHmacToken / verifyHmacToken', () => {
    it('signs and verifies a valid string or buffer payload', () => {
      const token = signHmacToken('hello-proxy', SECRET);
      const verified = verifyHmacToken(token, SECRET);
      expect(verified).not.toBeNull();
      expect(verified?.toString('utf8')).toBe('hello-proxy');

      const binPayload = Buffer.from([1, 2, 3, 4, 255]);
      const binToken = signHmacToken(binPayload, Buffer.from(SECRET, 'utf8'));
      const binVerified = verifyHmacToken(binToken, Buffer.from(SECRET, 'utf8'));
      expect(binVerified).toEqual(binPayload);
    });

    it('rejects tampered tokens or wrong secrets', () => {
      const token = signHmacToken('grant:read', SECRET);
      const [payloadPart = '', sigPart = ''] = token.split('.');
      const tamperedPayload = `${Buffer.from('grant:admin', 'utf8').toString('base64url')}.${sigPart}`;
      const tamperedSig = `${payloadPart}.${sigPart.slice(0, -1)}${sigPart.endsWith('A') ? 'B' : 'A'}`;

      expect(verifyHmacToken(tamperedPayload, SECRET)).toBeNull();
      expect(verifyHmacToken(tamperedSig, SECRET)).toBeNull();
      expect(verifyHmacToken(token, 'wrong-secret')).toBeNull();
    });

    it('rejects malformed tokens', () => {
      expect(verifyHmacToken('', SECRET)).toBeNull();
      expect(verifyHmacToken('no-dot', SECRET)).toBeNull();
      expect(verifyHmacToken('a.b.c', SECRET)).toBeNull();
      expect(verifyHmacToken('.sig', SECRET)).toBeNull();
      expect(verifyHmacToken('payload.', SECRET)).toBeNull();
    });

    it('throws on empty secret', () => {
      expect(() => signHmacToken('hello', '')).toThrow(/secret/i);
      expect(() => signHmacToken('hello', Buffer.alloc(0))).toThrow(/secret/i);
      const token = signHmacToken('hello', SECRET);
      expect(() => verifyHmacToken(token, '')).toThrow(/secret/i);
      expect(() => verifyHmacToken(token, Buffer.alloc(0))).toThrow(/secret/i);
    });
  });

  describe('signPayload / verifyPayload', () => {
    it('signs and verifies a valid JSON payload with ttlSeconds', () => {
      const nowMs = 1_700_000_000_000;
      const token = signPayload({ sub: 'runner-1', scope: 'socket' }, SECRET, {
        ttlSeconds: 60,
        nowMs,
      });

      const ok = verifyPayload<{ sub: string; scope: string; exp: number }>(token, SECRET, {
        nowMs: nowMs + 30_000,
      });
      expect(ok).toEqual({
        valid: true,
        payload: {
          sub: 'runner-1',
          scope: 'socket',
          exp: 1_700_000_060,
        },
      });
    });

    it('rejects expired payloads', () => {
      const nowMs = 1_700_000_000_000;
      const token = signPayload({ sub: 'runner-1' }, SECRET, {
        ttlSeconds: 60,
        nowMs,
      });

      const expired = verifyPayload(token, SECRET, { nowMs: nowMs + 60_000 });
      expect(expired).toEqual({ valid: false, reason: 'expired' });
    });

    it('rejects tampered payloads with invalid_signature', () => {
      const token = signPayload({ sub: 'runner-1' }, SECRET);
      const [, sigPart] = token.split('.');
      const forgedPayload = Buffer.from(JSON.stringify({ sub: 'admin' }), 'utf8').toString('base64url');
      const result = verifyPayload(`${forgedPayload}.${sigPart}`, SECRET);
      expect(result).toEqual({ valid: false, reason: 'invalid_signature' });
    });

    it('rejects malformed tokens and non-object JSON payloads', () => {
      expect(verifyPayload('not-a-token', SECRET)).toEqual({
        valid: false,
        reason: 'malformed',
      });
      expect(verifyPayload('a.b.c', SECRET)).toEqual({
        valid: false,
        reason: 'malformed',
      });

      const nonJsonToken = signHmacToken('not-json', SECRET);
      expect(verifyPayload(nonJsonToken, SECRET)).toEqual({
        valid: false,
        reason: 'malformed',
      });

      const arrayToken = signHmacToken(JSON.stringify(['a', 'b']), SECRET);
      expect(verifyPayload(arrayToken, SECRET)).toEqual({
        valid: false,
        reason: 'malformed',
      });

      const missingExpToken = signPayload({ sub: 'runner-1' }, SECRET);
      expect(verifyPayload(missingExpToken, SECRET, { requireExp: true })).toEqual({
        valid: false,
        reason: 'malformed',
      });
    });

    it('throws on empty secret', () => {
      expect(() => signPayload({ sub: 'runner-1' }, '')).toThrow(/secret/i);
      const token = signPayload({ sub: 'runner-1' }, SECRET);
      expect(() => verifyPayload(token, '')).toThrow(/secret/i);
    });
  });
});
