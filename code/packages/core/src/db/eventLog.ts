import { createHash, randomUUID } from 'node:crypto';
import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';
import type { DbClient } from './client.js';
import { withWriteLock, type TransactionClient } from './transaction.js';

export const DEFAULT_EVENT_RETENTION_DAYS = 7;
export const MAX_EVENT_DATA_BYTES = 64 * 1024;
export const DEFAULT_EVENT_READ_LIMIT = 100;
export const MAX_EVENT_READ_LIMIT = 1000;
export const EVENT_PRUNE_BATCH_SIZE = 1000;
export const EVENT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const DIGITS_RE = /^\d+$/;

const lastPruneByClient = new WeakMap<DbClient, number>();

export class EventCursorError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 400 as const;
  readonly code = 'invalid_event_cursor' as const;

  constructor(message = 'Invalid event cursor') {
    super(message);
    this.name = 'EventCursorError';
  }
}

export class EventDataTooLargeError extends RangeError {
  readonly maxBytes: number;
  readonly actualBytes: number;

  constructor(actualBytes: number, maxBytes = MAX_EVENT_DATA_BYTES) {
    super(`Event data exceeds maximum size of ${maxBytes} bytes (${actualBytes} > ${maxBytes} bytes)`);
    this.name = 'EventDataTooLargeError';
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
  }
}

export interface CreateEventLogOptions {
  client: DbClient;
  /** Number of days to retain events before `prune()` deletes them. Defaults to 7. */
  retentionDays?: number;
  /** Default page size for `read()`. Defaults to 100. */
  defaultLimit?: number;
  /** Maximum page size for `read()`. Defaults to 1000. */
  maxLimit?: number;
  /** Maximum serialized byte size of `data`. Defaults to 65536 (64 KB). */
  maxDataBytes?: number;
  /** Trigger background `prune()` at most once per hour from `read()`. Defaults to `true`. */
  autoPrune?: boolean;
  /** Optional error hook for background `autoPrune` failures. */
  onError?: (error: unknown) => void;
  /** Clock injection for deterministic tests. */
  now?: () => Date;
}

export interface AppendEventInput<TData = unknown> {
  tenantId: string;
  name: string;
  subject?: string | null;
  data: TData;
}

export interface AppendEventOptions {
  tx: TransactionClient;
}

export interface EventLogEntry<TData = unknown> {
  id: number;
  eventId: string;
  tenantId: string;
  name: string;
  subject: string | null;
  data: TData;
  createdAt: Date;
}

export interface ReadEventsInput {
  tenantId: string;
  name: string;
  subject?: string | null;
  cursor?: string | null;
  limit?: number;
}

export interface ReadEventsResult<TData = unknown> {
  events: EventLogEntry<TData>[];
  cursor: string;
  hasMore: boolean;
  truncated: boolean;
}

export interface PruneEventsResult {
  deleted: number;
  skipped: boolean;
}

export interface EventLog {
  append<TData = unknown>(
    input: AppendEventInput<TData>,
    options: AppendEventOptions,
  ): Promise<EventLogEntry<TData>>;
  read<TData = unknown>(input: ReadEventsInput): Promise<ReadEventsResult<TData>>;
  prune(): Promise<PruneEventsResult>;
}

export interface EventCheckContext {
  tenantId: string;
  auth?: { subject?: string };
  subscriptionId?: string;
  maxEvents?: number;
  signal?: AbortSignal;
}

export interface EventCheckEvent<TData = Record<string, unknown>> {
  eventId: string;
  timestamp: string;
  data: TData;
}

export interface EventCheckResult<TData = Record<string, unknown>> {
  events: EventCheckEvent<TData>[];
  cursor: string;
  hasMore: boolean;
  truncated: boolean;
}

export interface ToCheckOptions<TArgs = unknown> {
  name: string;
  subjectOf?: (ctx: EventCheckContext, args: TArgs) => string | null | undefined;
}

