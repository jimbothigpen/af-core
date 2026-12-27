import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { generateWebhookSecret } from '@modelcontextprotocol/client/ext/events';
import { createDbClient } from '../../src/db/client.js';
import { coreMigrations, runAdvisoryMigrations } from '../../src/db/migrate.js';
import { createMcpHandler, createSqlWebhookSubscriptionStore, defineMcpEvent } from '../../src/mcp/index.js';
import { createSqlSecretStore } from '../../src/secrets/sql.js';

// In a file of its own: simulated time would also drive the handlers that other tests leave behind.
afterEach(() => void vi.useRealTimers());

it('goes on with later webhook takeover rounds when one permission check never answers', async () => {
  const db = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
  await runAdvisoryMigrations(db, { migrations: coreMigrations });
  const secrets = createSqlSecretStore(db, { key: randomBytes(32).toString('base64') });
  const store = createSqlWebhookSubscriptionStore({ client: db, secrets });
  const now = Date.now();
  await store.put({
    id: 'sub_hangs',
    principal: 'tenant-a:alice',
    name: 'order.created',
    arguments: {},
    url: 'https://receiver.example.test/hook',
    secret: generateWebhookSecret(),
    expiresAt: now + 3_600_000,
    createdAt: now,
    keyId: 'sub_hangs',
  } as never);

  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
  const asked: Array<string | undefined> = [];
  createMcpHandler({
    name: 'webhooks-hang',
    version: '1.0.0',
    logger: { error: () => undefined } as never,
    authenticate: () => null,
    tools: [],
    eventOptions: {
      webhooks: {
        store,
        ttlMs: 400_000,
        isStillAllowed: ({ keyId }) => {
          asked.push(keyId);
          return new Promise<boolean>(() => undefined);
        },
      },
    },
    events: [
      defineMcpEvent({
        name: 'order.created',
        description: 'Order created',
        inputSchema: z.object({}).strict(),
        payloadSchema: z.object({}).strict(),
        check: () => ({ events: [], cursor: '0' }),
      }),
    ],
  });
  await vi.advanceTimersByTimeAsync(300);
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.advanceTimersByTimeAsync(100_000);
  await vi.waitFor(() => expect(asked).toHaveLength(2));
});
