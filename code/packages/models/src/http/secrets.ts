import type { UIConfigField } from '../types.js';
import { REDACTED, type SecretsPort } from './contract.js';
import { getPath, isPlainObject, isSafeKey, leafPaths, setPath } from './paths.js';

export const secretPaths = (fields: readonly UIConfigField[]): string[] =>
  fields.filter((field) => field.type === 'password').map((field) => field.key);

/**
 * Incoming wins key by key; keys it does not mention are kept. An object is
 * merged only when a declared field lies inside it, so a free-form map is stored
 * exactly as sent.
 */
function mergeObjects(
  stored: Record<string, any>,
  incoming: Record<string, any>,
  declared: readonly string[],
  prefix: string,
): Record<string, any> {
  const out: Record<string, any> = { ...stored };
  for (const [key, value] of Object.entries(incoming)) {
    if (!isSafeKey(key) || value === undefined || value === null) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value) && declared.some((d) => d.startsWith(`${path}.`))) {
      out[key] = mergeObjects(isPlainObject(out[key]) ? out[key] : {}, value, declared, path);
    } else {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

export function createSecretsPort(): SecretsPort {
  return {
    redact(config, fields) {
      const out = structuredClone(config);
      for (const path of secretPaths(fields)) {
        const value = getPath(out, path);
        if (value !== undefined && value !== null && value !== '') setPath(out, path, REDACTED);
      }
      return out;
    },

    merge(stored, incoming, fields) {
      const out = mergeObjects(
        structuredClone(stored),
        incoming,
        fields.map((field) => field.key),
        '',
      );
      // The marker, null and absence all mean "keep what is stored".
      for (const path of new Set([...secretPaths(fields), ...leafPaths(out)])) {
        const value = getPath(out, path);
        const sent = getPath(incoming, path);
        if (value === REDACTED || sent === null || (value === undefined && sent === undefined)) {
          const kept = getPath(stored, path);
          if (value !== kept) setPath(out, path, kept);
        }
      }
      return out;
    },
  };
}
