import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createAgentRunner } from '../../src/agent/runner.js';
import type { AgentAuditSummary, AgentTool } from '../../src/agent/types.js';
import { FakeChatModel, completion } from '../ai/fakes.js';

function tenantTool(seen: string[]): AgentTool {
  return {
    name: 'whoami',
    description: 'Records the tenant from the tool context',
    inputSchema: z.object({}).strict(),
    execute: (_args, context) => {
      seen.push(context.tenantId);
      return { tenantId: context.tenantId };
    },
  };
}

describe('agent tenant propagation', () => {
  it('passes the configured tenant into tool contexts and the audit summary', async () => {
    const seen: string[] = [];
    const audits: AgentAuditSummary[] = [];
    const model = new FakeChatModel('fake-model');
    model.push(
      completion({ content: '', toolCalls: [{ id: 'c1', name: 'whoami', arguments: '{}' }] }),
      completion({ content: 'done' }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      tenantId: 'acme',
      resolveModel: () => model,
      tools: [tenantTool(seen)],
      onAudit: (summary) => audits.push(summary),
    });

    const result = await runner.run('go');
    expect(seen).toEqual(['acme']);
    expect(result.audit.tenantId).toBe('acme');
    expect(audits[0]?.tenantId).toBe('acme');
  });

  it('defaults the tenant to "default" when unset', async () => {
    const seen: string[] = [];
    const model = new FakeChatModel('fake-model');
    model.push(
      completion({ content: '', toolCalls: [{ id: 'c1', name: 'whoami', arguments: '{}' }] }),
      completion({ content: 'done' }),
    );
    const runner = createAgentRunner({
      modelRole: 'assistant',
      resolveModel: () => model,
      tools: [tenantTool(seen)],
    });

    const result = await runner.run('go');
    expect(seen).toEqual(['default']);
    expect(result.audit.tenantId).toBe('default');
  });

  it('normalizes a blank tenant id to "default"', async () => {
    const model = new FakeChatModel('fake-model');
    model.push(completion({ content: 'done' }));
    const runner = createAgentRunner({ modelRole: 'assistant', tenantId: '   ', resolveModel: () => model });
    const result = await runner.run('go');
    expect(result.audit.tenantId).toBe('default');
  });
});