// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentEvent } from '../../src/agent/types.js';
import {
  CONFIG_DIFF_TOOL,
  CONFIG_ESCALATION_TOOL,
  ConfigAssistantPanel,
  applyConfigDiffs,
  buildConfigAssistantSystemPrompt,
  extractConfigProposal,
  extractFeatureEscalation,
  validateConfigProposal,
  type ConfigAssistantConfig,
  type ConfigAssistantEntry,
  type ConfigAssistantRunner,
  type ConfigAssistantSchemaEntry,
  type ConfigDiff,
} from '../../src/ui/config-assistant-panel.js';
import { ConfigConflictError } from '../../src/config/index.js';

function configWith(entries: ConfigAssistantEntry[]): ConfigAssistantConfig & {
  set: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
} {
  return {
    toPublicEntries: () => entries,
    set: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  };
}

describe('buildConfigAssistantSystemPrompt', () => {
  it('includes redacted settings and the schema', () => {
    const prompt = buildConfigAssistantSystemPrompt(
      [
        { key: 'search.limit', value: '10', isSecret: false },
        { key: 'openai.apiKey', value: '********', isSecret: true },
      ],
      [{ key: 'search.limit', type: 'number', description: 'Max results' }],
    );
    expect(prompt).toContain('search.limit = 10');
    expect(prompt).toContain('openai.apiKey = ********');
    expect(prompt).toContain('search.limit: number');
    expect(prompt).toContain('Max results');
    expect(prompt).toContain(CONFIG_DIFF_TOOL);
    expect(prompt).toContain(CONFIG_ESCALATION_TOOL);
  });

  it('handles an empty config and schema', () => {
    const prompt = buildConfigAssistantSystemPrompt([], []);
    expect(prompt).toContain('(none)');
    expect(prompt).toContain('(no schema supplied)');
  });
});

describe('extractConfigProposal', () => {
  it('parses a propose_config_diff tool call', () => {
    const event: AgentEvent = {
      type: 'tool_call',
      id: 'c1',
      name: CONFIG_DIFF_TOOL,
      arguments: { summary: 'Raise limit', diffs: [{ key: 'search.limit', before: '10', after: '25' }] },
    };
    const proposal = extractConfigProposal(event);
    expect(proposal?.summary).toBe('Raise limit');
    expect(proposal?.diffs).toEqual([{ key: 'search.limit', before: '10', after: '25', action: 'set' }]);
  });

  it('parses JSON-string arguments and marks secret/delete diffs', () => {
    const event: AgentEvent = {
      type: 'tool_call',
      id: 'c1',
      name: CONFIG_DIFF_TOOL,
      arguments: JSON.stringify({
        diffs: [
          { key: 'openai.apiKey', after: 'sk-new', secret: true },
          { key: 'legacy.flag', action: 'delete' },
        ],
      }),
    };
    const proposal = extractConfigProposal(event);
    expect(proposal?.diffs[0]).toMatchObject({ key: 'openai.apiKey', secret: true, action: 'set' });
    expect(proposal?.diffs[1]).toMatchObject({ key: 'legacy.flag', action: 'delete' });
  });

  it('ignores other tools and malformed payloads', () => {
    expect(
      extractConfigProposal({ type: 'tool_call', id: 'c', name: 'other', arguments: { diffs: [] } }),
    ).toBeNull();
    expect(
      extractConfigProposal({ type: 'tool_call', id: 'c', name: CONFIG_DIFF_TOOL, arguments: { diffs: [] } }),
    ).toBeNull();
    expect(
      extractConfigProposal({ type: 'tool_call', id: 'c', name: CONFIG_DIFF_TOOL, arguments: 'not json' }),
    ).toBeNull();
    expect(extractConfigProposal({ type: 'status', status: 'thinking' })).toBeNull();
  });
});

