/**
 * Same-site return path validation for `@agent-fabric/core/auth`.
 *
 * Ensures post-login and post-logout redirect targets stay on the current site
 * and cannot be abused for open redirects or header/control-character injection.
 */

// C0 controls (0x00-0x1f), DEL (0x7f), and C1 controls (0x80-0x9f).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_DECODE_PASSES = 3;
const MAX_RETURN_PATH_LENGTH = 1024;

function splitPathPart(value: string): string {
  const q = value.indexOf('?');
  const h = value.indexOf('#');
  let end = value.length;
  if (q !== -1 && q < end) end = q;
  if (h !== -1 && h < end) end = h;
  return value.slice(0, end);
}

function hasUnsafePathChars(pathPart: string): boolean {
  return !pathPart.startsWith('/') || pathPart.includes('//') || pathPart.includes('\\');
}

/**
 * Validates that `value` is a safe relative path on the current site and returns
 * its ASCII-encoded `pathname + search + hash` form.
 *
 * Refuses non-strings, empty strings, relative paths without a leading `/`,
 * `//` or `\` in the path portion (including percent-encoded / double-encoded forms),
 * control characters anywhere, and paths exceeding 1024 characters after encoding,
 * falling back to `'/'`.
 */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '/';
  if (CONTROL_CHARS_RE.test(value)) return '/';

  const rawPath = splitPathPart(value);
  if (hasUnsafePathChars(rawPath)) return '/';

  let decoded = value;
  let decodedPath = rawPath;
  for (let i = 0; i < MAX_DECODE_PASSES && (decoded.includes('%') || decodedPath.includes('%')); i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      const nextPath = decodeURIComponent(decodedPath);
      if (next === decoded && nextPath === decodedPath) break;
      decoded = next;
      decodedPath = nextPath;
    } catch {
      return '/';
    }
    if (CONTROL_CHARS_RE.test(decoded) || hasUnsafePathChars(decodedPath)) return '/';
  }

  try {
    const parsed = new URL(value, 'https://placeholder.invalid');
    if (parsed.origin !== 'https://placeholder.invalid') return '/';
    const encoded = parsed.pathname + parsed.search + parsed.hash;
    if (encoded.length > MAX_RETURN_PATH_LENGTH) return '/';
    return encoded;
  } catch {
    return '/';
  }
}
