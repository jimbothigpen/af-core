/** Formats an unknown thrown value into a human-readable error message. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
