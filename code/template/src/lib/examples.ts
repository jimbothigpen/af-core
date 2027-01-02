/**
 * The service's example data: the MCP tool and event, and the tools and knowledge
 * of the data agent. Copy the pattern, then delete the example parts.
 *
 * Example of an MCP event (SEP-3415): `template_example_create` saves a row and
 * reports `example.created` in the same transaction, so both exist or neither.
 */

import type { AgentSkill, AgentTool } from '@agent-fabric/core/agent';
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
  handler: async (args, { tenantId }) => createExample(tenantId, (args as z.infer<typeof exampleCreateInputSchema>).title),
};

/** Saves an example and reports `example.created` in the same transaction. */
async function createExample(tenantId: string, title: string): Promise<{ id: string; title: string }> {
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
}

async function listExamples(tenantId: string): Promise<Array<{ id: string; title: string }>> {
  const db = await getDb();
  const rows = db.backend === 'postgres'
    ? (await db.pool.query(
        'SELECT id, title FROM template_examples WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50',
        [tenantId],
      )).rows
    : db.sqlite
        .prepare('SELECT id, title FROM template_examples WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 50')
        .all(tenantId);
  return rows as Array<{ id: string; title: string }>;
}

async function deleteExample(tenantId: string, id: string): Promise<{ deleted: boolean }> {
  const db = await getDb();
  const count = db.backend === 'postgres'
    ? (await db.pool.query('DELETE FROM template_examples WHERE tenant_id = $1 AND id = $2', [tenantId, id])).rowCount
    : db.sqlite.prepare('DELETE FROM template_examples WHERE tenant_id = ? AND id = ?').run(tenantId, id).changes;
  return { deleted: Boolean(count) };
}

/**
 * The data agent's tools. Each names the right it needs; a delete runs only after
 * the person who asked confirms it.
 */
export const exampleAgentTools: readonly AgentTool[] = [
  {
    name: 'template_list_examples',
    description: 'Lists the newest examples with their ids.',
    right: 'template:data:read',
    readOnly: true,
    inputSchema: z.object({}).strict(),
    execute: (_args, { tenantId }) => listExamples(tenantId),
  },
  {
    name: 'template_create_example',
    description: 'Saves a new example.',
    right: 'template:data:write',
    inputSchema: exampleCreateInputSchema,
    execute: (args, { tenantId }) => createExample(tenantId, (args as z.infer<typeof exampleCreateInputSchema>).title),
  },
  {
    name: 'template_delete_example',
    description: 'Deletes one example by its id.',
    right: 'template:data:delete',
    inputSchema: z.object({ id: z.string().uuid() }).strict(),
    execute: (args, { tenantId }) => deleteExample(tenantId, (args as { id: string }).id),
  },
];

export const exampleKnowledge: readonly AgentSkill[] = [
  {
    name: 'examples',
    description: 'What an example is and how to work with examples.',
    body: [
      '# Examples',
      '',
      'An example is a saved title. It has an id.',
      'List the examples to find an id before you delete one.',
    ].join('\n'),
  },
];

export const exampleCreatedEvent = defineMcpEvent({
  name: EXAMPLE_CREATED_EVENT,
  description: 'An example was created.',
  scopes: ['template:mcp:run'],
  payloadSchema: z.object({ id: z.string(), title: z.string() }).strict(),
  check: async (ctx, args, cursor) => toCheck<unknown, { id: string; title: string }>(await getEventLog(), { name: EXAMPLE_CREATED_EVENT })(ctx, args, cursor),
});
