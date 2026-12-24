import { redactSensitiveText } from '@agent-fabric/core/ops';
import { REDACTED } from './contract.js';
import { isPlainObject } from './paths.js';

/**
 * Replaces every occurrence of a known secret, also URL- and JSON-encoded.
 * Patterns alone miss opaque keys, so the exact values come first.
 */
export function createScrubber(secrets: Iterable<unknown>) {
  const needles = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 3 || secret === 'not-needed' || secret === REDACTED) continue;
    needles.add(secret);
    needles.add(encodeURIComponent(secret));
    needles.add(JSON.stringify(secret).slice(1, -1));
  }
  // Longest first, so a secret that contains another is removed whole.
  const ordered = [...needles].sort((a, b) => b.length - a.length);

  const exact = (text: string): string => ordered.reduce((out, needle) => out.split(needle).join(REDACTED), text);
  const deep = <T>(value: T): T => {
    if (typeof value === 'string') return exact(value) as T;
    if (Array.isArray(value)) return value.map(deep) as T;
    if (isPlainObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)])) as T;
    }
    return value;
  };
  return {
    deep,
    /** For free text from a provider or a failure: exact values, then patterns. */
    text: (value: string): string => redactSensitiveText(exact(value)),
  };
}
