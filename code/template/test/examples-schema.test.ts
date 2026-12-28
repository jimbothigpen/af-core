import { temporaryDb } from '@agent-fabric/core/testing';
import { describe, expect, it } from 'vitest';
import { exampleMigrations } from '../src/lib/examples';

describe('template_examples schema', () => {
  it.skipIf(!process.env.TEST_DATABASE_URL)('has the id and tenant_id of the database rule on postgres', async () => {
    const database = await temporaryDb('postgres', { migrations: exampleMigrations });
    try {
      const client = database.client;
      if (client.backend !== 'postgres') throw new Error('expected postgres');
      const { rows } = await client.pool.query(`SELECT column_name, data_type, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'template_examples' AND column_name IN ('id', 'tenant_id')
        ORDER BY column_name`);
      expect(rows).toEqual([
        { column_name: 'id', data_type: 'uuid', is_nullable: 'NO', column_default: 'gen_random_uuid()' },
        { column_name: 'tenant_id', data_type: 'text', is_nullable: 'NO', column_default: "'default'::text" },
      ]);
    } finally {
      await database.cleanup();
    }
  });

  it('has the id and tenant_id of the database rule on sqlite', async () => {
    const database = await temporaryDb('sqlite', { migrations: exampleMigrations });
    try {
      const client = database.client;
      if (client.backend !== 'sqlite') throw new Error('expected sqlite');
      const columns = client.sqlite.prepare(`SELECT name, type, "notnull", dflt_value, pk
        FROM pragma_table_info('template_examples') WHERE name IN ('id', 'tenant_id') ORDER BY name`).all();
      expect(columns).toEqual([
        // SQLite's form of the rule: a text primary key, filled by the service.
        { name: 'id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 1 },
        { name: 'tenant_id', type: 'TEXT', notnull: 1, dflt_value: "'default'", pk: 0 },
      ]);
    } finally {
      await database.cleanup();
    }
  });
});
