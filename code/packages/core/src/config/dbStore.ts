import { and, eq } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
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
      client.db
        .insert(table)
        .values(values)
        .onConflictDoUpdate({ target: [table.tenantId, table.key], set: values })
        .run();
    },
    async remove(key) {
      client.db.delete(table).where(and(eq(table.tenantId, tenantId), eq(table.key, key))).run();
    },
  };
}
