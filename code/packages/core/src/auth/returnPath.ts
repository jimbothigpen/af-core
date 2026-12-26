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

function hasUnsafePathChars(value: string): boolean {
  return (
    !value.startsWith('/') ||
    value.includes('//') ||
    value.includes('\\') ||
    CONTROL_CHARS_RE.test(value)
  );
}

/**
 * Validates that `value` is a safe relative path on the current site.
 *
 * Refuses non-strings, empty strings, relative paths without a leading `/`,
 * `//`, `\`, control characters, and percent-encoded / double-encoded forms
 * of those sequences, falling back to `'/'`.
 */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '/';
  if (hasUnsafePathChars(value)) return '/';

  let decoded = value;
  for (let i = 0; i < MAX_DECODE_PASSES && decoded.includes('%'); i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      return '/';
    }
    if (hasUnsafePathChars(decoded)) return '/';
  }

  try {
    const parsed = new URL(value, 'https://placeholder.invalid');
    if (parsed.origin !== 'https://placeholder.invalid') return '/';
  } catch {
    return '/';
  }

  return value;
}
