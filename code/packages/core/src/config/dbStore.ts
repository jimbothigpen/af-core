import { and, eq } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import { withWriteLock } from '../db/transaction.js';
import { appConfig as pgAppConfig } from '../db/schema.pg.js';
import { appConfig as sqliteAppConfig } from '../db/schema.sqlite.js';
import type { ConfigStore } from './manager.js';

export interface DbConfigStoreOptions {
  tenantId?: string;
}

export function createDbConfigStore(client: DbClient, { tenantId = 'default' }: DbConfigStoreOptions = {}): ConfigStore {
  if (client.backend === 'postgres') {
    const table = pgAppConfig;
    return {
      async loadAll() {
        return client.db
          .select({ key: table.key, value: table.value, isSecret: table.isSecret, updatedAt: table.updatedAt })
          .from(table)
          .where(eq(table.tenantId, tenantId));
      },
      async upsert(row) {
        const values = {
          key: row.key,
          value: row.value,
          isSecret: row.isSecret ?? false,
          updatedAt: row.updatedAt ? new Date(row.updatedAt) : new Date(),
          tenantId,
        };
        await client.db
          .insert(table)
          .values(values)
          .onConflictDoUpdate({ target: [table.tenantId, table.key], set: values });
      },
      async compareAndSet(row, expectedStoredValue) {
        const values = {
          key: row.key,
          value: row.value,
          isSecret: row.isSecret ?? false,
          updatedAt: row.updatedAt ? new Date(row.updatedAt) : new Date(),
          tenantId,
        };
        if (expectedStoredValue === null) {
          const inserted = await client.db
            .insert(table)
            .values(values)
            .onConflictDoNothing({ target: [table.tenantId, table.key] })
            .returning({ key: table.key });
          return inserted.length > 0;
        }
        const updated = await client.db
          .update(table)
          .set({
            value: values.value,
            isSecret: values.isSecret,
            updatedAt: values.updatedAt,
          })
          .where(
            and(
              eq(table.tenantId, tenantId),
              eq(table.key, row.key),
              eq(table.value, expectedStoredValue),
            ),
          )
          .returning({ key: table.key });
        return updated.length > 0;
      },
      async remove(key) {
        await client.db.delete(table).where(and(eq(table.tenantId, tenantId), eq(table.key, key)));
      },
    };
  }
  const table = sqliteAppConfig;
  return {
    async loadAll() {
      return client.db
        .select({ key: table.key, value: table.value, isSecret: table.isSecret, updatedAt: table.updatedAt })
        .from(table)
        .where(eq(table.tenantId, tenantId))
        .all();
    },
    async upsert(row) {
      const values = {
        key: row.key,
        value: row.value,
        isSecret: row.isSecret ?? false,
        updatedAt: row.updatedAt ? new Date(row.updatedAt) : new Date(),
        tenantId,
      };
      await withWriteLock(client, () => {
        client.db
          .insert(table)
          .values(values)
          .onConflictDoUpdate({ target: [table.tenantId, table.key], set: values })
          .run();
      });
    },
    async compareAndSet(row, expectedStoredValue) {
      const values = {
        key: row.key,
        value: row.value,
        isSecret: row.isSecret ?? false,
        updatedAt: row.updatedAt ? new Date(row.updatedAt) : new Date(),
        tenantId,
      };
      return withWriteLock(client, () => {
        if (expectedStoredValue === null) {
          const inserted = client.db
            .insert(table)
            .values(values)
            .onConflictDoNothing({ target: [table.tenantId, table.key] })
            .returning({ key: table.key })
            .all();
          return inserted.length > 0;
        }
        const updated = client.db
          .update(table)
          .set({
            value: values.value,
            isSecret: values.isSecret,
            updatedAt: values.updatedAt,
          })
          .where(
            and(
              eq(table.tenantId, tenantId),
              eq(table.key, row.key),
              eq(table.value, expectedStoredValue),
            ),
          )
          .returning({ key: table.key })
          .all();
        return updated.length > 0;
      });
    },
    async remove(key) {
      await withWriteLock(client, () => {
        client.db.delete(table).where(and(eq(table.tenantId, tenantId), eq(table.key, key))).run();
      });
    },
  };
}
