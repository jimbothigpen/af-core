/**
 * SQL-backed SEP-3415 `WebhookSubscriptionStore` for PostgreSQL and SQLite.
 *
 * Subscription metadata (`tenant_id`, `subject`, `key_id`, `principal`, `name`,
 * `arguments`, `url`, `expires_at`, `created_at`) is stored in `af_event_webhooks`,
 * while signing secrets (`secret` and optional `previousSecret`) are stored
 * encrypted via `@agent-fabric/core/secrets`'s `SecretStore`.
 */

import { createHash } from 'node:crypto';
import type {
  WebhookSubscriptionRecord,
  WebhookSubscriptionStore,
} from '@modelcontextprotocol/server/ext/events';
import type { DbClient } from '../db/client.js';
import { resolveTenantId } from '../db/tenant.js';
import { withWriteLock } from '../db/transaction.js';
import type { ErrorLogger } from '../ops/errors.js';
import { redactSensitiveFields } from '../ops/logger.js';
import type { SecretStore } from '../secrets/types.js';

const SECRET_KEY_PREFIX = 'mcp/event-webhooks';

export interface SqlWebhookSubscriptionStoreOptions {
  /** Database client (PostgreSQL or SQLite). */
  client: DbClient;
  /** Secret store used to encrypt and store webhook signing secrets. */
  secrets: SecretStore;
  /** Gets a line when the secret of a subscription cannot be read; the others are still delivered. */
  logger?: ErrorLogger;
  /** Clock function returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
}

export interface SqlWebhookSubscriptionRecord extends WebhookSubscriptionRecord {
  tenantId?: string;
  subject?: string;
  keyId?: string;
}

export type DeliveryClaimStatus = 'claimed' | 'delivered' | 'busy';

export interface SqlWebhookSubscriptionStore extends WebhookSubscriptionStore {
  /** Deletes expired subscriptions (`expiresAt <= beforeMs`), their secrets, and stale delivery rows. */
  pruneExpired(beforeMs?: number): Promise<number>;
  /** Atomically claims an event delivery for `owner` with `ttlMs`; takes over expired claims. */
  claimDelivery(
    subscriptionId: string,
    eventId: string,
    cursor: string | null,
    owner: string,
    ttlMs: number,
  ): Promise<DeliveryClaimStatus>;
  /** Marks a claimed delivery as delivered at the current time. */
  completeDelivery(subscriptionId: string, eventId: string): Promise<void>;
  /** Releases an uncompleted claim held by `owner`. */
  releaseDelivery(subscriptionId: string, eventId: string, owner: string): Promise<void>;
  /** Sets `start_cursor` on the subscription only when it is currently empty. */
  setStartCursor(id: string, cursor: string): Promise<void>;
  /**
   * Returns the cursor of the newest delivered event claimed before the oldest
   * undelivered event, or `start_cursor` if none qualifies.
   */
  restartCursor(id: string): Promise<string | null>;
}

/**
 * Deletes delivery rows older than the cutoff. Of the old delivered rows the newest of each subscription
 * stays: `restartCursor` may need it. An undelivered row that old was given up by the sender long ago.
 */
const pruneDeliveriesSql = (cutoff: string): string =>
  `DELETE FROM af_event_webhook_deliveries AS d
   WHERE (d.delivered_at IS NULL AND d.created_at < ${cutoff})
      OR (d.delivered_at < ${cutoff} AND EXISTS (
        SELECT 1 FROM af_event_webhook_deliveries AS n
        WHERE n.subscription_id = d.subscription_id AND n.delivered_at < ${cutoff}
          AND (n.created_at, n.delivered_at, n.event_id) > (d.created_at, d.delivered_at, d.event_id)))`;

interface StoredSecretPayload {
  secret: string;
  previousSecret?: {
    secret: string;
    expiresAt: number;
  };
}

interface WebhookRow {
  id: string;
  tenant_id: string;
  subject: string | null;
  key_id: string | null;
  principal: string;
  name: string;
  arguments: unknown;
  url: string;
  secret_key: string;
  expires_at: Date | number | string;
  created_at: Date | number | string;
}

