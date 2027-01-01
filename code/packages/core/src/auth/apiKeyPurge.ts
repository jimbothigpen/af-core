/**
 * Deletes local API keys that were revoked or expired more than
 * {@link DEAD_API_KEY_RETENTION_DAYS} days ago.
 */

import { eq, lte, or } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { createDbAuditStore } from '../db/audit.js';
import type { DbClient } from '../db/client.js';
import * as pgSchema from '../db/schema.pg.js';
import * as sqliteSchema from '../db/schema.sqlite.js';
import { withTransaction, type TransactionClient } from '../db/transaction.js';
import { writeAuditLog } from './audit.js';

export const DEAD_API_KEY_RETENTION_DAYS = 7;

const RETENTION_MS = DEAD_API_KEY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const FIRST_PURGE_DELAY_MS = 60_000;
const PURGE_INTERVAL_MS = 60 * 60_000;
/** A row with this prefix holds local state of a central key, not a key of this service. */
const CENTRAL_KEY_PREFIX = 'af_live_';

export interface PurgeDeadApiKeysOptions {
  /** Clock override. */
  now?: () => Date;
  /** Called once per run with the first failure; the key concerned is kept. */
  onError?: (error: unknown) => void;
}

function queryTarget(client: DbClient | TransactionClient) {
  return {
    db: client.db as unknown as NodePgDatabase<typeof pgSchema>,
    table: (client.backend === 'postgres'
      ? pgSchema.apiKeys
      : sqliteSchema.apiKeys) as unknown as typeof pgSchema.apiKeys,
  };
}

function warn(error: unknown): void {
  console.warn(`[api-keys] Purge of dead keys failed (${error instanceof Error ? error.name : typeof error})`);
}

/** Deletes one key and records it, in one transaction: no audit entry, no delete. */
async function purgeKey(client: DbClient, id: string, cutoff: Date): Promise<boolean> {
  return withTransaction(client, async (tx) => {
    const { db, table } = queryTarget(tx);
    const select = db.select().from(table).where(eq(table.id, id));
    // PostgreSQL: a second replica waits here and then finds no row.
    const [row] = await (tx.backend === 'postgres' ? select.for('update') : select);
    if (!row || row.keyPrefix.startsWith(CENTRAL_KEY_PREFIX)) return false;
    const dead = (at: Date | null) => at !== null && at.getTime() <= cutoff.getTime();
    if (!dead(row.revokedAt) && !dead(row.expiresAt)) return false;
    await writeAuditLog(
      {
        action: 'api_key.purge',
        resourceType: 'api_key',
        resourceId: row.id,
        summary: `Purged API key ${row.name}`,
        detail: {
          keyId: row.id,
          name: row.name,
          prefix: row.keyPrefix,
          userId: row.userId,
          createdBy: row.createdBy,
          revokedAt: row.revokedAt?.toISOString() ?? null,
          expiresAt: row.expiresAt?.toISOString() ?? null,
        },
        tenantId: row.tenantId,
      },
      { store: createDbAuditStore(tx) },
    );
    await db.delete(table).where(eq(table.id, id));
    return true;
  });
}

/**
 * Deletes, in every tenant, the keys revoked or expired at least 7 days ago,
 * and writes one `api_key.purge` audit entry for each. Rows with an `af_live_`
 * prefix are kept: they block or limit a central key. Returns the number of
 * deleted keys.
 */
export async function purgeDeadApiKeys(client: DbClient, options: PurgeDeadApiKeysOptions = {}): Promise<number> {
  const cutoff = new Date((options.now?.() ?? new Date()).getTime() - RETENTION_MS);
  const { db, table } = queryTarget(client);
  const candidates = await db
    .select({ id: table.id })
    .from(table)
    .where(or(lte(table.revokedAt, cutoff), lte(table.expiresAt, cutoff)));
  let purged = 0;
  let failure: { error: unknown } | undefined;
  for (const { id } of candidates) {
    try {
      if (await purgeKey(client, id, cutoff)) purged += 1;
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) (options.onError ?? warn)(failure.error);
  return purged;
}

const scheduled = new WeakSet<object>();

/** Purges a minute after the first call for a database, then hourly, until it is closed. */
export function scheduleApiKeyPurge(client: DbClient): void {
  const root: object | undefined = client.backend === 'postgres' ? client.pool : client.sqlite;
  if (!root || scheduled.has(root)) return;
  scheduled.add(root);
  const closed = (): boolean => client.backend === 'postgres'
    ? Boolean((client.pool as { ending?: boolean }).ending)
    : !client.sqlite.open;
  let interval: ReturnType<typeof setInterval> | undefined;
  const run = async (): Promise<void> => {
    if (closed()) {
      clearInterval(interval);
      return;
    }
    try {
      await purgeDeadApiKeys(client);
    } catch (error) {
      warn(error);
    }
  };
  setTimeout(() => {
    interval = setInterval(() => void run(), PURGE_INTERVAL_MS);
    interval.unref?.();
    void run();
  }, FIRST_PURGE_DELAY_MS).unref?.();
}
