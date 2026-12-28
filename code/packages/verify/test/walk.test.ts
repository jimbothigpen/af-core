import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import { WALK_STEPS, formatWalkResults, runWalkSteps, startFakeServer, walkCheck, type WalkStep } from '../src/walk.js';

const run = { cwd: '.', timeoutMs: 5_000, verbose: false };

function step(id: string, writes: boolean, fn: () => void = () => {}): WalkStep<unknown> {
  return { id, title: `step ${id}`, writes, run: async () => fn() };
}

describe('walk arguments', () => {
  it('knows --only walk with --local and --write', () => {
    const { options, errors } = parseArgs(['--only', 'walk', '--local', '--write', 'template']);
    expect(errors).toEqual([]);
    expect(options).toMatchObject({ localBuild: true, write: true, dir: 'template' });
  });

  it('refuses a walk with neither --url nor --local', async () => {
    const result = await walkCheck({ dir: '.' })(run);
    expect(result).toMatchObject({ name: 'walk', ok: false });
    expect(result.detail).toContain('--url');
  });
});

describe('walk steps', () => {
  it('are the steps of the brief, in order', () => {
    expect(WALK_STEPS.map((s) => s.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '8a', '9', '10', '11']);
    expect(WALK_STEPS.filter((s) => !s.writes).map((s) => s.id)).toEqual(['9', '10', '11']);
  });

  it('name what is missing and go on with the next', async () => {
    const results = await runWalkSteps([
      step('1', true, () => { throw new Error('no Sign out button'); }),
      step('2', true),
    ], {}, { write: true });
    expect(results).toEqual([
      { id: '1', title: 'step 1', status: 'missing', detail: 'no Sign out button' },
      { id: '2', title: 'step 2', status: 'passed' },
    ]);
    expect(formatWalkResults(results)).toContain('✗ 1 step 1: no Sign out button');
  });

  it('leave a live service alone without --write', async () => {
    let wrote = false;
    const results = await runWalkSteps([step('1', true, () => { wrote = true; }), step('11', false)], {}, { write: false });
    expect(wrote).toBe(false);
    expect(results.map((r) => r.status)).toEqual(['skipped', 'passed']);
  });
});

describe('walk fake server', () => {
  it('answers models, chat, embeddings and MCP on a local port, and proposes the asked setting', async () => {
    const fake = await startFakeServer();
    try {
      const post = async (path: string, body: unknown) =>
        (await fetch(`${fake.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
      const models = await (await fetch(`${fake.url}/v1/models`)).json() as { data: { id: string }[] };
      expect(models.data.length).toBeGreaterThan(0);
      const embedded = await (await post('/v1/embeddings', { model: 'm', input: ['ping'] })).json() as { data: { embedding: number[] }[] };
      expect(embedded.data[0]!.embedding.length).toBeGreaterThan(0);
      const chat = await (await post('/v1/chat/completions', {
        model: 'm',
        tools: [{ type: 'function', function: { name: 'propose_config_diff' } }],
        messages: [{ role: 'user', content: 'Set agent.decisions.retentionDays to 33' }],
      })).json() as { choices: { message: { tool_calls?: { function: { arguments: string } }[] } }[] };
      expect(JSON.parse(chat.choices[0]!.message.tool_calls![0]!.function.arguments)).toMatchObject({
        diffs: [{ key: 'agent.decisions.retentionDays', after: '33' }],
      });
      const tools = await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json() as { result: { tools: unknown[] } };
      expect(tools.result.tools).toHaveLength(1);
    } finally {
      await fake.close();
    }
  });
});
