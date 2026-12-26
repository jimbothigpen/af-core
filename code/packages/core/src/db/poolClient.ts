import type { Pool, PoolClient } from 'pg';

export interface AcquiredPoolClient {
  readonly client: PoolClient;
  /** Last error emitted on `client` via `'error'`, if any. */
  readonly error: Error | undefined;
  /**
   * Detaches the `'error'` listener and releases `client` back to the pool
   * (idempotent: subsequent calls are no-ops).
   * Passes `destroyOrError` (or the recorded `'error'` event) to
   * `client.release(...)` when truthy so dead clients are dropped.
   */
  release(destroyOrError?: boolean | Error): void;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Acquires a `PoolClient` from `pool` and immediately attaches an `'error'`
 * listener (`on`, not `once`) so unexpected backend disconnects cannot surface
 * as uncaught `'error'` events. Calling `release()` detaches the listener and
 * releases the client at most once.
 */
export async function connectWithErrorGuard(
  pool: Pool,
  onError?: (error: Error) => void,
): Promise<AcquiredPoolClient> {
  const client = await pool.connect();
  let lastError: Error | undefined;
  let released = false;

  const handleError = (err: unknown) => {
    const error = toError(err);
    lastError = error;
    onError?.(error);
  };

  if (typeof client.on === 'function') {
    client.on('error', handleError);
  }

  return {
    client,
    get error() {
      return lastError;
    },
    release(destroyOrError?: boolean | Error) {
      if (released) return;
      released = true;
      if (typeof client.removeListener === 'function') {
        client.removeListener('error', handleError);
      }
      const arg = destroyOrError || lastError;
      if (arg) {
        client.release(arg);
      } else {
        client.release();
      }
    },
  };
}