function buildSecretKey(subscriptionId: string): string {
  const digest = createHash('sha256')
    .update(subscriptionId)
    .digest('hex');
  return `${SECRET_KEY_PREFIX}/${digest}`;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The principal of core's events is JSON `[tenantId, subject]`. */
function ownerOf(principal: string): { tenantId: string; subject: string | null } {
  try {
    const parsed: unknown = JSON.parse(principal);
    if (Array.isArray(parsed)) {
      return { tenantId: resolveTenantId(nonEmptyString(parsed[0])), subject: nonEmptyString(parsed[1]) ?? null };
    }
  } catch {
    // A plain string is the subject.
  }
  return { tenantId: resolveTenantId(undefined), subject: nonEmptyString(principal) ?? null };
}

function toEpochMs(value: Date | number | string): number {
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  return new Date(value).getTime();
}

function parseArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

function serializeSecretPayload(record: WebhookSubscriptionRecord): string {
  const payload: StoredSecretPayload = {
    secret: record.secret,
    ...(record.previousSecret ? { previousSecret: record.previousSecret } : {}),
  };
  return JSON.stringify(payload);
}

function parseSecretPayload(raw: string): StoredSecretPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Stored webhook secret payload is malformed');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored webhook secret payload must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.secret !== 'string' || obj.secret.length === 0) {
    throw new Error('Stored webhook secret payload is missing a valid secret');
  }
  const result: StoredSecretPayload = { secret: obj.secret };
  if (obj.previousSecret !== undefined) {
    const prev = obj.previousSecret as Record<string, unknown>;
    if (
      !prev ||
      typeof prev !== 'object' ||
      typeof prev.secret !== 'string' ||
      typeof prev.expiresAt !== 'number'
    ) {
      throw new Error('Stored webhook previousSecret payload is malformed');
    }
    result.previousSecret = { secret: prev.secret, expiresAt: prev.expiresAt };
  }
  return result;
}

function hydrateRecord(
  row: WebhookRow,
  secretPayload: StoredSecretPayload,
): SqlWebhookSubscriptionRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ...(row.subject !== null ? { subject: row.subject } : {}),
    ...(row.key_id !== null ? { keyId: row.key_id } : {}),
    principal: row.principal,
    name: row.name,
    arguments: parseArguments(row.arguments),
    url: row.url,
    secret: secretPayload.secret,
    ...(secretPayload.previousSecret ? { previousSecret: secretPayload.previousSecret } : {}),
    expiresAt: toEpochMs(row.expires_at),
    createdAt: toEpochMs(row.created_at),
  };
}

/**
 * Creates a multi-process {@link WebhookSubscriptionStore} backed by
 * `af_event_webhooks` (PostgreSQL or SQLite) and core's {@link SecretStore}. One store serves all
 * tenants of a service: the library's ids already contain tenant and subject.
 */
