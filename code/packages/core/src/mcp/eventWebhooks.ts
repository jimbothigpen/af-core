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

export interface SqlWebhookSubscriptionStore extends WebhookSubscriptionStore {
  /** Deletes expired subscriptions (`expiresAt <= beforeMs`) and their stored secrets. */
  pruneExpired(beforeMs?: number): Promise<number>;
}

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
             created_at = EXCLUDED.created_at`,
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
                 created_at = excluded.created_at`,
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
          `DELETE FROM af_event_webhooks
           WHERE id = $1
           RETURNING secret_key`,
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
            .prepare('DELETE FROM af_event_webhooks WHERE id = ?')
            .run(subId);
          return existing.secret_key;
        });
        secretKey = await withWriteLock(client, () => deleteTx(id));
      }

      if (secretKey === undefined) return false;
      await secrets.delete(secretKey);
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
      let deletedKeys: string[];
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<{ secret_key: string }>(
          `DELETE FROM af_event_webhooks
           WHERE expires_at <= $1
           RETURNING secret_key`,
          [new Date(beforeMs)],
        );
        deletedKeys = rows.map((r) => r.secret_key);
      } else {
        const pruneTx = client.sqlite.transaction((cutoff: number) => {
          const rows = client.sqlite
            .prepare<[number], { secret_key: string }>(
              'SELECT secret_key FROM af_event_webhooks WHERE expires_at <= ?',
            )
            .all(cutoff);
          if (rows.length > 0) {
            client.sqlite
              .prepare('DELETE FROM af_event_webhooks WHERE expires_at <= ?')
              .run(cutoff);
          }
          return rows.map((r) => r.secret_key);
        });
        deletedKeys = await withWriteLock(client, () => pruneTx(beforeMs));
      }

      for (const key of deletedKeys) {
        await secrets.delete(key);
      }
      return deletedKeys.length;
    },
  };
}
