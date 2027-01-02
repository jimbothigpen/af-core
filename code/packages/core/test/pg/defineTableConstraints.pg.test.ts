import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { notes } from '../db/defineTableConstraintsFixture.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('defineTableConstraints.pg.test.ts');
}

describe.skipIf(!testDbUrl)('defineTable constraints and indexes (PostgreSQL)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_definetable_keys');
  });

  afterAll(async () => {
    await schema?.drop();
  });

  it('queries a declared table', async () => {
    const client = await schema.createClient({ pgSchema: { notes: notes.pg } });
    await client.pool.query(`CREATE TABLE notes (
      tenant_id text NOT NULL, id text NOT NULL, folder_id text, slug text NOT NULL,
      rank integer NOT NULL DEFAULT 0, at integer NOT NULL,
      CONSTRAINT notes_pk PRIMARY KEY (tenant_id, id))`);
    const row = { tenantId: 't', id: 'n', slug: 's', at: 1 };
    await client.db.insert(notes.pg).values(row);
    await client.db
      .insert(notes.pg)
      .values({ ...row, at: 2 })
      .onConflictDoUpdate({ target: [notes.pg.tenantId, notes.pg.id], set: { at: 2 } });
    expect(await client.db.select().from(notes.pg).where(eq(notes.pg.id, 'n'))).toEqual([
      { ...row, folderId: null, rank: 0, at: 2 },
    ]);
  });
});
