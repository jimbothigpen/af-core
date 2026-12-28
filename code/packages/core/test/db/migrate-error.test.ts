import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createDbClient, type DbClient } from '../../src/db/client.js';
import {
  MigrationError,
  runAdvisoryMigrations,
  TableShapeError,
  type Migration,
} from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';

const ROW_VALUE = 'row-value-7431';
const databaseUrl = getTestDatabaseUrl();
if (!databaseUrl) logPgSkip('MigrationError');

const step = (id: string, ...sql: string[]): Migration => ({ id, pg: sql, sqlite: sql });
const first = step(
  'first',
  'CREATE TABLE things (name text, CONSTRAINT things_name_key UNIQUE (name))',
  `INSERT INTO things VALUES ('${ROW_VALUE}')`,
);
const second = step('second', 'CREATE TABLE rolled_back (id text)', `INSERT INTO things VALUES ('${ROW_VALUE}')`);

for (const backend of ['sqlite', 'postgres'] as const) {
  describe.skipIf(backend === 'postgres' && !databaseUrl)(`MigrationError (${backend})`, () => {
    let schema: PgTestSchema | undefined;
    let client: DbClient;
    let stdout: MockInstance<typeof process.stdout.write>;

    beforeAll(async () => {
      if (backend === 'postgres') schema = await createPgTestSchema(databaseUrl!, 'migrate_error');
    });
    afterAll(async () => {
      await schema?.drop();
    });
    beforeEach(async () => {
      if (schema) {
        await schema.reset();
        client = await schema.createClient();
      } else {
        client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:', assertHa: false });
      }
      stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    });
    afterEach(async () => {
      stdout.mockRestore();
      await client.close();
    });

    const column = async (sql: string): Promise<unknown[]> => {
      const rows = client.backend === 'postgres'
        ? (await client.pool.query(sql)).rows
        : client.sqlite.prepare(sql).all();
      return rows.map((row) => Object.values(row as object)[0]);
    };
    const failure = async (migrations: Migration[]): Promise<unknown> =>
      runAdvisoryMigrations(client, { migrations }).then(
        () => expect.unreachable('the migrations must fail'),
        (error: unknown) => error,
      );
    const logLines = () => stdout.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"level":"error"'));

    it('names the failed step, keeps the earlier one and logs no row data', async () => {
      const error = (await failure([first, second])) as MigrationError;

      expect(error).toBeInstanceOf(MigrationError);
      expect(error.migrationId).toBe('second');
      const cause = error.cause as Error & { code: string };
      const code = backend === 'postgres' ? '23505' : 'SQLITE_CONSTRAINT_UNIQUE';
      expect(cause.code).toBe(code);
      expect(error.code).toBe(code);
      expect(error.message).toBe(`Migration second failed: ${cause.message}`);

      expect(await column('SELECT id FROM ran_migrations')).toEqual(['first']);
      expect(await column('SELECT name FROM things')).toEqual([ROW_VALUE]);
      await expect(column('SELECT id FROM rolled_back')).rejects.toThrow(/rolled_back/);

      expect(logLines()).toHaveLength(1);
      const record = JSON.parse(logLines()[0]!) as Record<string, unknown>;
      expect(record).toEqual({
        ts: expect.any(String),
        level: 'error',
        service: 'af-core',
        msg: 'Migration failed',
        migrationId: 'second',
        code,
        ...(backend === 'postgres' ? { table: 'things', constraint: 'things_name_key' } : {}),
      });
      expect(logLines()[0]).not.toContain(ROW_VALUE);
    });

    if (backend === 'postgres') {
      it('keeps the code of a raised exception', async () => {
        const raise = {
          ...step('raise'),
          pg: [`DO $$ BEGIN RAISE EXCEPTION 'refused' USING DETAIL = '${ROW_VALUE}'; END $$`],
        };
        const error = await failure([raise]);

        expect(error).toMatchObject({ migrationId: 'raise', code: 'P0001', message: 'Migration raise failed: refused' });
        expect(logLines()).toHaveLength(1);
        expect(logLines()[0]).toContain('"code":"P0001"');
        expect(logLines()[0]).not.toContain(ROW_VALUE);
      });
    }

    it('leaves a TableShapeError from a step as it is', async () => {
      const thrown = new TableShapeError('users', []);
      const shape: Migration = { ...step('shape'), run: () => { throw thrown; } };

      expect(await failure([shape])).toBe(thrown);
      expect(logLines()).toEqual([]);
    });

    it('leaves an error from before the steps as it is', async () => {
      const thrown = new Error('check failed');
      const checked: Migration = { ...step('checked'), check: () => { throw thrown; } };

      expect(await failure([checked])).toBe(thrown);
      expect(logLines()).toEqual([]);
    });
  });
}
