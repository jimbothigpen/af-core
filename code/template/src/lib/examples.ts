/**
 * Example of an MCP event (SEP-3415): `template_example_create` saves a row and
 * reports `example.created` in the same transaction, so both exist or neither.
 * Copy this pattern, then delete the example table, tool and event.
 */

import { createEventLog, toCheck, withTransaction, type EventLog, type Migration } from '@agent-fabric/core/db';
import { defineMcpEvent, type McpToolDefinition } from '@agent-fabric/core/mcp';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { EXAMPLE_CREATE_TOOL_NAME, EXAMPLE_CREATED_EVENT, exampleCreateInputSchema } from './capabilities';
import { getDb, log } from './server';

export const exampleMigrations: Migration[] = [
  {
    id: 'template_0001_examples',
    pg: [
      `CREATE TABLE IF NOT EXISTS template_examples (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id text NOT NULL DEFAULT 'default',
        title text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS template_examples (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        title text NOT NULL,
        created_at integer NOT NULL DEFAULT (unixepoch() * 1000)
      )`,
    ],
  },
];

let eventLogPromise: Promise<EventLog> | undefined;

function getEventLog(): Promise<EventLog> {
  eventLogPromise ??= getDb()
    .then((client) => createEventLog({
      client,
      onError: (error) => log.error('event log prune failed', { error }),
    }))
    .catch((error) => {
      eventLogPromise = undefined;
      throw error;
    });
  return eventLogPromise;
}

export const exampleCreateTool: McpToolDefinition = {
  name: EXAMPLE_CREATE_TOOL_NAME,
  description: 'Saves an example and reports the event example.created.',
  inputSchema: exampleCreateInputSchema,
  scopes: ['template:mcp:run'],
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  handler: async (args, { tenantId }) => {
    const { title } = args as z.infer<typeof exampleCreateInputSchema>;
    const id = randomUUID();
    const eventLog = await getEventLog();
    await withTransaction(await getDb(), async (tx) => {
      if (tx.backend === 'postgres') {
        await tx.client.query('INSERT INTO template_examples (id, tenant_id, title) VALUES ($1, $2, $3)', [id, tenantId, title]);
      } else {
        tx.sqlite.prepare('INSERT INTO template_examples (id, tenant_id, title) VALUES (?, ?, ?)').run(id, tenantId, title);
      }
      // Last statement of the transaction: append() holds a lock until commit.
      await eventLog.append({ tenantId, name: EXAMPLE_CREATED_EVENT, data: { id, title } }, { tx });
    });
    return { id, title };
  },
};

export const exampleCreatedEvent = defineMcpEvent({
  name: EXAMPLE_CREATED_EVENT,
  description: 'An example was created.',
  scopes: ['template:mcp:run'],
  payloadSchema: z.object({ id: z.string(), title: z.string() }).strict(),
  check: async (ctx, args, cursor) => toCheck<unknown, { id: string; title: string }>(await getEventLog(), { name: EXAMPLE_CREATED_EVENT })(ctx, args, cursor),
});
