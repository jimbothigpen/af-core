/**
 * Persistent `McpEventCursorStore` implementations for `subscribeMcpEvents`.
 *
 * - `createFileCursorStore({ path, onError })`: stores the cursor in a local
 *   JSON file with mode `0600` using atomic write-to-temp + rename. A missing
 *   file or damaged file returns `null`; damaged files are reported via `onError`.
 * - `createSqlCursorStore({ client, name, tenantId })`: stores the cursor in
 *   `af_event_cursors` (PostgreSQL or SQLite) keyed by `(tenant_id, name)`.
 */

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { DbClient } from '../db/client.js';
import { resolveTenantId } from '../db/tenant.js';
import { withWriteLock } from '../db/transaction.js';
import type { McpEventCursorStore } from './eventClient.js';

export interface FileCursorStoreOptions {
  /** Path to the cursor file. */
  path: string;
  /** Called when an existing cursor file cannot be parsed. */
  onError?: (error: unknown) => void;
}

export interface SqlCursorStoreOptions {
  /** Database client (PostgreSQL or SQLite). */
  client: DbClient;
  /** Caller-supplied subscription name; combined with `tenantId` as the key. */
  name: string;
  /** Optional tenant id (defaults to `'default'`). */
  tenantId?: string | null;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function parseCursorPayload(raw: string): string | null {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Cursor file payload must be a JSON object');
  }
  const cursor = (parsed as Record<string, unknown>).cursor;
  if (cursor !== null && typeof cursor !== 'string') {
    throw new Error('Cursor file payload must have a string or null cursor');
  }
  return cursor;
}

/**
 * Creates a file-backed {@link McpEventCursorStore} that writes atomically
 * via a sibling temporary file with mode `0600` and `rename`.
 */
export function createFileCursorStore(options: FileCursorStoreOptions): McpEventCursorStore {
  if (typeof options?.path !== 'string' || options.path.trim().length === 0) {
    throw new TypeError('File cursor store path must be a non-empty string');
  }
  const filePath = options.path;
  let writeQueue: Promise<void> = Promise.resolve();

  const reportError = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      // Never let an error reporter break cursor recovery.
    }
  };

  return {
    async get(): Promise<string | null> {
      let raw: string;
      try {
        raw = await readFile(filePath, 'utf8');
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') {
          return null;
        }
        // Unreadable is not damaged: the caller must retry, not start from now.
        throw error;
      }

      try {
        return parseCursorPayload(raw);
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    set(cursor: string | null): Promise<void> {
      if (cursor !== null && typeof cursor !== 'string') {
        return Promise.reject(new TypeError('Cursor must be a string or null'));
      }
      const nextWrite = writeQueue.then(async () => {
        const dir = dirname(filePath);
        await mkdir(dir, { recursive: true });
        const tmpPath = join(
          dir,
          `.${basename(filePath)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
        );
        try {
          await writeFile(tmpPath, JSON.stringify({ cursor }), {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
          });
          await chmod(tmpPath, 0o600);
          await rename(tmpPath, filePath);
        } catch (error) {
          await unlink(tmpPath).catch(() => {});
          throw error;
        }
      });
      writeQueue = nextWrite.catch(() => {});
      return nextWrite;
    },
  };
}

/**
 * Creates a SQL-backed {@link McpEventCursorStore} for PostgreSQL or SQLite
 * using `af_event_cursors`, keyed by `(tenantId, name)`.
 */
export function createSqlCursorStore(options: SqlCursorStoreOptions): McpEventCursorStore {
  if (typeof options?.name !== 'string' || options.name.trim().length === 0) {
    throw new TypeError('SQL cursor store name must be a non-empty string');
  }
  const { client, name } = options;
  const tenantId = resolveTenantId(options.tenantId);

  return {
    async get(): Promise<string | null> {
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<{ cursor: string | null }>(
          `SELECT cursor
           FROM af_event_cursors
           WHERE tenant_id = $1 AND name = $2`,
          [tenantId, name],
        );
        return rows[0]?.cursor ?? null;
      }
      const row = client.sqlite
        .prepare<[string, string], { cursor: string | null }>(
          `SELECT cursor
           FROM af_event_cursors
           WHERE tenant_id = ? AND name = ?`,
        )
        .get(tenantId, name);
      return row?.cursor ?? null;
    },

    async set(cursor: string | null): Promise<void> {
      if (cursor !== null && typeof cursor !== 'string') {
        throw new TypeError('Cursor must be a string or null');
      }
      if (client.backend === 'postgres') {
        await client.pool.query(
          `INSERT INTO af_event_cursors (tenant_id, name, cursor, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (tenant_id, name) DO UPDATE SET
             cursor = EXCLUDED.cursor,
             updated_at = EXCLUDED.updated_at`,
          [tenantId, name, cursor],
        );
        return;
      }
      await withWriteLock(client, () => {
        client.sqlite
          .prepare(
            `INSERT INTO af_event_cursors (tenant_id, name, cursor, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (tenant_id, name) DO UPDATE SET
               cursor = excluded.cursor,
               updated_at = excluded.updated_at`,
          )
          .run(tenantId, name, cursor, Date.now());
      });
    },
  };
}
