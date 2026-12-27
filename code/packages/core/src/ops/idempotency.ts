import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

import type { DbClient } from '../db/client.js';
import { withWriteLock } from '../db/transaction.js';
import { PublicError } from './errors.js';

export interface IdempotencyRecord {
  token: string;
  fingerprint: string;
  reply?: string;
}

export interface IdempotencyStore {
  claim(key: string, record: IdempotencyRecord, ttlSeconds: number): Promise<IdempotencyRecord>;
  renew(key: string, token: string, ttlSeconds: number): Promise<boolean>;
  complete(key: string, token: string, reply: string, ttlSeconds: number): Promise<boolean>;
  release(key: string, token: string): Promise<void>;
}

export interface IdempotencyErrorContext {
  step: 'store' | 'release' | 'renew';
}

export interface IdempotentOptions {
  store: IdempotencyStore;
  key: string;
  ttlSeconds: number;
  leaseSeconds?: number;
  fingerprint: string;
  onError?: (error: unknown, context: IdempotencyErrorContext) => void;
}

const DEFAULT_LEASE_SECONDS = 30;
const PRUNE_INTERVAL_MS = 60_000;
const PRUNE_BATCH_LIMIT = 100;
const UNSTORED_REPLY = JSON.stringify({ kind: 'unstored' } satisfies StoredReply);

let lastSqlPruneMs = 0;

interface StoredReply {
  kind: 'json' | 'response' | 'unstored';
  value?: unknown;
  status?: number;
  statusText?: string;
  headers?: [string, string][];
  body?: string | null;
}

async function encodeReply(value: unknown): Promise<string> {
  if (value instanceof Response) {
    const copy = value.clone();
    return JSON.stringify({
      kind: 'response',
      status: copy.status,
      statusText: copy.statusText,
      headers: [...copy.headers],
      body: copy.body === null ? null : Buffer.from(await copy.arrayBuffer()).toString('base64'),
    } satisfies StoredReply);
  }
  const encoded = JSON.stringify({ kind: 'json', value } satisfies StoredReply);
  if (encoded === undefined) {
    throw new TypeError('Idempotent reply cannot be serialized to JSON');
  }
  return encoded;
}

function decodeReply<T>(encoded: string): T {
  const reply = JSON.parse(encoded) as StoredReply;
  if (reply.kind === 'unstored') {
    throw new PublicError(409, 'idempotency_completed', 'Request already completed without a stored reply');
  }
  if (reply.kind === 'response') {
    return new Response(reply.body == null ? null : Buffer.from(reply.body, 'base64'), {
      status: reply.status,
      statusText: reply.statusText,
      headers: reply.headers,
    }) as T;
  }
  return reply.value as T;
}

function isTransientResponse(value: unknown): boolean {
  if (!(value instanceof Response)) return false;
  return value.status >= 500 || value.status === 408 || value.status === 429;
}

function validatePositiveSeconds(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.ceil(value * 1000))) {
    throw new RangeError(`Idempotency ${name} must be positive and finite`);
  }
}

export async function idempotent<T>(
  { store, key, ttlSeconds, leaseSeconds = DEFAULT_LEASE_SECONDS, fingerprint, onError }: IdempotentOptions,
  fn: () => T | Promise<T>,
): Promise<T> {
  validatePositiveSeconds(ttlSeconds, 'ttlSeconds');
  validatePositiveSeconds(leaseSeconds, 'leaseSeconds');

  const token = randomUUID();
  const record = await store.claim(key, { token, fingerprint }, leaseSeconds);
  if (record.fingerprint !== fingerprint) {
    throw new PublicError(409, 'idempotency_conflict', 'Idempotency key was used for another request');
  }
  if (record.token !== token) {
    if (record.reply !== undefined) return decodeReply<T>(record.reply);
    throw new PublicError(409, 'idempotency_in_progress', 'Request is already running', {
      retryAfter: 1,
    });
  }

  const report = (error: unknown, step: IdempotencyErrorContext['step']): void => {
    if (!onError) return;
    try {
      onError(error, { step });
    } catch {
      // Never let error reporting override the primary operation result or cause unhandled rejections.
    }
  };

  const renewEveryMs = Math.max(20, Math.floor((leaseSeconds * 1000) / 3));
  const timer = setInterval(() => {
    void store.renew(key, token, leaseSeconds).catch((err) => {
      report(err, 'renew');
    });
  }, renewEveryMs);
  timer.unref?.();

  let result: T;
  try {
    result = await fn();
  } catch (error) {
    clearInterval(timer);
    try {
      await store.release(key, token);
    } catch (releaseError) {
      report(releaseError, 'release');
    }
    throw error;
  }
  clearInterval(timer);

  if (isTransientResponse(result)) {
    try {
      await store.release(key, token);
    } catch (releaseError) {
      report(releaseError, 'release');
    }
    return result;
  }

  let reply: string;
  try {
    reply = await encodeReply(result);
  } catch (encodeError) {
    report(encodeError, 'store');
    try {
      await store.complete(key, token, UNSTORED_REPLY, ttlSeconds);
    } catch (fallbackError) {
      report(fallbackError, 'store');
    }
    return result;
  }

  try {
    const stored = await store.complete(key, token, reply, ttlSeconds);
    if (!stored) {
      report(new PublicError(409, 'idempotency_expired', 'Request reservation expired'), 'store');
    }
  } catch (storeError) {
    report(storeError, 'store');
  }
  return result;
}

