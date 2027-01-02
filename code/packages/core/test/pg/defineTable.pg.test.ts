import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defined, type NoteId } from '../db/defineTableFixture.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from './helpers.js';

const testDbUrl = getTestDatabaseUrl();
if (!testDbUrl) {
  logPgSkip('defineTable.pg.test.ts');
}

describe.skipIf(!testDbUrl)('defineTable (PostgreSQL)', () => {
  let schema: PgTestSchema;

  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'af_definetable');
  });

  afterAll(async () => {
    await schema?.drop();
  });

  it('inserts and selects through a createDbClient handle', async () => {
    const client = await schema.createClient({ pgSchema: { notes: defined.pg } });
    await client.pool.query(`CREATE TABLE notes (
      id uuid PRIMARY KEY, body text NOT NULL, slug text CONSTRAINT notes_slug_key UNIQUE,
      rank integer NOT NULL DEFAULT 7, score real, done boolean NOT NULL DEFAULT false,
      meta jsonb NOT NULL DEFAULT '{}', extra jsonb, token text NOT NULL, touched integer,
      created_at timestamptz NOT NULL, seen_at timestamptz DEFAULT now(),
      stamp text NOT NULL DEFAULT 'pg')`);
    const id = '11111111-1111-4111-8111-111111111111' as NoteId;
    const at = new Date('2026-05-04T03:02:01.123Z');
    await client.db.insert(defined.pg).values({ id, body: 'hi', at, score: 1.5, extra: ['a'] });
    const rows = await client.db.select().from(defined.pg).where(eq(defined.pg.id, id));
    expect(rows).toEqual([
      {
        id, body: 'hi', slug: null, rank: 7, score: 1.5, done: false, meta: {}, extra: ['a'],
        token: 'generated', touched: 1, at, seen: expect.any(Date), stamp: 'pg',
      },
    ]);
  });
});