describe('extractFeatureEscalation', () => {
  it('parses a request_feature tool call', () => {
    const event: AgentEvent = {
      type: 'tool_call',
      id: 'c2',
      name: CONFIG_ESCALATION_TOOL,
      arguments: { title: 'Add CSV export', summary: 'Needs a new endpoint', details: { area: 'export' } },
    };
    const request = extractFeatureEscalation(event);
    expect(request).toMatchObject({ title: 'Add CSV export', summary: 'Needs a new endpoint' });
    expect(request?.details).toEqual({ area: 'export' });
  });

  it('rejects incomplete requests', () => {
    expect(
      extractFeatureEscalation({ type: 'tool_call', id: 'c', name: CONFIG_ESCALATION_TOOL, arguments: { title: 'x' } }),
    ).toBeNull();
  });
});

describe('applyConfigDiffs', () => {
  it('applies set/delete through the config store', async () => {
    const config = configWith([]);
    const diffs: ConfigDiff[] = [
      { key: 'a', before: null, after: '1', action: 'set' },
      { key: 'b', before: 'x', after: '', action: 'delete' },
    ];
    const applied = await applyConfigDiffs(config, diffs);
    expect(applied).toHaveLength(2);
    expect(config.set).toHaveBeenCalledWith('a', '1', { secret: false });
    expect(config.delete).toHaveBeenCalledWith('b');
  });

  it('passes the secret flag through', async () => {
    const config = configWith([]);
    await applyConfigDiffs(config, [{ key: 'k', before: null, after: 'v', action: 'set', secret: true }]);
    expect(config.set).toHaveBeenCalledWith('k', 'v', { secret: true });
  });

  it('prefers a custom applier', async () => {
    const config = configWith([]);
    const applyDiff = vi.fn(async () => undefined);
    await applyConfigDiffs(config, [{ key: 'k', before: null, after: 'v', action: 'set' }], applyDiff);
    expect(applyDiff).toHaveBeenCalledTimes(1);
    expect(config.set).not.toHaveBeenCalled();
  });

  it('throws when the store cannot set or delete', async () => {
    const readOnly: ConfigAssistantConfig = { toPublicEntries: () => [] };
    await expect(applyConfigDiffs(readOnly, [{ key: 'k', before: null, after: 'v', action: 'set' }])).rejects.toThrow(
      /cannot set/,
    );
    await expect(applyConfigDiffs(readOnly, [{ key: 'k', before: 'v', after: '', action: 'delete' }])).rejects.toThrow(
      /cannot delete/,
    );
  });
});

describe('ConfigAssistantPanel (static render)', () => {
  it('renders the prompt, settings summary, and disabled send button', () => {
    const html = renderToStaticMarkup(
      <ConfigAssistantPanel
        config={configWith([
          { key: 'search.limit', value: '10', isSecret: false },
          { key: 'api.key', value: '********', isSecret: true },
        ])}
      />,
    );
    expect(html).toContain('data-panel="config-assistant"');
    expect(html).toContain('Config Assistant');
    expect(html).toContain('Describe a settings change');
    expect(html).toContain('Current settings (2)');
    expect(html).toContain('search.limit');
    expect(html).toContain('********');
    expect(html).toContain('aria-label="Settings request"');
    expect(html).toContain('disabled');
  });

  it('shows a locked badge when the config is locked', () => {
    const html = renderToStaticMarkup(
      <ConfigAssistantPanel config={{ toPublicEntries: () => [], isLocked: true }} title="Settings Bot" />,
    );
    expect(html).toContain('Settings Bot');
    expect(html).toContain('Locked');
  });

  it('omits the settings summary when there are no entries', () => {
    const html = renderToStaticMarkup(<ConfigAssistantPanel config={configWith([])} />);
    expect(html).not.toContain('Current settings');
  });
});