export function createRedisIdempotencyStore({
  client,
  keyPrefix = 'af:idempotency:',
}: { client: Redis; keyPrefix?: string }): IdempotencyStore {
  return {
    async claim(key, record, ttlSeconds) {
      const raw = await client.eval(`
        local existing = redis.call('GET', KEYS[1])
        if existing then return existing end
        redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
        return ARGV[1]
      `, 1, `${keyPrefix}${key}`, JSON.stringify(record), String(Math.ceil(ttlSeconds * 1000)));
      return JSON.parse(String(raw)) as IdempotencyRecord;
    },
    async renew(key, token, ttlSeconds) {
      const result = await client.eval(`
        local raw = redis.call('GET', KEYS[1])
        if not raw then return 0 end
        local record = cjson.decode(raw)
        if record.token ~= ARGV[1] or record.reply ~= nil then return 0 end
        redis.call('PEXPIRE', KEYS[1], ARGV[2])
        return 1
      `, 1, `${keyPrefix}${key}`, token, String(Math.ceil(ttlSeconds * 1000)));
      return Number(result) === 1;
    },
    async complete(key, token, reply, ttlSeconds) {
      const result = await client.eval(`
        local raw = redis.call('GET', KEYS[1])
        if not raw then return 0 end
        local record = cjson.decode(raw)
        if record.token ~= ARGV[1] then return 0 end
        record.reply = ARGV[2]
        redis.call('SET', KEYS[1], cjson.encode(record), 'PX', ARGV[3])
        return 1
      `, 1, `${keyPrefix}${key}`, token, reply, String(Math.ceil(ttlSeconds * 1000)));
      return Number(result) === 1;
    },
    async release(key, token) {
      await client.eval(`
        local raw = redis.call('GET', KEYS[1])
        if raw and cjson.decode(raw).token == ARGV[1] then
          return redis.call('DEL', KEYS[1])
        end
        return 0
      `, 1, `${keyPrefix}${key}`, token);
    },
  };
}

