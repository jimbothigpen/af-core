import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

import { PublicError } from './errors.js';

export interface IdempotencyRecord {
  token: string;
  fingerprint: string;
  reply?: string;
}

export interface IdempotencyStore {
  claim(key: string, record: IdempotencyRecord, ttlSeconds: number): Promise<IdempotencyRecord>;
  complete(key: string, token: string, reply: string, ttlSeconds: number): Promise<boolean>;
  release(key: string, token: string): Promise<void>;
}

export interface IdempotentOptions {
  store: IdempotencyStore;
  key: string;
  ttlSeconds: number;
  fingerprint: string;
}

interface StoredReply {
  kind: 'json' | 'response';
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
  return JSON.stringify({ kind: 'json', value } satisfies StoredReply);
}

function decodeReply<T>(encoded: string): T {
  const reply = JSON.parse(encoded) as StoredReply;
  if (reply.kind === 'response') {
    return new Response(reply.body == null ? null : Buffer.from(reply.body, 'base64'), {
      status: reply.status,
      statusText: reply.statusText,
      headers: reply.headers,
    }) as T;
  }
  return reply.value as T;
}

export async function idempotent<T>(
  { store, key, ttlSeconds, fingerprint }: IdempotentOptions,
  fn: () => T | Promise<T>,
): Promise<T> {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || !Number.isSafeInteger(Math.ceil(ttlSeconds * 1000))) {
    throw new RangeError('Idempotency ttlSeconds must be positive and finite');
  }
  const token = randomUUID();
  const record = await store.claim(key, { token, fingerprint }, ttlSeconds);
  if (record.fingerprint !== fingerprint) {
    throw new PublicError(409, 'idempotency_conflict', 'Idempotency key was used for another request');
  }
  if (record.token !== token) {
    if (record.reply !== undefined) return decodeReply<T>(record.reply);
    throw new PublicError(409, 'idempotency_in_progress', 'Request is already running', {
      retryAfter: Math.max(1, Math.ceil(ttlSeconds)),
    });
  }
  let result: T;
  let reply: string;
  try {
    result = await fn();
    reply = await encodeReply(result);
  } catch (error) {
    await store.release(key, token);
    throw error;
  }
  if (!await store.complete(key, token, reply, ttlSeconds)) {
    throw new PublicError(409, 'idempotency_expired', 'Request reservation expired');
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

export async function createSqlIdempotencyStore({
  pg,
}: { pg: Pool | { pool: Pool } }): Promise<IdempotencyStore> {
  const pool = 'pool' in pg ? pg.pool : pg;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS af_idempotency (
      key text PRIMARY KEY,
      token text NOT NULL,
      fingerprint text NOT NULL,
      reply text,
      expires_at timestamptz NOT NULL
    )
  `);
  return {
    async claim(key, record, ttlSeconds) {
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
    async complete(key, token, reply, ttlSeconds) {
      const result = await pool.query(`
        UPDATE af_idempotency SET reply = $3, expires_at = clock_timestamp() + $4 * interval '1 second'
        WHERE key = $1 AND token = $2 AND expires_at > clock_timestamp()
      `, [key, token, reply, ttlSeconds]);
      return result.rowCount === 1;
    },
    async release(key, token) {
      await pool.query('DELETE FROM af_idempotency WHERE key = $1 AND token = $2', [key, token]);
    },
  };
}
