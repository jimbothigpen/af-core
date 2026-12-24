/** Dot-path access on plain config objects. Prototype keys are never followed. */

const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);

export const isPlainObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isSafeKey = (key: string): boolean => !UNSAFE.has(key);

function segments(path: string): string[] | undefined {
  const parts = path.split('.');
  return parts.every((part) => part !== '' && isSafeKey(part)) ? parts : undefined;
}

export function getPath(source: unknown, path: string): unknown {
  let current = source;
  for (const part of segments(path) ?? [undefined]) {
    if (part === undefined || !isPlainObject(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

/** Sets `path`, creating objects on the way. `undefined` removes the leaf. */
export function setPath(target: Record<string, any>, path: string, value: unknown): void {
  const parts = segments(path);
  if (!parts) return;
  let current = target;
  for (const part of parts.slice(0, -1)) {
    if (!isPlainObject(current[part])) {
      if (value === undefined) return;
      current[part] = {};
    }
    current = current[part];
  }
  const leaf = parts[parts.length - 1]!;
  if (value === undefined) delete current[leaf];
  else current[leaf] = value;
}

/** Dot paths of every non-object value. */
export function leafPaths(source: unknown, prefix = ''): string[] {
  if (!isPlainObject(source)) return [];
  return Object.entries(source).flatMap(([key, value]) => {
    if (!isSafeKey(key)) return [];
    const path = prefix ? `${prefix}.${key}` : key;
    return isPlainObject(value) ? leafPaths(value, path) : [path];
  });
}
