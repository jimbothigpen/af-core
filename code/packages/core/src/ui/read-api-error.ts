/**
 * Extracts a human-readable error message from a non-2xx fetch `Response`.
 */
export async function readApiError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown };
    if (typeof body.message === 'string' && body.message.trim() !== '') return body.message;
    if (typeof body.error === 'string' && body.error.trim() !== '') return body.error;
  } catch {
    // Ignore non-JSON error bodies.
  }
  return `Request failed (${res.status})`;
}