function assertNonEmptyString(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function cursorScopeKey(tenantId: string, name: string): string {
  return createHash('sha256').update(`${tenantId}\n${name}`).digest('hex').slice(0, 16);
}

function encodeEventCursor(tenantId: string, name: string, id: number): string {
  const payload = {
    v: 1,
    k: cursorScopeKey(tenantId, name),
    id: String(id),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeEventCursor(cursor: string, expectedTenantId: string, expectedName: string): number {
  if (typeof cursor !== 'string' || cursor.length === 0 || !BASE64URL_RE.test(cursor)) {
    throw new EventCursorError();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new EventCursorError();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EventCursorError();
  }

  const record = parsed as Record<string, unknown>;
  const { v, k, id } = record;
  if (
    v !== 1 ||
    typeof k !== 'string' ||
    k !== cursorScopeKey(expectedTenantId, expectedName) ||
    typeof id !== 'string' ||
    !DIGITS_RE.test(id)
  ) {
    throw new EventCursorError();
  }

  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId) || numericId < 0) {
    throw new EventCursorError();
  }
  return numericId;
}

function validatePositiveNumber(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
  return value;
}

function resolveReadLimit(limit: number | undefined, defaultLimit: number, maxLimit: number): number {
  if (limit === undefined) return defaultLimit;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('limit must be a positive integer');
  }
  return Math.min(limit, maxLimit);
}

function sanitizeString(value: string): string {
  return (value.replace(/\u0000/g, '\uFFFD') as string & { toWellFormed(): string }).toWellFormed();
}

function sanitizeJsonValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') {
    return sanitizeString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value;
  }
  if (seen.has(value)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  seen.add(value);
  try {
    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      return sanitizeJsonValue((maybeToJson as () => unknown).call(value), seen);
    }
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeJsonValue(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[sanitizeString(k)] = sanitizeJsonValue(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Creates a transactional, multi-process-safe event log backed by `af_events`
 * on PostgreSQL or SQLite.
 */
export function createEventLog(options: CreateEventLogOptions): EventLog {
  const { client } = options;
  const retentionDays = validatePositiveNumber(
    options.retentionDays ?? DEFAULT_EVENT_RETENTION_DAYS,
    'retentionDays',
  );
  const maxLimit = Math.floor(validatePositiveNumber(options.maxLimit ?? MAX_EVENT_READ_LIMIT, 'maxLimit'));
  const defaultLimit = Math.min(
    Math.floor(validatePositiveNumber(options.defaultLimit ?? DEFAULT_EVENT_READ_LIMIT, 'defaultLimit')),
    maxLimit,
  );
  const maxDataBytes = Math.floor(
    validatePositiveNumber(options.maxDataBytes ?? MAX_EVENT_DATA_BYTES, 'maxDataBytes'),
  );
  const autoPrune = options.autoPrune ?? true;
  const onError = options.onError;
  const now = options.now ?? (() => new Date());

  const reportError = (error: unknown): void => {
    if (!onError) return;
    try {
      onError(error);
    } catch {
      // Ignore errors thrown by user onError hooks.
    }
  };

  const runPrune = async (): Promise<PruneEventsResult> => {
    const nowMs = now().getTime();
    const prevPruneMs = lastPruneByClient.get(client) ?? -Infinity;
    if (nowMs - prevPruneMs < EVENT_PRUNE_INTERVAL_MS) {
      return { deleted: 0, skipped: true };
    }
    lastPruneByClient.set(client, nowMs);

    try {
      const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
      let totalDeleted = 0;

      if (client.backend === 'postgres') {
        const cutoff = new Date(cutoffMs);
        while (true) {
          const res = await client.pool.query<{ deleted: number }>(
            `WITH deleted AS (
               DELETE FROM af_events
               WHERE id IN (
                 SELECT id FROM af_events
                 WHERE created_at < $1
                 ORDER BY id ASC
                 LIMIT $2
               )
               RETURNING tenant_id, name, id
             ),
             grouped AS (
               SELECT tenant_id, name, MAX(id) AS max_id
               FROM deleted
               GROUP BY tenant_id, name
             ),
             upserted AS (
               INSERT INTO af_event_marks (tenant_id, name, pruned_through_id)
               SELECT tenant_id, name, max_id FROM grouped
               ON CONFLICT (tenant_id, name)
               DO UPDATE SET updated_at = now(), pruned_through_id = GREATEST(
                 af_event_marks.pruned_through_id,
                 EXCLUDED.pruned_through_id
               )
             )
             SELECT COUNT(*)::int AS deleted FROM deleted`,
            [cutoff, EVENT_PRUNE_BATCH_SIZE],
          );
          const count = res.rows[0]?.deleted ?? 0;
          totalDeleted += count;
          if (count < EVENT_PRUNE_BATCH_SIZE) break;
        }
        return { deleted: totalDeleted, skipped: false };
      }

      const selectBatch = client.sqlite.prepare<[number, number], { id: number; tenant_id: string; name: string }>(
        `SELECT id, tenant_id, name FROM af_events
         WHERE created_at < ?
         ORDER BY id ASC
         LIMIT ?`,
      );
      const deleteBatch = client.sqlite.prepare<[number, number]>(
        `DELETE FROM af_events
         WHERE id IN (
           SELECT id FROM af_events
           WHERE created_at < ?
           ORDER BY id ASC
           LIMIT ?
         )`,
      );
      const upsertMark = client.sqlite.prepare<[string, string, number]>(
        `INSERT INTO af_event_marks (tenant_id, name, pruned_through_id)
         VALUES (?, ?, ?)
         ON CONFLICT (tenant_id, name)
         DO UPDATE SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), pruned_through_id = MAX(af_event_marks.pruned_through_id, excluded.pruned_through_id)`,
      );

      const pruneOneBatch = client.sqlite.transaction(() => {
        const batch = selectBatch.all(cutoffMs, EVENT_PRUNE_BATCH_SIZE);
        if (batch.length === 0) return 0;

        const maxByScope = new Map<string, { tenantId: string; name: string; maxId: number }>();
        for (const row of batch) {
          const key = `${row.tenant_id}\0${row.name}`;
          const prev = maxByScope.get(key);
          if (!prev || row.id > prev.maxId) {
            maxByScope.set(key, { tenantId: row.tenant_id, name: row.name, maxId: row.id });
          }
        }

        const info = deleteBatch.run(cutoffMs, EVENT_PRUNE_BATCH_SIZE);
        for (const entry of maxByScope.values()) {
          upsertMark.run(entry.tenantId, entry.name, entry.maxId);
        }
        return info.changes;
      });

      while (true) {
        const count = await withWriteLock(client, () => pruneOneBatch.immediate());
        totalDeleted += count;
        if (count < EVENT_PRUNE_BATCH_SIZE) break;
      }
      return { deleted: totalDeleted, skipped: false };
    } catch (error) {
      if (prevPruneMs === -Infinity) {
        lastPruneByClient.delete(client);
      } else {
        lastPruneByClient.set(client, prevPruneMs);
      }
      throw error;
    }
  };

  const triggerAutoPrune = (): void => {
    if (!autoPrune) return;
    const nowMs = now().getTime();
    const prevPruneMs = lastPruneByClient.get(client) ?? -Infinity;
    if (nowMs - prevPruneMs < EVENT_PRUNE_INTERVAL_MS) return;
    void runPrune().catch((err) => {
      reportError(err);
    });
  };

  return {
    async append<TData = unknown>(
      input: AppendEventInput<TData>,
      appendOptions: AppendEventOptions,
    ): Promise<EventLogEntry<TData>> {
      assertNonEmptyString(input.tenantId, 'tenantId');
      assertNonEmptyString(input.name, 'name');

      const { tx } = appendOptions;
      if (!tx || tx.backend !== client.backend) {
        throw new TypeError(`append() requires a ${client.backend} transaction handle`);
      }

      const rawData = input.data === undefined ? null : input.data;
      const sanitizedData = sanitizeJsonValue(rawData) as TData;
      const serialized = JSON.stringify(sanitizedData);
      if (serialized === undefined) {
        throw new TypeError('Event data must be JSON-serializable');
      }
      const byteLength = Buffer.byteLength(serialized, 'utf8');
      if (byteLength > maxDataBytes) {
        throw new EventDataTooLargeError(byteLength, maxDataBytes);
      }

      const eventId = randomUUID();
      const subject = input.subject ?? null;
      const createdAt = now();

      if (tx.backend === 'postgres') {
        // Lock per tenant to avoid cross-name advisory lock deadlocks.
        await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended('af_events:' || $1, 0))", [
          input.tenantId,
        ]);
        const res = await tx.client.query<{ id: string | number; created_at: Date | string }>(
          `INSERT INTO af_events (event_id, tenant_id, name, subject, data, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           RETURNING id, created_at`,
          [eventId, input.tenantId, input.name, subject, serialized, createdAt],
        );
        const row = res.rows[0]!;
        return {
          id: Number(row.id),
          eventId,
          tenantId: input.tenantId,
          name: input.name,
          subject,
          data: sanitizedData,
          createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
        };
      }

      const createdAtMs = createdAt.getTime();
      const info = tx.sqlite
        .prepare(
          `INSERT INTO af_events (event_id, tenant_id, name, subject, data, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(eventId, input.tenantId, input.name, subject, serialized, createdAtMs);

      return {
        id: Number(info.lastInsertRowid),
        eventId,
        tenantId: input.tenantId,
        name: input.name,
        subject,
        data: sanitizedData,
        createdAt: new Date(createdAtMs),
      };
    },

    async read<TData = unknown>(input: ReadEventsInput): Promise<ReadEventsResult<TData>> {
      assertNonEmptyString(input.tenantId, 'tenantId');
      assertNonEmptyString(input.name, 'name');
      const effectiveLimit = resolveReadLimit(input.limit, defaultLimit, maxLimit);
      triggerAutoPrune();

      const afterId = input.cursor == null ? null : decodeEventCursor(input.cursor, input.tenantId, input.name);
      const fetchLimit = effectiveLimit + 1;

      if (client.backend === 'postgres') {
        const conn = await client.pool.connect();
        try {
          await conn.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
          const snapRes = await conn.query<{ h: string | number; pruned_through_id: string | number | null }>(
            `SELECT
               GREATEST(
                 COALESCE((SELECT MAX(id) FROM af_events WHERE tenant_id = $1 AND name = $2), 0),
                 COALESCE((SELECT pruned_through_id FROM af_event_marks WHERE tenant_id = $1 AND name = $2), 0)
               ) AS h,
               (SELECT pruned_through_id FROM af_event_marks WHERE tenant_id = $1 AND name = $2) AS pruned_through_id`,
            [input.tenantId, input.name],
          );
          const h = Number(snapRes.rows[0]?.h ?? 0);
          const prunedThroughId =
            snapRes.rows[0]?.pruned_through_id == null ? null : Number(snapRes.rows[0].pruned_through_id);

          if (afterId === null) {
            await conn.query('COMMIT');
            return {
              events: [],
              cursor: encodeEventCursor(input.tenantId, input.name, h),
              hasMore: false,
              truncated: false,
            };
          }

          if (afterId > h) {
            await conn.query('COMMIT');
            return {
              events: [],
              cursor: encodeEventCursor(input.tenantId, input.name, h),
              hasMore: false,
              truncated: true,
            };
          }

          const truncated = prunedThroughId !== null && afterId < prunedThroughId;
          const params: unknown[] = [input.tenantId, input.name, afterId, h];
          let subjectClause = '';
          if (input.subject === null) {
            subjectClause = ' AND subject IS NULL';
          } else if (typeof input.subject === 'string') {
            params.push(input.subject);
            subjectClause = ` AND subject = $${params.length}`;
          }
          params.push(fetchLimit);

          const res = await conn.query<{
            id: string | number;
            event_id: string;
            tenant_id: string;
            name: string;
            subject: string | null;
            data: TData;
            created_at: Date | string;
          }>(
            `SELECT id, event_id, tenant_id, name, subject, data, created_at
             FROM af_events
             WHERE tenant_id = $1 AND name = $2 AND id > $3 AND id <= $4${subjectClause}
             ORDER BY id ASC
             LIMIT $${params.length}`,
            params,
          );
          await conn.query('COMMIT');

          const hasMore = res.rows.length > effectiveLimit;
          const pageRows = hasMore ? res.rows.slice(0, effectiveLimit) : res.rows;
          const events: EventLogEntry<TData>[] = pageRows.map((row) => ({
            id: Number(row.id),
            eventId: row.event_id,
            tenantId: row.tenant_id,
            name: row.name,
            subject: row.subject,
            data: row.data,
            createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
          }));

          const nextCursor = hasMore
            ? encodeEventCursor(input.tenantId, input.name, events[events.length - 1]!.id)
            : encodeEventCursor(input.tenantId, input.name, h);

          return { events, cursor: nextCursor, hasMore, truncated };
        } catch (err) {
          try {
            await conn.query('ROLLBACK');
          } catch {
            // Ignore rollback errors.
          }
          throw err;
        } finally {
          conn.release();
        }
      }

      const sqliteSnapshot = client.sqlite.transaction(() => {
        const snap = client.sqlite
          .prepare<[string, string, string, string, string, string], { h: number; pruned_through_id: number | null }>(
            `SELECT
               MAX(
                 COALESCE((SELECT MAX(id) FROM af_events WHERE tenant_id = ? AND name = ?), 0),
                 COALESCE((SELECT pruned_through_id FROM af_event_marks WHERE tenant_id = ? AND name = ?), 0)
               ) AS h,
               (SELECT pruned_through_id FROM af_event_marks WHERE tenant_id = ? AND name = ?) AS pruned_through_id`,
          )
          .get(input.tenantId, input.name, input.tenantId, input.name, input.tenantId, input.name);
        const h = Number(snap?.h ?? 0);
        const prunedThroughId = snap?.pruned_through_id == null ? null : Number(snap.pruned_through_id);

        if (afterId === null) {
          return {
            events: [] as EventLogEntry<TData>[],
            cursor: encodeEventCursor(input.tenantId, input.name, h),
            hasMore: false,
            truncated: false,
          };
        }

        if (afterId > h) {
          return {
            events: [] as EventLogEntry<TData>[],
            cursor: encodeEventCursor(input.tenantId, input.name, h),
            hasMore: false,
            truncated: true,
          };
        }

        const truncated = prunedThroughId !== null && afterId < prunedThroughId;
        const params: unknown[] = [input.tenantId, input.name, afterId, h];
        let subjectClause = '';
        if (input.subject === null) {
          subjectClause = ' AND subject IS NULL';
        } else if (typeof input.subject === 'string') {
          subjectClause = ' AND subject = ?';
          params.push(input.subject);
        }
        params.push(fetchLimit);

        const rows = client.sqlite
          .prepare<
            unknown[],
            {
              id: number;
              event_id: string;
              tenant_id: string;
              name: string;
              subject: string | null;
              data: string;
              created_at: number;
            }
          >(
            `SELECT id, event_id, tenant_id, name, subject, data, created_at
             FROM af_events
             WHERE tenant_id = ? AND name = ? AND id > ? AND id <= ?${subjectClause}
             ORDER BY id ASC
             LIMIT ?`,
          )
          .all(...params);

        const hasMore = rows.length > effectiveLimit;
        const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
        const events: EventLogEntry<TData>[] = pageRows.map((row) => ({
          id: Number(row.id),
          eventId: row.event_id,
          tenantId: row.tenant_id,
          name: row.name,
          subject: row.subject,
          data: JSON.parse(row.data) as TData,
          createdAt: new Date(row.created_at),
        }));

        const nextCursor = hasMore
          ? encodeEventCursor(input.tenantId, input.name, events[events.length - 1]!.id)
          : encodeEventCursor(input.tenantId, input.name, h);

        return { events, cursor: nextCursor, hasMore, truncated };
      });

      return sqliteSnapshot();
    },

    prune: runPrune,
  };
}

/**
 * Builds an MCP event check callback (for `core-337`) backed by `EventLog.read`.
 */
export function toCheck<TArgs = unknown, TData = Record<string, unknown>>(
  log: EventLog,
  options: ToCheckOptions<TArgs>,
): (ctx: EventCheckContext, args: TArgs, cursor: string | null) => Promise<EventCheckResult<TData>> {
  return async (ctx, args, cursor) => {
    let subject: string | undefined;
    if (options.subjectOf) {
      const resolved = options.subjectOf(ctx, args);
      if (resolved === null || resolved === undefined || resolved === '') {
        throw new Error(`Event check "${options.name}" subjectOf returned an empty subject`);
      }
      subject = resolved;
    }

    const result = await log.read({
      tenantId: ctx.tenantId,
      name: options.name,
      ...(subject !== undefined ? { subject } : {}),
      cursor,
      limit: ctx.maxEvents ?? DEFAULT_EVENT_READ_LIMIT,
    });

    return {
      events: result.events.map((entry) => ({
        eventId: entry.eventId,
        timestamp: entry.createdAt.toISOString(),
        data: (
          entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data)
            ? entry.data
            : { value: entry.data }
        ) as TData,
      })),
      cursor: result.cursor,
      hasMore: result.hasMore,
      truncated: result.truncated,
    };
  };
}
