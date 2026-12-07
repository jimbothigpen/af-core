import { describe, expect, it, vi } from 'vitest';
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
  type ConfigAssistantConfig,
  type ConfigAssistantEntry,
  type ConfigDiff,
} from '../../src/ui/config-assistant-panel.js';
import { BUILT_IN_SETTINGS_TAB_IDS, SettingsDialogue, defaultSettingsTabs } from '../../src/ui/settings-dialogue.js';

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

describe('SettingsDialogue config assistant wiring', () => {
  it('exposes configAssistant as a built-in tab id', () => {
    expect(BUILT_IN_SETTINGS_TAB_IDS).toContain('configAssistant');
  });

  it('defaults the config assistant tab to a live panel', () => {
    const tabs = defaultSettingsTabs();
    const tab = tabs.find((entry) => entry.id === 'configAssistant');
    expect(tab).toBeDefined();
    const html = renderToStaticMarkup(<>{tab!.content}</>);
    expect(html).toContain('data-panel="config-assistant"');
  });

  it('renders a supplied config assistant panel in the tab', () => {
    const html = renderToStaticMarkup(
      <SettingsDialogue
        open
        onClose={() => undefined}
        defaultTabId="configAssistant"
        configAssistant={<ConfigAssistantPanel config={configWith([])} title="Service Config Bot" />}
      />,
    );
    expect(html).toContain('Config Assistant');
    expect(html).toContain('Service Config Bot');
    expect(html).toContain('data-panel="config-assistant"');
  });
});