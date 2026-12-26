import { describe, expect, it } from 'vitest';
import { safeReturnPath } from '../../src/auth/returnPath.js';

describe('safeReturnPath', () => {
  it('allows root and normal same-site paths', () => {
    expect(safeReturnPath('/')).toBe('/');
    expect(safeReturnPath('/dashboard')).toBe('/dashboard');
    expect(safeReturnPath('/projects/42?tab=runs&q=hello%20world#top')).toBe(
      '/projects/42?tab=runs&q=hello%20world#top',
    );
  });

  it('defaults empty, non-string, or whitespace-only values to /', () => {
    expect(safeReturnPath(undefined)).toBe('/');
    expect(safeReturnPath(null)).toBe('/');
    expect(safeReturnPath('')).toBe('/');
    expect(safeReturnPath('   ')).toBe('/');
    expect(safeReturnPath(123 as unknown as string)).toBe('/');
  });

  it('refuses relative paths without a leading slash or with leading whitespace', () => {
    expect(safeReturnPath('dashboard')).toBe('/');
    expect(safeReturnPath(' /dashboard')).toBe('/');
  });

  it('refuses protocol-relative and double-slash paths', () => {
    expect(safeReturnPath('//evil.com')).toBe('/');
    expect(safeReturnPath('///evil.com/path')).toBe('/');
    expect(safeReturnPath('/a//b')).toBe('/');
  });

  it('refuses backslashes (af-agnt task 59a51804)', () => {
    expect(safeReturnPath('/\\evil.com')).toBe('/');
    expect(safeReturnPath('\\\\evil.com')).toBe('/');
    expect(safeReturnPath('/foo\\bar')).toBe('/');
  });

  it('refuses external URLs and dangerous schemes', () => {
    expect(safeReturnPath('https://evil.com/path')).toBe('/');
    expect(safeReturnPath('http://evil.com')).toBe('/');
    expect(safeReturnPath('javascript:alert(1)')).toBe('/');
    expect(safeReturnPath('data:text/html,<script>alert(1)</script>')).toBe('/');
  });

  it('refuses control characters (af-agnt task 59a51804)', () => {
    expect(safeReturnPath('/foo\nbar')).toBe('/');
    expect(safeReturnPath('/foo\r\nSet-Cookie: a=1')).toBe('/');
    expect(safeReturnPath('/foo\tbar')).toBe('/');
    expect(safeReturnPath('/foo\0bar')).toBe('/');
    expect(safeReturnPath('/foo\x7fbar')).toBe('/');
  });

  it('refuses encoded and double-encoded forms of //, \\, and control characters', () => {
    expect(safeReturnPath('/%2fevil.com')).toBe('/');
    expect(safeReturnPath('/%2Fevil.com')).toBe('/');
    expect(safeReturnPath('/%5cevil.com')).toBe('/');
    expect(safeReturnPath('/%5Cevil.com')).toBe('/');
    expect(safeReturnPath('/%0aevil')).toBe('/');
    expect(safeReturnPath('/%0d%0aevil')).toBe('/');
    expect(safeReturnPath('/%252fevil.com')).toBe('/');
    expect(safeReturnPath('/%255cevil.com')).toBe('/');
    expect(safeReturnPath('/%ZZ')).toBe('/');
  });

  it('returns ASCII-encoded paths for non-ASCII and space characters', () => {
    expect(safeReturnPath('/日本')).toBe('/%E6%97%A5%E6%9C%AC');
    expect(safeReturnPath('/a b')).toBe('/a%20b');
    expect(safeReturnPath('/straße?x=ü')).toBe('/stra%C3%9Fe?x=%C3%BC');
  });

  it('allows // and encoded // in query parameters while still refusing control chars', () => {
    expect(safeReturnPath('/x?u=https%3A%2F%2Fy.z')).toBe('/x?u=https%3A%2F%2Fy.z');
    expect(safeReturnPath('/x?u=https://y.z')).toBe('/x?u=https://y.z');
    expect(safeReturnPath('/x?a=%0a')).toBe('/');
  });

  it('falls back to / when encoded length exceeds 1024 characters', () => {
    expect(safeReturnPath(`/${'a'.repeat(1023)}`)).toBe(`/${'a'.repeat(1023)}`);
    expect(safeReturnPath(`/${'a'.repeat(1024)}`)).toBe('/');
    expect(safeReturnPath(`/${'a'.repeat(6000)}`)).toBe('/');
    expect(safeReturnPath(`/${'日'.repeat(200)}`)).toBe('/');
  });
});