describe('ConfigAssistantPanel safety and validation (core-507)', () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      act(() => root.unmount());
    }
    while (containers.length > 0) {
      containers.pop()!.remove();
    }
  });

  function mountPanel(props: Parameters<typeof ConfigAssistantPanel>[0]): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(<ConfigAssistantPanel {...props} />);
    });
    return container;
  }

  async function submitPrompt(container: HTMLElement, text: string): Promise<void> {
    const textarea = container.querySelector('textarea[aria-label="Settings request"]') as HTMLTextAreaElement;
    const form = textarea.closest('form')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  function runnerWithEvents(events: AgentEvent[]): {
    runner: ConfigAssistantRunner;
    inputs: string[];
  } {
    const inputs: string[] = [];
    return {
      inputs,
      runner: {
        async *stream(input: string) {
          inputs.push(input);
          for (const event of events) {
            yield event;
          }
        },
      },
    };
  }

  const schema: ConfigAssistantSchemaEntry[] = [
    { key: 'search.limit', type: 'number', description: 'Max search results' },
    { key: 'feature.enabled', type: 'boolean' },
    { key: 'log.level', type: 'enum', enumValues: ['info', 'warn', 'error'] },
    { key: 'openai.apiKey', type: 'secret' },
  ];

  it('refuses unknown keys and does not apply them', async () => {
    const config = configWith([{ key: 'search.limit', value: '10', isSecret: false }]);
    const { runner } = runnerWithEvents([
      {
        type: 'tool_call',
        id: 't1',
        name: CONFIG_DIFF_TOOL,
        arguments: {
          diffs: [{ key: 'unknown.setting', before: null, after: 'abc' }],
        },
      },
    ]);

    const container = mountPanel({ config, runner, schema });
    await submitPrompt(container, 'Set unknown setting');

    const refusedList = container.querySelector('[data-refused-diffs]');
    expect(refusedList).not.toBeNull();
    expect(refusedList?.textContent).toContain('unknown.setting');
    expect(refusedList?.textContent?.toLowerCase()).toContain('refused');

    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Apply');
    expect(applyBtn?.disabled).toBe(true);
    expect(config.set).not.toHaveBeenCalled();
  });

  it('refuses wrong types in proposal validation and panel UI', async () => {
    const proposal = {
      diffs: [
        { key: 'search.limit', before: '10', after: 'not-a-number', action: 'set' as const },
        { key: 'feature.enabled', before: 'false', after: 'maybe', action: 'set' as const },
        { key: 'log.level', before: 'info', after: 'verbose', action: 'set' as const },
      ],
    };
    const validated = validateConfigProposal(proposal, schema);
    expect(validated.accepted).toHaveLength(0);
    expect(validated.refused).toHaveLength(3);

    const config = configWith([{ key: 'search.limit', value: '10', isSecret: false }]);
    const { runner } = runnerWithEvents([
      {
        type: 'tool_call',
        id: 't2',
        name: CONFIG_DIFF_TOOL,
        arguments: {
          diffs: [{ key: 'search.limit', before: '10', after: 'not-a-number' }],
        },
      },
    ]);

    const container = mountPanel({ config, runner, schema });
    await submitPrompt(container, 'Set search limit to not-a-number');

    const refusedList = container.querySelector('[data-refused-diffs]');
    expect(refusedList?.textContent).toContain('search.limit');
    expect(refusedList?.textContent?.toLowerCase()).toContain('refused');
    expect(config.set).not.toHaveBeenCalled();
  });

  it('derives the secret flag from the schema definition rather than the model proposal', async () => {
    const config = configWith([]);
    const { runner } = runnerWithEvents([
      {
        type: 'tool_call',
        id: 't3',
        name: CONFIG_DIFF_TOOL,
        arguments: {
          diffs: [
            // Model omits secret: true for a secret key, and sets secret: true for a non-secret key
            { key: 'openai.apiKey', before: null, after: 'sk-secret-value', secret: false },
            { key: 'search.limit', before: '10', after: '25', secret: true },
          ],
        },
      },
    ]);

    const container = mountPanel({ config, runner, schema });
    await submitPrompt(container, 'Update key and limit');

    // Secret value should not be displayed in plain text in the confirmation dialog
    expect(container.textContent).not.toContain('sk-secret-value');

    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Apply')!;
    expect(applyBtn.disabled).toBe(false);

    await act(async () => {
      applyBtn.click();
    });

    expect(config.set).toHaveBeenCalledWith('openai.apiKey', 'sk-secret-value', { secret: true });
    expect(config.set).toHaveBeenCalledWith('search.limit', '25', { secret: false });
  });

  it('sends current settings without secret values to the runner', async () => {
    const config = configWith([
      { key: 'search.limit', value: '10', isSecret: false },
      { key: 'openai.apiKey', value: 'super-secret-leak', isSecret: true },
    ]);
    const { runner, inputs } = runnerWithEvents([{ type: 'text_delta', text: 'OK' }]);

    const container = mountPanel({ config, runner, schema });
    await submitPrompt(container, 'What is the current limit?');

    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('search.limit = 10');
    expect(inputs[0]).toContain('openai.apiKey = ********');
    expect(inputs[0]).not.toContain('super-secret-leak');
    expect(inputs[0]).toContain('What is the current limit?');
  });

  it('uses setIfUnchanged and surfaces 409 conflict errors cleanly', async () => {
    const setIfUnchanged = vi.fn(async () => {
      throw new ConfigConflictError('search.limit');
    });
    const config: ConfigAssistantConfig = {
      toPublicEntries: () => [{ key: 'search.limit', value: '10', isSecret: false }],
      setIfUnchanged,
    };
    const { runner } = runnerWithEvents([
      {
        type: 'tool_call',
        id: 't4',
        name: CONFIG_DIFF_TOOL,
        arguments: {
          diffs: [{ key: 'search.limit', before: '10', after: '25' }],
        },
      },
    ]);

    const container = mountPanel({ config, runner, schema });
    await submitPrompt(container, 'Raise limit to 25');

    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Apply')!;
    await act(async () => {
      applyBtn.click();
    });

    expect(setIfUnchanged).toHaveBeenCalledWith('search.limit', '10', '25', { secret: false });
    expect(container.textContent).toContain('409');
  });

  it.each([false, true])('refuses deletion after a proposed value changes (secret: %s)', async (isSecret) => {
    const key = isSecret ? 'openai.apiKey' : 'search.limit';
    let currentEntries = [
      { key, value: isSecret ? '********' : '10', isSecret, updatedAt: '2026-01-01T00:00:00.000Z' },
    ];
    const config = {
      toPublicEntries: () => currentEntries,
      setIfUnchanged: vi.fn(async () => undefined),
      delete: vi.fn(async () => { currentEntries = []; }),
    };
    const { runner } = runnerWithEvents([
      {
        type: 'tool_call',
        id: 't-delete',
        name: CONFIG_DIFF_TOOL,
        arguments: { diffs: [{ key, action: 'delete' }] },
      },
    ]);
    const container = mountPanel({ config, runner, schema });
    await submitPrompt(container, 'Delete the setting');
    currentEntries = [
      { key, value: isSecret ? '********' : '25', isSecret, updatedAt: '2026-01-02T00:00:00.000Z' },
    ];

    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Apply')!;
    await act(async () => {
      applyBtn.click();
    });

    expect(config.delete).not.toHaveBeenCalled();
    expect(config.toPublicEntries()).toHaveLength(1);
    expect(config.setIfUnchanged).not.toHaveBeenCalled();
    expect(container.textContent).toContain(`409 Conflict: setting "${key}" changed since proposal`);
  });

  it('deletes a proposed value that has not changed', async () => {
    const config = {
      ...configWith([{ key: 'search.limit', value: '10', isSecret: false }]),
      setIfUnchanged: vi.fn(async () => undefined),
    };
    const diffs: ConfigDiff[] = [{ key: 'search.limit', before: '10', after: '', action: 'delete' }];

    await expect(applyConfigDiffs(config, diffs)).resolves.toEqual(diffs);
    expect(config.delete).toHaveBeenCalledWith('search.limit');
    expect(config.setIfUnchanged).not.toHaveBeenCalled();
  });

  it('does not show the hand-over button when onEscalate is not provided, and shows it with a handler', async () => {
    const escalationEvent: AgentEvent = {
      type: 'tool_call',
      id: 't5',
      name: CONFIG_ESCALATION_TOOL,
      arguments: { title: 'Add CSV export', summary: 'Needs endpoint' },
    };

    const config = configWith([]);
    const noHandlerRunner = runnerWithEvents([escalationEvent]).runner;
    const noHandlerContainer = mountPanel({ config, runner: noHandlerRunner, schema });
    await submitPrompt(noHandlerContainer, 'Add CSV export');

    const noHandlerBtn = Array.from(noHandlerContainer.querySelectorAll('button')).find(
      (b) => b.textContent === 'Submit request',
    );
    expect(noHandlerBtn).toBeUndefined();
    expect(noHandlerContainer.textContent).not.toContain('Feature request submitted');

    const onEscalate = vi.fn(async () => undefined);
    const withHandlerRunner = runnerWithEvents([escalationEvent]).runner;
    const withHandlerContainer = mountPanel({ config, runner: withHandlerRunner, schema, onEscalate });
    await submitPrompt(withHandlerContainer, 'Add CSV export');

    const withHandlerBtn = Array.from(withHandlerContainer.querySelectorAll('button')).find(
      (b) => b.textContent === 'Submit request',
    );
    expect(withHandlerBtn).toBeDefined();

    await act(async () => {
      withHandlerBtn!.click();
    });
    expect(onEscalate).toHaveBeenCalledTimes(1);
  });

  it('uses snapshot entries for before (and updatedAt for secrets), validates choice, and keeps unapplied diffs on mid-apply conflict', async () => {
    const choiceSchema: ConfigAssistantSchemaEntry[] = [
      { key: 'mode', type: 'choice', options: ['fast', 'accurate'] },
      { key: 'apiKey', type: 'secret', secret: true },
    ];
    const setIfUnchanged = vi.fn(async (key: string) => {
      if (key === 'apiKey') {
        throw new ConfigConflictError('apiKey');
      }
    });
    let currentEntries = [
      { key: 'mode', value: 'fast', isSecret: false, updatedAt: '2026-01-01T00:00:00.000Z' },
      { key: 'apiKey', value: '********', isSecret: true, updatedAt: '2026-01-01T00:00:00.000Z' },
    ];
    const config: ConfigAssistantConfig = {
      toPublicEntries: () => currentEntries,
      setIfUnchanged,
    };
    const { runner } = runnerWithEvents([
      {
        type: 'tool_call',
        id: 't-choice',
        name: CONFIG_DIFF_TOOL,
        arguments: {
          diffs: [
            { key: 'mode', before: 'wrong-model-before', after: 'accurate' },
            { key: 'apiKey', before: '********', after: 'sk-new' },
          ],
        },
      },
    ]);

    const container = mountPanel({ config, runner, schema: choiceSchema });
    await submitPrompt(container, 'Switch to accurate and update key');

    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Apply')!;
    await act(async () => {
      applyBtn.click();
    });

    expect(setIfUnchanged).toHaveBeenNthCalledWith(1, 'mode', 'fast', 'accurate', { secret: false });
    expect(setIfUnchanged).toHaveBeenNthCalledWith(
      2,
      'apiKey',
      '2026-01-01T00:00:00.000Z',
      'sk-new',
      { secret: true },
    );
    expect(container.textContent).toContain('Applied mode');
    expect(container.textContent).not.toContain('fast → accurate');
    expect(container.textContent).toContain('apiKey');
  });

  it('announces errors with role="alert" and applied results with role="status"', async () => {
    const errorConfig = configWith([]);
    const errorRunner = runnerWithEvents([{ type: 'error', error: 'Model timeout', finishReason: 'error' }]).runner;
    const errorContainer = mountPanel({ config: errorConfig, runner: errorRunner, schema });
    await submitPrompt(errorContainer, 'Increase limit');

    const alert = errorContainer.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Model timeout');

    const okConfig = configWith([{ key: 'search.limit', value: '10', isSecret: false }]);
    const okRunner = runnerWithEvents([
      {
        type: 'tool_call',
        id: 't-ok',
        name: CONFIG_DIFF_TOOL,
        arguments: { diffs: [{ key: 'search.limit', before: '10', after: '25' }] },
      },
    ]).runner;
    const okContainer = mountPanel({ config: okConfig, runner: okRunner, schema });
    await submitPrompt(okContainer, 'Raise limit to 25');

    const applyBtn = Array.from(okContainer.querySelectorAll('button')).find((b) => b.textContent === 'Apply')!;
    await act(async () => {
      applyBtn.click();
    });

    const status = okContainer.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toContain('Applied 1 change.');
  });
});