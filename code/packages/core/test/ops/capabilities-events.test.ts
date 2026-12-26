import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildCapabilitiesPayload,
  createCapabilitiesHandler,
} from '../../src/ops/index.js';
import { defineMcpEvent } from '../../src/mcp/index.js';

describe('capabilities events & mcpProtocolVersions', () => {
  it('includes normalized events and mcpProtocolVersions when provided', async () => {
    const taskCreatedEvent = defineMcpEvent({
      name: 'task.created',
      description: 'Emitted when a task is created',
      inputSchema: z.object({ projectId: z.string() }),
      payloadSchema: z.object({ id: z.string() }),
      scopes: ['tasks:read'],
      check: () => ({ events: [], cursor: '0' }),
    });

    const eventsInput = [
      taskCreatedEvent,
      { name: 'task.closed' },
    ];
    const protocolVersions = ['2025-11-25', '2025-06-18'];

    const handler = createCapabilitiesHandler({
      service: 'af-task',
      version: '0.4.0',
      env: { UI_ENABLED: 'false' },
      events: eventsInput,
      mcpProtocolVersions: protocolVersions,
    });

    // Mutate inputs after handler creation to verify defensive copying.
    protocolVersions.push('2024-11-05');

    const res = handler();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.events).toEqual([
      {
        name: 'task.created',
        description: 'Emitted when a task is created',
        scopes: ['tasks:read'],
      },
      {
        name: 'task.closed',
      },
    ]);
    expect(body.mcpProtocolVersions).toEqual(['2025-11-25', '2025-06-18']);
    expect(JSON.stringify(body)).not.toContain('check');
    expect(JSON.stringify(body)).not.toContain('payloadSchema');
  });

  it('supports events and mcpProtocolVersions in buildCapabilitiesPayload', () => {
    const payload = buildCapabilitiesPayload({
      service: 'af-msgs',
      version: '0.3.0',
      env: { UI_ENABLED: 'false' },
      events: [
        {
          name: 'message.posted',
          description: 'New message on a thread',
          scopes: ['msgs:read'],
        },
      ],
      mcpProtocolVersions: ['2025-11-25'],
    });

    expect(payload.events).toEqual([
      {
        name: 'message.posted',
        description: 'New message on a thread',
        scopes: ['msgs:read'],
      },
    ]);
    expect(payload.mcpProtocolVersions).toEqual(['2025-11-25']);
  });

  it('omits events and mcpProtocolVersions when not provided', async () => {
    const handler = createCapabilitiesHandler({
      service: 'af-wiki',
      version: '0.5.0',
      env: { UI_ENABLED: 'true' },
    });

    const res = handler();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect('events' in body).toBe(false);
    expect('mcpProtocolVersions' in body).toBe(false);
    expect(Object.keys(body)).toEqual([
      'service',
      'version',
      'runtimeFlags',
      'scopes',
      'mcpTools',
      'config',
    ]);
  });

  it('includes only the provided optional field when only one is given', async () => {
    const withEventsOnly = createCapabilitiesHandler({
      service: 'af-wiki',
      version: '0.5.0',
      events: [{ name: 'page.updated', scopes: ['wiki:read'] }],
    });
    const bodyEventsOnly = await withEventsOnly().json();
    expect(bodyEventsOnly.events).toEqual([{ name: 'page.updated', scopes: ['wiki:read'] }]);
    expect('mcpProtocolVersions' in bodyEventsOnly).toBe(false);

    const withVersionsOnly = createCapabilitiesHandler({
      service: 'af-wiki',
      version: '0.5.0',
      mcpProtocolVersions: ['2025-11-25'],
    });
    const bodyVersionsOnly = await withVersionsOnly().json();
    expect(bodyVersionsOnly.mcpProtocolVersions).toEqual(['2025-11-25']);
    expect('events' in bodyVersionsOnly).toBe(false);
  });

  it('keeps the reply without events or mcpProtocolVersions unchanged', async () => {
    const env: NodeJS.ProcessEnv = {
      UI_ENABLED: 'true',
      OIDC_ENABLED: 'false',
      MCP_ENABLED: 'true',
    };
    const options = {
      service: 'af-test',
      version: '1.0.0',
      env,
      scopes: ['items:read'],
      mcpTools: [{ name: 'list_items', description: 'List items', scopes: ['items:read'] }],
    };

    const expected = {
      service: 'af-test',
      version: '1.0.0',
      runtimeFlags: {
        uiEnabled: true,
        oidcEnabled: false,
        mcpEnabled: true,
      },
      scopes: ['items:read'],
      mcpTools: [
        {
          name: 'list_items',
          description: 'List items',
          scopes: ['items:read'],
        },
      ],
      config: {
        schema: { type: 'object', properties: {} },
        uiHints: {},
      },
    };

    expect(buildCapabilitiesPayload(options)).toEqual(expected);
    const res = createCapabilitiesHandler(options)();
    await expect(res.json()).resolves.toEqual(expected);
  });
});
