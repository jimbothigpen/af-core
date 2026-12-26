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
import type { SecretStore } from '../secrets/types.js';

const SECRET_KEY_PREFIX = 'mcp/event-webhooks';

export interface SqlWebhookSubscriptionStoreOptions {
  /** Database client (PostgreSQL or SQLite). */
  client: DbClient;
  /** Secret store used to encrypt and store webhook signing secrets. */
  secrets: SecretStore;
  /** Tenant scope for subscription isolation (defaults to `'default'`). */
  tenantId?: string;
  /** Default subject saved when not present on the record or principal. */
  subject?: string;
  /** Default key id saved when not present on the record or principal. */
  keyId?: string;
  /** Clock function returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
}

export interface SqlWebhookSubscriptionRecord extends WebhookSubscriptionRecord {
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
  principal: string;
  name: string;
  arguments: unknown;
  url: string;
  secret_key: string;
  expires_at: Date | number | string;
  created_at: Date | number | string;
}

function buildSecretKey(tenantId: string, subscriptionId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([tenantId, subscriptionId]))
    .digest('hex');
  return `${SECRET_KEY_PREFIX}/${digest}`;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parsePrincipalTuple(principal: string): { subject?: string; keyId?: string } {
  try {
    const parsed: unknown = JSON.parse(principal);
    if (Array.isArray(parsed)) {
      return {
        subject: nonEmptyString(parsed[1]),
        keyId: nonEmptyString(parsed[2]),
      };
    }
  } catch {
    // Plain string principal
  }
  return { subject: nonEmptyString(principal) };
}

function resolveMetadata(
  record: SqlWebhookSubscriptionRecord,
  options: SqlWebhookSubscriptionStoreOptions,
): { subject: string | null; keyId: string | null } {
  const fromPrincipal = parsePrincipalTuple(record.principal);
  const subject =
    nonEmptyString(record.subject) ??
    fromPrincipal.subject ??
    nonEmptyString(options.subject) ??
    null;
  const keyId =
    nonEmptyString(record.keyId) ??
    fromPrincipal.keyId ??
    nonEmptyString(options.keyId) ??
    null;
  return { subject, keyId };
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
): WebhookSubscriptionRecord {
  return {
    id: row.id,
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
 * Creates a multi-process, tenant-scoped {@link WebhookSubscriptionStore} backed by
 * `af_event_webhooks` (PostgreSQL or SQLite) and core's {@link SecretStore}.
 */
export function createSqlWebhookSubscriptionStore(
  options: SqlWebhookSubscriptionStoreOptions,
): SqlWebhookSubscriptionStore {
  const { client, secrets } = options;
  const tenantId = resolveTenantId(options.tenantId);
  const now = options.now ?? Date.now;

  async function loadRecord(row: WebhookRow): Promise<WebhookSubscriptionRecord | undefined> {
    const rawSecret = await secrets.get(row.secret_key);
    if (rawSecret === null) return undefined;
    return hydrateRecord(row, parseSecretPayload(rawSecret));
  }

  return {
    async get(id: string): Promise<WebhookSubscriptionRecord | undefined> {
      let row: WebhookRow | undefined;
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<WebhookRow>(
          `SELECT id, principal, name, arguments, url, secret_key, expires_at, created_at
           FROM af_event_webhooks
           WHERE tenant_id = $1 AND id = $2`,
          [tenantId, id],
        );
        row = rows[0];
      } else {
        row = client.sqlite
          .prepare<[string, string], WebhookRow>(
            `SELECT id, principal, name, arguments, url, secret_key, expires_at, created_at
             FROM af_event_webhooks
             WHERE tenant_id = ? AND id = ?`,
          )
          .get(tenantId, id);
      }
      if (!row) return undefined;
      return loadRecord(row);
    },

    async put(record: SqlWebhookSubscriptionRecord): Promise<void> {
      if (typeof record.secret !== 'string' || record.secret.length === 0) {
        throw new TypeError('Webhook subscription record must include a non-empty signing secret');
      }
      const secretKey = buildSecretKey(tenantId, record.id);
      const { subject, keyId } = resolveMetadata(record, options);

      await secrets.set(secretKey, serializeSecretPayload(record));

      const argsJson = JSON.stringify(record.arguments ?? {});
      if (client.backend === 'postgres') {
        await client.pool.query(
          `INSERT INTO af_event_webhooks (
             id, tenant_id, subject, key_id, principal, name, arguments, url, secret_key, expires_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
           ON CONFLICT (tenant_id, id) DO UPDATE SET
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
        client.sqlite
          .prepare(
            `INSERT INTO af_event_webhooks (
               id, tenant_id, subject, key_id, principal, name, arguments, url, secret_key, expires_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (tenant_id, id) DO UPDATE SET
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
      }
    },

    async delete(id: string): Promise<boolean> {
      let secretKey: string | undefined;
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<{ secret_key: string }>(
          `DELETE FROM af_event_webhooks
           WHERE tenant_id = $1 AND id = $2
           RETURNING secret_key`,
          [tenantId, id],
        );
        secretKey = rows[0]?.secret_key;
      } else {
        const deleteTx = client.sqlite.transaction((tId: string, subId: string) => {
          const existing = client.sqlite
            .prepare<[string, string], { secret_key: string }>(
              'SELECT secret_key FROM af_event_webhooks WHERE tenant_id = ? AND id = ?',
            )
            .get(tId, subId);
          if (!existing) return undefined;
          client.sqlite
            .prepare('DELETE FROM af_event_webhooks WHERE tenant_id = ? AND id = ?')
            .run(tId, subId);
          return existing.secret_key;
        });
        secretKey = deleteTx(tenantId, id);
      }

      if (secretKey === undefined) return false;
      await secrets.delete(secretKey);
      return true;
    },

    async *listByName(name: string): AsyncIterable<WebhookSubscriptionRecord> {
      let rows: WebhookRow[];
      if (client.backend === 'postgres') {
        const result = await client.pool.query<WebhookRow>(
          `SELECT id, principal, name, arguments, url, secret_key, expires_at, created_at
           FROM af_event_webhooks
           WHERE tenant_id = $1 AND name = $2
           ORDER BY created_at ASC, id ASC`,
          [tenantId, name],
        );
        rows = result.rows;
      } else {
        rows = client.sqlite
          .prepare<[string, string], WebhookRow>(
            `SELECT id, principal, name, arguments, url, secret_key, expires_at, created_at
             FROM af_event_webhooks
             WHERE tenant_id = ? AND name = ?
             ORDER BY created_at ASC, id ASC`,
          )
          .all(tenantId, name);
      }

      for (const row of rows) {
        const record = await loadRecord(row);
        if (record) yield record;
      }
    },

    async pruneExpired(beforeMs = now()): Promise<number> {
      let deletedKeys: string[];
      if (client.backend === 'postgres') {
        const { rows } = await client.pool.query<{ secret_key: string }>(
          `DELETE FROM af_event_webhooks
           WHERE tenant_id = $1 AND expires_at <= $2
           RETURNING secret_key`,
          [tenantId, new Date(beforeMs)],
        );
        deletedKeys = rows.map((r) => r.secret_key);
      } else {
        const pruneTx = client.sqlite.transaction((tId: string, cutoff: number) => {
          const rows = client.sqlite
            .prepare<[string, number], { secret_key: string }>(
              'SELECT secret_key FROM af_event_webhooks WHERE tenant_id = ? AND expires_at <= ?',
            )
            .all(tId, cutoff);
          if (rows.length > 0) {
            client.sqlite
              .prepare('DELETE FROM af_event_webhooks WHERE tenant_id = ? AND expires_at <= ?')
              .run(tId, cutoff);
          }
          return rows.map((r) => r.secret_key);
        });
        deletedKeys = pruneTx(tenantId, beforeMs);
      }

      for (const key of deletedKeys) {
        await secrets.delete(key);
      }
      return deletedKeys.length;
    },
  };
}
