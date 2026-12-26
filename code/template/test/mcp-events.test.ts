import { createInMemoryApiKeyStore, generateApiKey } from '@agent-fabric/core/auth';
import { coreMigrations, type DbClient } from '@agent-fabric/core/db';
import { temporaryDb, type TemporaryDb } from '@agent-fabric/core/testing';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { PollEventsResultSchema } from '@modelcontextprotocol/core/ext/events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST, setApiKeyStore } from '../src/app/api/mcp/route';
import { exampleMigrations } from '../src/lib/examples';

let database: TemporaryDb;
vi.mock('../src/lib/server', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/lib/server')>(),
  getDb: async () => database.client,
}));

async function connect(key: string) {
  const events = new EventsClientExtension({ pollIntervalFloorMs: 10 });
  const client = new Client({ name: 'template-events-test', version: '1.0.0' }, {
    versionNegotiation: { mode: 'auto' }, extensions: [events],
  });
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/api/mcp'), {
    fetch: (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set('authorization', `Bearer ${key}`);
      return POST(new Request(request, { headers }));
    },
  });
  await client.connect(transport);
  return { client, events, close: () => client.close() };
}

async function rows(client: DbClient, table: string) {
  const sql = `SELECT * FROM ${table}`;
  return client.backend === 'postgres'
    ? (await client.pool.query(sql)).rows
    : client.sqlite.prepare(sql).all();
}

const backend = process.env.TEST_DATABASE_URL ? 'postgres' : 'sqlite';
  describe(`template events (${backend})`, () => {
    const keyA = generateApiKey('af-template');
    const keyB = generateApiKey('af-template');
    let tenantA: Awaited<ReturnType<typeof connect>>;
    let tenantB: Awaited<ReturnType<typeof connect>>;

    beforeAll(async () => {
      database = await temporaryDb(backend, { migrations: [...coreMigrations, ...exampleMigrations] });
      setApiKeyStore(createInMemoryApiKeyStore([
        { id: 'events-a', keyHash: keyA.hash, keyPrefix: keyA.prefix, grants: ['template:mcp:invoke'], tenantId: 'tenant-a' },
        { id: 'events-b', keyHash: keyB.hash, keyPrefix: keyB.prefix, grants: ['template:mcp:invoke'], tenantId: 'tenant-b' },
      ]));
      tenantA = await connect(keyA.key);
      tenantB = await connect(keyB.key);
    });

    afterAll(async () => {
      await tenantA?.close();
      await tenantB?.close();
      await database?.cleanup();
    });

    it('calls the tool and delivers example.created with the saved id and title', async () => {
      const initial = await tenantA.client.request({ method: 'events/poll', params: { name: 'example.created', arguments: {} } }, PollEventsResultSchema);
      const subscription = await tenantA.events.subscribe<{ id: string; title: string }>({
        name: 'example.created', arguments: {}, delivery: 'poll', cursor: initial.cursor,
      });
      try {
        const result = await tenantA.client.callTool({ name: 'template_example_create', arguments: { title: 'First example' } });
        expect(result.isError).not.toBe(true);
        const saved = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
        expect(saved).toEqual({ id: expect.any(String), title: 'First example' });
        const received = await tenantA.client.request({
          method: 'events/poll', params: { name: 'example.created', arguments: {}, cursor: subscription.cursor },
        }, PollEventsResultSchema);
        expect(received.events).toEqual([expect.objectContaining({ eventId: expect.any(String), data: saved })]);
        expect(await rows(database.client, 'template_examples')).toContainEqual(expect.objectContaining({ ...saved, tenant_id: 'tenant-a' }));
      } finally {
        await subscription.cancel();
      }
    });

    it('delivers nothing to a subscriber authenticated in another tenant', async () => {
      const initial = await tenantB.client.request({ method: 'events/poll', params: { name: 'example.created', arguments: {} } }, PollEventsResultSchema);
      const subscription = await tenantB.events.subscribe({ name: 'example.created', arguments: {}, delivery: 'poll', cursor: initial.cursor });
      try {
        const result = await tenantA.client.callTool({ name: 'template_example_create', arguments: { title: 'Private example' } });
        expect(result.isError).not.toBe(true);
        const otherTenant = await tenantB.client.request({
          method: 'events/poll', params: { name: 'example.created', arguments: {}, cursor: subscription.cursor },
        }, PollEventsResultSchema);
        expect(otherTenant.events).toEqual([]);
        expect((await rows(database.client, 'af_events')).filter((row) => row.tenant_id === 'tenant-a')).toHaveLength(2);
      } finally {
        await subscription.cancel();
      }
    });

    it('rolls back the example row when writing its event fails', async () => {
      const client = database.client;
      const examplesBefore = await rows(client, 'template_examples');
      const eventsBefore = await rows(client, 'af_events');
      if (client.backend === 'postgres') {
        await client.pool.query(`CREATE FUNCTION reject_example_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'event insert rejected'; END $$`);
        await client.pool.query('CREATE TRIGGER reject_example_event BEFORE INSERT ON af_events FOR EACH ROW EXECUTE FUNCTION reject_example_event()');
      } else {
        client.sqlite.exec("CREATE TRIGGER reject_example_event BEFORE INSERT ON af_events BEGIN SELECT RAISE(ABORT, 'event insert rejected'); END");
      }
      try {
        const result = await tenantA.client.callTool({ name: 'template_example_create', arguments: { title: 'Must roll back' } });
        expect(result.isError).toBe(true);
        expect(await rows(client, 'template_examples')).toEqual(examplesBefore);
        expect(await rows(client, 'af_events')).toEqual(eventsBefore);
      } finally {
        if (client.backend === 'postgres') {
          await client.pool.query('DROP TRIGGER reject_example_event ON af_events');
          await client.pool.query('DROP FUNCTION reject_example_event()');
        } else {
          client.sqlite.exec('DROP TRIGGER reject_example_event');
        }
      }
    });
  });
