export const PUBLIC_ERROR_SYMBOL = Symbol.for('@agent-fabric/core/public-error');

export interface PublicErrorLike {
  readonly [PUBLIC_ERROR_SYMBOL]: true;
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly retryAfter?: number;
}

/**
 * Cross-entrypoint type guard for caller-facing errors marked with
 * `PUBLIC_ERROR_SYMBOL` (`Symbol.for`), checking whole-number HTTP status
 * `400..599` and string `code` / `message`.
 */
export function isPublicError(value: unknown): value is PublicErrorLike {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<PropertyKey, unknown>;
  return (
    record[PUBLIC_ERROR_SYMBOL] === true &&
    typeof record.status === 'number' &&
    Number.isInteger(record.status) &&
    record.status >= 400 &&
    record.status <= 599 &&
    typeof record.code === 'string' &&
    typeof record.message === 'string'
  );
}