export function createSqlWebhookSubscriptionStore(
  options: SqlWebhookSubscriptionStoreOptions,
): SqlWebhookSubscriptionStore {
  const { client, secrets } = options;
  const now = options.now ?? Date.now;

  async function loadRecord(row: WebhookRow): Promise<SqlWebhookSubscriptionRecord | undefined> {
    const rawSecret = await secrets.get(row.secret_key);
    if (rawSecret === null) return undefined;
    return hydrateRecord(row, parseSecretPayload(rawSecret));
  }

  async function removeSecret(key: string): Promise<void> {
    if (secrets.destroy) {
      await secrets.destroy(key);
    } else {
      await secrets.delete(key);
    }
  }

  return {
    async get(id: string): Promise<SqlWebhookSubscriptionRecord | undefined> {
      let row: WebhookRow | undefined;
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<WebhookRow>(
          `SELECT id, tenant_id, subject, key_id, principal, name, arguments, url, secret_key, expires_at, created_at
           FROM af_event_webhooks
           WHERE id = $1`,
          [id],
        );
        row = rows[0];
      } else {
        row = client.sqlite
          .prepare<[string], WebhookRow>(
            `SELECT id, tenant_id, subject, key_id, principal, name, arguments, url, secret_key, expires_at, created_at
             FROM af_event_webhooks
             WHERE id = ?`,
          )
          .get(id);
      }
      if (!row) return undefined;
      return loadRecord(row);
    },

    async put(record: SqlWebhookSubscriptionRecord): Promise<void> {
      if (typeof record.secret !== 'string' || record.secret.length === 0) {
        throw new TypeError('Webhook subscription record must include a non-empty signing secret');
      }
      const secretKey = buildSecretKey(record.id);
      const { tenantId, subject } = ownerOf(record.principal);
      const keyId = nonEmptyString(record.keyId) ?? null;

      await secrets.set(secretKey, serializeSecretPayload(record));

      const argsJson = JSON.stringify(record.arguments ?? {});
      if (client.backend === 'postgres') {
        await client.pool.query(
          `INSERT INTO af_event_webhooks (
             id, tenant_id, subject, key_id, principal, name, arguments, url, secret_key, expires_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
           ON CONFLICT (id) DO UPDATE SET
             subject = EXCLUDED.subject,
             key_id = EXCLUDED.key_id,
             principal = EXCLUDED.principal,
             name = EXCLUDED.name,
             arguments = EXCLUDED.arguments,
             url = EXCLUDED.url,
             secret_key = EXCLUDED.secret_key,
             expires_at = EXCLUDED.expires_at,
             created_at = EXCLUDED.created_at,
             updated_at = now()`,
          [
            record.id,
            tenantId,
            subject,
            keyId,
            record.principal,
            record.name,
            argsJson,
            record.url,
            secretKey,
            new Date(record.expiresAt),
            new Date(record.createdAt),
          ],
        );
      } else {
        await withWriteLock(client, () => {
          client.sqlite
            .prepare(
              `INSERT INTO af_event_webhooks (
                 id, tenant_id, subject, key_id, principal, name, arguments, url, secret_key, expires_at, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (id) DO UPDATE SET
                 subject = excluded.subject,
                 key_id = excluded.key_id,
                 principal = excluded.principal,
                 name = excluded.name,
                 arguments = excluded.arguments,
                 url = excluded.url,
                 secret_key = excluded.secret_key,
                 expires_at = excluded.expires_at,
                 created_at = excluded.created_at,
                 updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)`,
            )
            .run(
              record.id,
              tenantId,
              subject,
              keyId,
              record.principal,
              record.name,
              argsJson,
              record.url,
              secretKey,
              record.expiresAt,
              record.createdAt,
            );
        });
      }
    },

    async delete(id: string): Promise<boolean> {
      let secretKey: string | undefined;
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<{ secret_key: string }>(
          `WITH del_sub AS (
             DELETE FROM af_event_webhooks
             WHERE id = $1
             RETURNING secret_key
           ),
           del_deliveries AS (
             DELETE FROM af_event_webhook_deliveries
             WHERE subscription_id = $1
           )
           SELECT secret_key FROM del_sub`,
          [id],
        );
        secretKey = rows[0]?.secret_key;
      } else {
        const deleteTx = client.sqlite.transaction((subId: string) => {
          const existing = client.sqlite
            .prepare<[string], { secret_key: string }>(
              'SELECT secret_key FROM af_event_webhooks WHERE id = ?',
            )
            .get(subId);
          if (!existing) return undefined;
          client.sqlite
            .prepare('DELETE FROM af_event_webhook_deliveries WHERE subscription_id = ?')
            .run(subId);
          client.sqlite
            .prepare('DELETE FROM af_event_webhooks WHERE id = ?')
            .run(subId);
          return existing.secret_key;
        });
        secretKey = await withWriteLock(client, () => deleteTx.immediate(id));
      }

      if (secretKey === undefined) return false;
      await removeSecret(secretKey);
      return true;
    },

    async *listByName(name: string): AsyncIterable<SqlWebhookSubscriptionRecord> {
      let rows: WebhookRow[];
      if (client.backend === 'postgres') {
        const result = await client.pool.query<WebhookRow>(
          `SELECT id, tenant_id, subject, key_id, principal, name, arguments, url, secret_key, expires_at, created_at
           FROM af_event_webhooks
           WHERE name = $1
           ORDER BY created_at ASC, id ASC`,
          [name],
        );
        rows = result.rows;
      } else {
        rows = client.sqlite
          .prepare<[string], WebhookRow>(
            `SELECT id, tenant_id, subject, key_id, principal, name, arguments, url, secret_key, expires_at, created_at
             FROM af_event_webhooks
             WHERE name = ?
             ORDER BY created_at ASC, id ASC`,
          )
          .all(name);
      }

      for (const row of rows) {
        let record: SqlWebhookSubscriptionRecord | undefined;
        try {
          record = await loadRecord(row);
        } catch (error) {
          options.logger?.error('MCP webhook subscription skipped: its secret cannot be read', {
            subscriptionId: row.id,
            error: redactSensitiveFields(error),
          });
        }
        if (record) yield record;
      }
    },

    async pruneExpired(beforeMs = now()): Promise<number> {
      const deliveryCutoff = beforeMs - 24 * 60 * 60 * 1000;
      let deletedKeys: string[];
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<{ secret_key: string }>(
          `WITH del_subs AS (
             DELETE FROM af_event_webhooks
             WHERE expires_at <= $1
             RETURNING id, secret_key
           ),
           del_expired_deliveries AS (
             DELETE FROM af_event_webhook_deliveries
             WHERE subscription_id IN (SELECT id FROM del_subs)
           )
           SELECT secret_key FROM del_subs`,
          [new Date(beforeMs)],
        );
        deletedKeys = rows.map((r) => r.secret_key);

        await client.pool.query(pruneDeliveriesSql('to_timestamp($1::double precision / 1000)'), [deliveryCutoff]);
      } else {
        const pruneTx = client.sqlite.transaction((cutoff: number, delCutoff: number) => {
          const rows = client.sqlite
            .prepare<[number], { id: string; secret_key: string }>(
              'SELECT id, secret_key FROM af_event_webhooks WHERE expires_at <= ?',
            )
            .all(cutoff);
          if (rows.length > 0) {
            const delDelivery = client.sqlite.prepare(
              'DELETE FROM af_event_webhook_deliveries WHERE subscription_id = ?',
            );
            for (const row of rows) {
              delDelivery.run(row.id);
            }
            client.sqlite
              .prepare('DELETE FROM af_event_webhooks WHERE expires_at <= ?')
              .run(cutoff);
          }
          client.sqlite.prepare(pruneDeliveriesSql('@cutoff')).run({ cutoff: delCutoff });
          return rows.map((r) => r.secret_key);
        });
        deletedKeys = await withWriteLock(client, () => pruneTx.immediate(beforeMs, deliveryCutoff));
      }

      for (const key of deletedKeys) {
        await removeSecret(key);
      }
      return deletedKeys.length;
    },

    async claimDelivery(
      subscriptionId: string,
      eventId: string,
      cursor: string | null,
      owner: string,
      ttlMs: number,
    ): Promise<DeliveryClaimStatus> {
      const nowMs = now();
      const claimedUntil = nowMs + ttlMs;
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<{ status: DeliveryClaimStatus }>(
          `WITH attempt AS (
             INSERT INTO af_event_webhook_deliveries (
               subscription_id, event_id, cursor, claimed_by, claimed_until_at, delivered_at, created_at, updated_at, tenant_id
             ) VALUES (
               $1, $2, $3, $4, to_timestamp($5::double precision / 1000), NULL,
               to_timestamp($6::double precision / 1000), to_timestamp($6::double precision / 1000),
               COALESCE((SELECT tenant_id FROM af_event_webhooks WHERE id = $1), 'default')
             )
             ON CONFLICT (subscription_id, event_id) DO UPDATE SET
               cursor = COALESCE(EXCLUDED.cursor, af_event_webhook_deliveries.cursor),
               claimed_by = EXCLUDED.claimed_by,
               claimed_until_at = EXCLUDED.claimed_until_at,
               updated_at = EXCLUDED.updated_at
             WHERE af_event_webhook_deliveries.delivered_at IS NULL
               AND af_event_webhook_deliveries.claimed_until_at <= to_timestamp($6::double precision / 1000)
             RETURNING 1 AS claimed
           )
           SELECT
             CASE
               WHEN EXISTS (SELECT 1 FROM attempt) THEN 'claimed'
               WHEN EXISTS (
                 SELECT 1 FROM af_event_webhook_deliveries
                 WHERE subscription_id = $1 AND event_id = $2 AND delivered_at IS NOT NULL
               ) THEN 'delivered'
               ELSE 'busy'
             END AS status`,
          [subscriptionId, eventId, cursor, owner, claimedUntil, nowMs],
        );
        return rows[0]?.status ?? 'busy';
      }

      const claimTx = client.sqlite.transaction((): DeliveryClaimStatus => {
        const existing = client.sqlite
          .prepare<[string, string], { claimed_until_at: number; delivered_at: number | null }>(
            `SELECT claimed_until_at, delivered_at
             FROM af_event_webhook_deliveries
             WHERE subscription_id = ? AND event_id = ?`,
          )
          .get(subscriptionId, eventId);
        if (!existing) {
          client.sqlite
            .prepare(
              `INSERT INTO af_event_webhook_deliveries (
                 subscription_id, event_id, cursor, claimed_by, claimed_until_at, delivered_at, created_at, updated_at, tenant_id
               ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?,
                 COALESCE((SELECT tenant_id FROM af_event_webhooks WHERE id = ?), 'default'))`,
            )
            .run(subscriptionId, eventId, cursor, owner, claimedUntil, nowMs, nowMs, subscriptionId);
          return 'claimed';
        }
        if (existing.delivered_at !== null) {
          return 'delivered';
        }
        if (existing.claimed_until_at <= nowMs) {
          client.sqlite
            .prepare(
              `UPDATE af_event_webhook_deliveries
               SET cursor = COALESCE(?, cursor), claimed_by = ?, claimed_until_at = ?, updated_at = ?
               WHERE subscription_id = ? AND event_id = ?`,
            )
            .run(cursor, owner, claimedUntil, nowMs, subscriptionId, eventId);
          return 'claimed';
        }
        return 'busy';
      });
      return withWriteLock(client, () => claimTx.immediate());
    },

    async completeDelivery(subscriptionId: string, eventId: string): Promise<void> {
      const nowMs = now();
      if (client.backend === 'postgres') {
        await client.pool.query(
          `UPDATE af_event_webhook_deliveries
           SET delivered_at = to_timestamp($1::double precision / 1000),
               updated_at = to_timestamp($1::double precision / 1000)
           WHERE subscription_id = $2 AND event_id = $3`,
          [nowMs, subscriptionId, eventId],
        );
      } else {
        await withWriteLock(client, () => {
          client.sqlite
            .prepare(
              `UPDATE af_event_webhook_deliveries
               SET delivered_at = ?, updated_at = ?
               WHERE subscription_id = ? AND event_id = ?`,
            )
            .run(nowMs, nowMs, subscriptionId, eventId);
        });
      }
    },

    async releaseDelivery(subscriptionId: string, eventId: string, owner: string): Promise<void> {
      if (client.backend === 'postgres') {
        await client.pool.query(
          `UPDATE af_event_webhook_deliveries
           SET claimed_until_at = to_timestamp(0), claimed_by = '', updated_at = now()
           WHERE subscription_id = $1 AND event_id = $2 AND claimed_by = $3 AND delivered_at IS NULL`,
          [subscriptionId, eventId, owner],
        );
      } else {
        await withWriteLock(client, () => {
          client.sqlite
            .prepare(
              `UPDATE af_event_webhook_deliveries
               SET claimed_until_at = 0, claimed_by = '', updated_at = ?
               WHERE subscription_id = ? AND event_id = ? AND claimed_by = ? AND delivered_at IS NULL`,
            )
            .run(now(), subscriptionId, eventId, owner);
        });
      }
    },

    async setStartCursor(id: string, cursor: string): Promise<void> {
      if (client.backend === 'postgres') {
        await client.pool.query(
          `UPDATE af_event_webhooks
           SET start_cursor = $1, updated_at = now()
           WHERE id = $2 AND (start_cursor IS NULL OR start_cursor = '')`,
          [cursor, id],
        );
      } else {
        await withWriteLock(client, () => {
          client.sqlite
            .prepare(
              `UPDATE af_event_webhooks
               SET start_cursor = ?, updated_at = ?
               WHERE id = ? AND (start_cursor IS NULL OR start_cursor = '')`,
            )
            .run(cursor, now(), id);
        });
      }
    },

    async restartCursor(id: string): Promise<string | null> {
      if (client.backend === 'postgres') {
        const delivered = await client.pool.query<{ cursor: string | null }>(
          `SELECT cursor
           FROM af_event_webhook_deliveries
           WHERE subscription_id = $1
             AND delivered_at IS NOT NULL
             AND created_at < COALESCE(
               (SELECT MIN(created_at)
                FROM af_event_webhook_deliveries
                WHERE subscription_id = $1 AND delivered_at IS NULL),
               'infinity'::timestamptz
             )
           ORDER BY created_at DESC, delivered_at DESC, event_id DESC
           LIMIT 1`,
          [id],
        );
        const deliveredRow = delivered.rows[0];
        if (deliveredRow && deliveredRow.cursor !== null) {
          return deliveredRow.cursor;
        }
        const sub = await client.pool.query<{ start_cursor: string | null }>(
          'SELECT start_cursor FROM af_event_webhooks WHERE id = $1',
          [id],
        );
        return sub.rows[0]?.start_cursor ?? null;
      }

      const delivered = client.sqlite
        .prepare<[string, string], { cursor: string | null }>(
          `SELECT cursor
           FROM af_event_webhook_deliveries
           WHERE subscription_id = ?
             AND delivered_at IS NOT NULL
             AND created_at < COALESCE(
               (SELECT MIN(created_at)
                FROM af_event_webhook_deliveries
                WHERE subscription_id = ? AND delivered_at IS NULL),
               9223372036854775807
             )
           ORDER BY created_at DESC, delivered_at DESC, event_id DESC
           LIMIT 1`,
        )
        .get(id, id);
      if (delivered && delivered.cursor !== null) {
        return delivered.cursor;
      }
      const sub = client.sqlite
        .prepare<[string], { start_cursor: string | null }>(
          'SELECT start_cursor FROM af_event_webhooks WHERE id = ?',
        )
        .get(id);
      return sub?.start_cursor ?? null;
    },
  };
}
