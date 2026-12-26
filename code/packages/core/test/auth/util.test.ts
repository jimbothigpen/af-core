import { describe, expect, it } from 'vitest';
import { getCookie, parseBearer, parseCookies } from '../../src/auth/index.js';

describe('parseCookies', () => {
  it('parses cookie pairs, trims names and values, and decodes values', () => {
    expect(parseCookies('theme=dark; session=v1.a%2Eb; flag')).toEqual({
      theme: 'dark',
      session: 'v1.a.b',
    });
    expect(parseCookies(null)).toEqual({});
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies('')).toEqual({});
  });

  it('keeps the raw value when percent-decoding fails', () => {
    expect(parseCookies('bad=%E0%A4%A')).toEqual({ bad: '%E0%A4%A' });
  });
});

describe('getCookie', () => {
  it('reads a single cookie from a Request', () => {
    const req = new Request('https://api.example.test/', {
      headers: { cookie: 'a=1; session=abc' },
    });
    expect(getCookie(req, 'session')).toBe('abc');
    expect(getCookie(req, 'missing')).toBeUndefined();
    expect(getCookie(new Request('https://api.example.test/'), 'session')).toBeUndefined();
  });

  it('does not leak Object.prototype properties for toString, constructor, or __proto__', () => {
    const empty = new Request('https://api.example.test/', { headers: { cookie: 'a=1' } });
    expect(getCookie(empty, 'toString')).toBeUndefined();
    expect(getCookie(empty, 'constructor')).toBeUndefined();
    expect(getCookie(empty, '__proto__')).toBeUndefined();

    const withProtoNames = new Request('https://api.example.test/', {
      headers: { cookie: 'toString=ts; constructor=ct; __proto__=pr' },
    });
    expect(getCookie(withProtoNames, 'toString')).toBe('ts');
    expect(getCookie(withProtoNames, 'constructor')).toBe('ct');
    expect(getCookie(withProtoNames, '__proto__')).toBe('pr');
  });
});

describe('parseBearer', () => {
  it('returns the token for Bearer headers in any scheme case', () => {
    expect(parseBearer('Bearer af_live_token')).toBe('af_live_token');
    expect(parseBearer('bearer af_live_token')).toBe('af_live_token');
    expect(parseBearer('BEARER af_live_token')).toBe('af_live_token');
    expect(parseBearer('  Bearer   af_live_token  ')).toBe('af_live_token');
  });

  it('returns null when the header is absent', () => {
    expect(parseBearer(undefined)).toBeNull();
    expect(parseBearer(null)).toBeNull();
    expect(parseBearer('')).toBeNull();
    expect(parseBearer('   ')).toBeNull();
  });

  it('returns null for a wrong scheme', () => {
    expect(parseBearer('Basic dXNlcjpwYXNz')).toBeNull();
    expect(parseBearer('af_live_token')).toBeNull();
    expect(parseBearer('BearerX af_live_token')).toBeNull();
  });

  it('returns null when there is no token or more than one token', () => {
    expect(parseBearer('Bearer')).toBeNull();
    expect(parseBearer('Bearer ')).toBeNull();
    expect(parseBearer('Bearer one two')).toBeNull();
    expect(parseBearer('Bearer one, two')).toBeNull();
  });
});