export function createSqlIdempotencyStore(client: DbClient): IdempotencyStore {
  const maybePrunePg = async (): Promise<void> => {
    if (client.backend !== 'postgres') return;
    const now = Date.now();
    if (now - lastSqlPruneMs < PRUNE_INTERVAL_MS) return;
    lastSqlPruneMs = now;
    await client.pool.query(
      `DELETE FROM af_idempotency
       WHERE key IN (
         SELECT key FROM af_idempotency WHERE expires_at <= clock_timestamp() LIMIT $1
       )`,
      [PRUNE_BATCH_LIMIT],
    );
  };

  const maybePruneSqlite = (): void => {
    if (client.backend !== 'sqlite') return;
    const now = Date.now();
    if (now - lastSqlPruneMs < PRUNE_INTERVAL_MS) return;
    lastSqlPruneMs = now;
    client.sqlite
      .prepare(
        `DELETE FROM af_idempotency
         WHERE key IN (
           SELECT key FROM af_idempotency WHERE expires_at <= ? LIMIT ?
         )`,
      )
      .run(now, PRUNE_BATCH_LIMIT);
  };

  if (client.backend === 'postgres') {
    const { pool } = client;
    return {
      async claim(key, record, ttlSeconds) {
        await maybePrunePg();
        const result = await pool.query<IdempotencyRecord & { reply: string | null }>(`
          INSERT INTO af_idempotency AS existing (key, token, fingerprint, expires_at)
          VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 second')
          ON CONFLICT (key) DO UPDATE SET
            token = CASE WHEN existing.expires_at <= clock_timestamp() THEN EXCLUDED.token ELSE existing.token END,
            fingerprint = CASE WHEN existing.expires_at <= clock_timestamp() THEN EXCLUDED.fingerprint ELSE existing.fingerprint END,
            reply = CASE WHEN existing.expires_at <= clock_timestamp() THEN NULL ELSE existing.reply END,
            expires_at = CASE WHEN existing.expires_at <= clock_timestamp() THEN EXCLUDED.expires_at ELSE existing.expires_at END
          RETURNING token, fingerprint, reply
        `, [key, record.token, record.fingerprint, ttlSeconds]);
        const row = result.rows[0]!;
        return { token: row.token, fingerprint: row.fingerprint, ...(row.reply === null ? {} : { reply: row.reply }) };
      },
      async renew(key, token, ttlSeconds) {
        const result = await pool.query(`
          UPDATE af_idempotency
          SET expires_at = clock_timestamp() + $3 * interval '1 second'
          WHERE key = $1 AND token = $2 AND reply IS NULL AND expires_at > clock_timestamp()
        `, [key, token, ttlSeconds]);
        return result.rowCount === 1;
      },
      async complete(key, token, reply, ttlSeconds) {
        const result = await pool.query(`
          UPDATE af_idempotency
          SET reply = $3, expires_at = clock_timestamp() + $4 * interval '1 second'
          WHERE key = $1 AND token = $2 AND expires_at > clock_timestamp()
        `, [key, token, reply, ttlSeconds]);
        return result.rowCount === 1;
      },
      async release(key, token) {
        await pool.query('DELETE FROM af_idempotency WHERE key = $1 AND token = $2', [key, token]);
      },
    };
  }

  const { sqlite } = client;
  const claimTx = sqlite.transaction((key: string, token: string, fingerprint: string, expiresAtMs: number, nowMs: number) => {
    const existing = sqlite
      .prepare<[string], { token: string; fingerprint: string; reply: string | null; expires_at: number }>(
        'SELECT token, fingerprint, reply, expires_at FROM af_idempotency WHERE key = ?',
      )
      .get(key);
    if (!existing || existing.expires_at <= nowMs) {
      sqlite
        .prepare(
          `INSERT INTO af_idempotency (key, token, fingerprint, reply, expires_at)
           VALUES (?, ?, ?, NULL, ?)
           ON CONFLICT(key) DO UPDATE SET
             token = excluded.token,
             fingerprint = excluded.fingerprint,
             reply = NULL,
             expires_at = excluded.expires_at`,
        )
        .run(key, token, fingerprint, expiresAtMs);
      return { token, fingerprint } satisfies IdempotencyRecord;
    }
    return {
      token: existing.token,
      fingerprint: existing.fingerprint,
      ...(existing.reply === null ? {} : { reply: existing.reply }),
    } satisfies IdempotencyRecord;
  });

  return {
    async claim(key, record, ttlSeconds) {
      return withWriteLock(client, () => {
        maybePruneSqlite();
        const nowMs = Date.now();
        const expiresAtMs = nowMs + Math.ceil(ttlSeconds * 1000);
        return claimTx.immediate(key, record.token, record.fingerprint, expiresAtMs, nowMs);
      });
    },
    async renew(key, token, ttlSeconds) {
      return withWriteLock(client, () => {
        const nowMs = Date.now();
        const expiresAtMs = nowMs + Math.ceil(ttlSeconds * 1000);
        const result = sqlite
          .prepare(
            `UPDATE af_idempotency
             SET expires_at = ?
             WHERE key = ? AND token = ? AND reply IS NULL AND expires_at > ?`,
          )
          .run(expiresAtMs, key, token, nowMs);
        return result.changes === 1;
      });
    },
    async complete(key, token, reply, ttlSeconds) {
      return withWriteLock(client, () => {
        const nowMs = Date.now();
        const expiresAtMs = nowMs + Math.ceil(ttlSeconds * 1000);
        const result = sqlite
          .prepare(
            `UPDATE af_idempotency
             SET reply = ?, expires_at = ?
             WHERE key = ? AND token = ? AND expires_at > ?`,
          )
          .run(reply, expiresAtMs, key, token, nowMs);
        return result.changes === 1;
      });
    },
    async release(key, token) {
      await withWriteLock(client, () => {
        sqlite.prepare('DELETE FROM af_idempotency WHERE key = ? AND token = ?').run(key, token);
      });
    },
  };
}
