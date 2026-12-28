// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  ModelRolesPanel,
  type ModelRolesApi,
  type ModelRolesLoadResult,
} from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function selectValue(select: HTMLSelectElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  descriptor?.set?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function findButton(root: ParentNode, text: string): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll('button')).find((el) => el.textContent?.trim() === text);
  if (!btn) throw new Error(`Button "${text}" not found`);
  return btn;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

const SAMPLE_LOAD: ModelRolesLoadResult = {
  definitions: [
    {
      key: 'embedder',
      name: 'Embedder',
      category: 'retrieval',
      description: 'Vector embedding model',
      defaultFailOpen: true,
      placeholder: 'local::bge-large',
    },
    {
      key: 'assistant',
      name: 'Assistant',
      category: 'chat',
      description: 'Primary chat assistant',
      defaultFailOpen: false,
      placeholder: 'openai::gpt-4o, gpt-4o-mini',
    },
    {
      key: 'writer',
      name: 'Writer',
      category: 'chat',
      description: 'Background drafting model',
      defaultFailOpen: true,
    },
  ],
  roles: {
    embedder: {
      enabled: true,
      targets: [{ providerId: 'local', modelKey: 'bge-large' }],
      failOpen: true,
      fromEnv: true,
      envVar: 'AF_WIKI_ROLE_EMBEDDER',
    },
    assistant: {
      enabled: true,
      targets: [{ providerId: 'openai', modelKey: 'gpt-4o' }, { modelKey: 'gpt-4o-mini' }],
      failOpen: false,
      source: 'saved',
    },
    writer: {
      enabled: false,
      targets: [],
      failOpen: true,
      source: 'default',
    },
  },
};

const CATEGORY_LABELS = {
  chat: 'Chat Models',
  retrieval: 'Retrieval Models',
};

function makeApi(overrides: Partial<ModelRolesApi> = {}): ModelRolesApi {
  return {
    load: vi.fn().mockResolvedValue(SAMPLE_LOAD),
    save: vi.fn().mockResolvedValue(undefined),
    test: vi.fn().mockResolvedValue({ ok: true, message: 'Connected', latencyMs: 42 }),
    ...overrides,
  };
}

describe('ModelRolesPanel', () => {
  it('groups roles by category in the order of categoryLabels and shows env values named as such', async () => {
    const api = makeApi();
    const container = mount(<ModelRolesPanel api={api} categoryLabels={CATEGORY_LABELS} />);
    await flushAsync();

    const sections = Array.from(container.querySelectorAll('section[data-component="section"]'));
    expect(sections).toHaveLength(2);
    expect(sections[0]?.querySelector('h2')?.textContent).toBe('Chat Models');
    expect(sections[1]?.querySelector('h2')?.textContent).toBe('Retrieval Models');

    const chatText = sections[0]?.textContent ?? '';
    expect(chatText).toContain('Assistant');
    expect(chatText).toContain('Writer');

    const retrievalSection = sections[1]!;
    expect(retrievalSection.textContent).toContain('Embedder');
    expect(retrievalSection.textContent).toMatch(/from environment/i);
    expect(retrievalSection.textContent).toContain('AF_WIKI_ROLE_EMBEDDER');

    const embedderInput = retrievalSection.querySelector('input[type="text"]') as HTMLInputElement;
    expect(embedderInput.value).toBe('local::bge-large');
  });

  it('save sends all roles with parsed targets and updated switches', async () => {
    const api = makeApi();
    const container = mount(<ModelRolesPanel api={api} categoryLabels={CATEGORY_LABELS} />);
    await flushAsync();

    const writerCard = container.querySelector('[data-role-key="writer"]')!;
    const writerEnableSwitch = writerCard.querySelector('button[role="switch"][name="writer.enabled"]') as HTMLButtonElement;
    const writerFailOpenSwitch = writerCard.querySelector('button[role="switch"][name="writer.failOpen"]') as HTMLButtonElement;
    const writerSelect = writerCard.querySelector('select[name="writer.model"]') as HTMLSelectElement;

    act(() => {
      writerEnableSwitch.click();
    });
    act(() => {
      writerFailOpenSwitch.click();
      selectValue(writerSelect, '__other__');
    });
    const writerOtherInput = writerCard.querySelector('input[name="writer.otherModel"]') as HTMLInputElement;
    act(() => {
      setInputValue(writerOtherInput, 'anthropic::claude-3-7-sonnet');
    });
    act(() => {
      findButton(writerCard, 'Add a fallback').click();
    });
    const writerFallbackSelect = writerCard.querySelector('select[name="writer.fallback"]') as HTMLSelectElement;
    act(() => {
      selectValue(writerFallbackSelect, '__other__');
    });
    const writerFallbackInput = writerCard.querySelector('input[name="writer.fallbackOther"]') as HTMLInputElement;
    act(() => {
      setInputValue(writerFallbackInput, 'gpt-4o-mini');
    });
    act(() => {
      findButton(writerCard, 'Add').click();
    });

    const saveBtn = findButton(container, 'Save');
    await act(async () => {
      saveBtn.click();
    });

    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.save).toHaveBeenCalledWith({
      assistant: {
        enabled: true,
        targets: [{ providerId: 'openai', modelKey: 'gpt-4o' }, { modelKey: 'gpt-4o-mini' }],
        failOpen: false,
      },
      writer: {
        enabled: true,
        targets: [{ providerId: 'anthropic', modelKey: 'claude-3-7-sonnet' }, { modelKey: 'gpt-4o-mini' }],
        failOpen: false,
      },
    }, { changed: ['writer'] });
  });

  it('shows a wrong target text error at the field and prevents save', async () => {
    const api = makeApi();
    const container = mount(<ModelRolesPanel api={api} categoryLabels={CATEGORY_LABELS} />);
    await flushAsync();

    const assistantCard = container.querySelector('[data-role-key="assistant"]')!;
    const assistantInput = assistantCard.querySelector('input[type="text"]') as HTMLInputElement;

    act(() => {
      setInputValue(assistantInput, 'openai::');
    });

    const fieldAlert = assistantCard.querySelector('[data-component="form-field"] [role="alert"]');
    expect(fieldAlert).not.toBeNull();
    expect(fieldAlert?.textContent).toBeTruthy();

    const saveBtn = findButton(container, 'Save');
    await act(async () => {
      saveBtn.click();
    });

    expect(api.save).not.toHaveBeenCalled();

    act(() => {
      setInputValue(assistantInput, 'openai::gpt-4o');
    });
    expect(assistantCard.querySelector('[data-component="form-field"] [role="alert"]')).toBeNull();
  });

  it('runs test for a role and displays the test result beside the role', async () => {
    const api = makeApi({
      test: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, message: 'Healthy', latencyMs: 37 })
        .mockResolvedValueOnce({ ok: false, message: 'Model not found' }),
    });
    const container = mount(<ModelRolesPanel api={api} categoryLabels={CATEGORY_LABELS} />);
    await flushAsync();

    const assistantCard = container.querySelector('[data-role-key="assistant"]')!;
    const assistantTestBtn = findButton(assistantCard, 'Test');

    await act(async () => {
      assistantTestBtn.click();
    });

    expect(api.test).toHaveBeenCalledWith('assistant', {
      enabled: true,
      targets: [{ providerId: 'openai', modelKey: 'gpt-4o' }, { modelKey: 'gpt-4o-mini' }],
      failOpen: false,
    });
    expect(assistantCard.textContent).toContain('Healthy');
    expect(assistantCard.textContent).toContain('37 ms');

    const writerCard = container.querySelector('[data-role-key="writer"]')!;
    const writerTestBtn = findButton(writerCard, 'Test');

    await act(async () => {
      writerTestBtn.click();
    });

    expect(writerCard.textContent).toContain('Model not found');
    expect(assistantCard.textContent).not.toContain('Model not found');
  });

  it('renders load error with retry', async () => {
    const api = makeApi({
      load: vi
        .fn()
        .mockRejectedValueOnce(new Error('Network down'))
        .mockResolvedValueOnce(SAMPLE_LOAD),
    });
    const container = mount(<ModelRolesPanel api={api} categoryLabels={CATEGORY_LABELS} />);
    await flushAsync();

    expect(container.textContent).toContain('Network down');
    const retryBtn = findButton(container, 'Retry');
    await act(async () => {
      retryBtn.click();
    });
    await flushAsync();

    expect(container.textContent).toContain('Assistant');
  });

  it('keeps api in a ref across re-renders, preserves timeoutMs, passes changed keys to save, and reloads after save', async () => {
    const loadData: ModelRolesLoadResult = {
      definitions: SAMPLE_LOAD.definitions,
      roles: {
        assistant: {
          enabled: true,
          targets: [{ providerId: 'openai', modelKey: 'gpt-4o', timeoutMs: 9000 }],
          failOpen: false,
          fromEnv: false,
          envVar: 'AF_APP_ROLE_ASSISTANT',
        },
        writer: {
          enabled: false,
          targets: [],
          failOpen: true,
          fromEnv: true,
          envVar: 'AF_APP_ROLE_WRITER',
        },
      },
    };
    const loadFn = vi.fn().mockResolvedValueOnce(loadData).mockResolvedValueOnce({
      ...loadData,
      roles: {
        ...loadData.roles,
        assistant: {
          enabled: true,
          targets: [{ providerId: 'openai', modelKey: 'gpt-4o', timeoutMs: 9000 }, { modelKey: 'claude-3' }],
          failOpen: false,
          fromEnv: false,
        },
      },
    });
    const saveFn = vi.fn(async () => {});
    const testFn = vi.fn(async () => ({ ok: true, message: 'OK' }));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ModelRolesPanel
          api={{ load: loadFn, save: saveFn, test: testFn }}
          categoryLabels={CATEGORY_LABELS}
        />,
      );
    });
    await flushAsync();
    expect(loadFn).toHaveBeenCalledTimes(1);

    // Re-render with a fresh inline api object -> must not reload
    await act(async () => {
      root.render(
        <ModelRolesPanel
          api={{ load: loadFn, save: saveFn, test: testFn }}
          categoryLabels={CATEGORY_LABELS}
        />,
      );
    });
    await flushAsync();
    expect(loadFn).toHaveBeenCalledTimes(1);

    // Off role's select stays disabled
    const writerCard = container.querySelector('[data-role-key="writer"]')!;
    const writerSelect = writerCard.querySelector('select[name="writer.model"]') as HTMLSelectElement;
    expect(writerSelect.disabled).toBe(true);

    // Edit assistant targets -> keep timeoutMs on openai::gpt-4o, add fallback claude-3, report only changed: ['assistant']
    const assistantCard = container.querySelector('[data-role-key="assistant"]')!;
    act(() => {
      findButton(assistantCard, 'Add a fallback').click();
    });
    const fallbackSelect = assistantCard.querySelector('select[name="assistant.fallback"]') as HTMLSelectElement;
    act(() => {
      selectValue(fallbackSelect, '__other__');
    });
    const fallbackInput = assistantCard.querySelector('input[name="assistant.fallbackOther"]') as HTMLInputElement;
    act(() => {
      setInputValue(fallbackInput, 'claude-3');
    });
    act(() => {
      findButton(assistantCard, 'Add').click();
    });
    const saveBtn = findButton(container, 'Save');
    await act(async () => {
      saveBtn.click();
    });
    await flushAsync();

    expect(saveFn).toHaveBeenCalledWith(
      expect.objectContaining({
        assistant: {
          enabled: true,
          targets: [{ providerId: 'openai', modelKey: 'gpt-4o', timeoutMs: 9000 }, { modelKey: 'claude-3' }],
          failOpen: false,
        },
      }),
      { changed: ['assistant'] },
    );
    expect(loadFn).toHaveBeenCalledTimes(2);
    expect(assistantCard.textContent).not.toContain('From environment');
    expect(writerCard.textContent).toContain('From environment');
  });

  it('clears stale test results on edit, ignores late results, and tracks running state per role', async () => {
    let resolveFirst!: (val: { ok: boolean; message: string }) => void;
    let resolveSecond!: (val: { ok: boolean; message: string }) => void;
    const api = makeApi({
      test: vi
        .fn()
        .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
        .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; })),
    });
    const container = mount(<ModelRolesPanel api={api} categoryLabels={CATEGORY_LABELS} />);
    await flushAsync();

    const assistantCard = container.querySelector('[data-role-key="assistant"]')!;
    const writerCard = container.querySelector('[data-role-key="writer"]')!;
    const assistantTest = findButton(assistantCard, 'Test');
    const writerTest = findButton(writerCard, 'Test');

    await act(async () => {
      assistantTest.click();
      writerTest.click();
    });
    expect(assistantTest.textContent).toContain('Testing');
    expect(writerTest.textContent).toContain('Testing');

    // Edit assistant while its test is still in flight -> drops late result
    const assistantInput = assistantCard.querySelector('input[type="text"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(assistantInput, 'openai::gpt-4o-mini');
    });

    await act(async () => {
      resolveFirst({ ok: true, message: 'Stale OK' });
      resolveSecond({ ok: true, message: 'Writer OK' });
    });
    await flushAsync();

    expect(assistantCard.textContent).not.toContain('Stale OK');
    expect(writerCard.textContent).toContain('Writer OK');
  });

  it('supports reordering (up/down), removing, and typing a custom model via "Other model ..."', async () => {
    const api = makeApi();
    const providersApi = {
      list: vi.fn().mockResolvedValue([
        {
          id: 'openai',
          type: 'openai',
          name: 'OpenAI',
          config: {},
          chatModels: [
            { key: 'gpt-4o', name: 'GPT-4o' },
            { key: 'gpt-4o-mini', name: 'GPT-4o Mini' },
          ],
        },
      ]),
    };
    const container = mount(
      <ModelRolesPanel api={api} providersApi={providersApi} categoryLabels={CATEGORY_LABELS} />,
    );
    await flushAsync();

    const assistantCard = container.querySelector('[data-role-key="assistant"]')!;
    // No separate "Targets" text field; one "Model" select and "Go on without this model if it fails" with explanation
    expect(assistantCard.textContent).not.toContain('Add fallback model');
    expect(assistantCard.textContent).toContain('Go on without this model if it fails');
    const modelSelect = assistantCard.querySelector('select[name="assistant.model"]') as HTMLSelectElement;
    expect(modelSelect).not.toBeNull();

    // Ordered list starts with [openai::gpt-4o, gpt-4o-mini]; move second item up
    const listItems = () => Array.from(assistantCard.querySelectorAll('ol li'));
    expect(listItems()).toHaveLength(2);
    const moveUpSecond = listItems()[1]!.querySelector('button[aria-label^="Move up"]') as HTMLButtonElement;
    act(() => {
      moveUpSecond.click();
    });

    // Add a fallback by typing a custom model via "Other model ..."
    const addFallbackBtn = findButton(assistantCard, 'Add a fallback');
    act(() => {
      addFallbackBtn.click();
    });
    const fallbackSelect = assistantCard.querySelector('select[name="assistant.fallback"]') as HTMLSelectElement;
    act(() => {
      selectValue(fallbackSelect, '__other__');
    });
    const fallbackInput = assistantCard.querySelector('input[name="assistant.fallbackOther"]') as HTMLInputElement;
    act(() => {
      setInputValue(fallbackInput, 'anthropic::claude-3-7-sonnet');
    });
    act(() => {
      findButton(assistantCard, 'Add').click();
    });
    expect(listItems()).toHaveLength(3);

    // Remove the middle item (openai::gpt-4o)
    const removeSecond = listItems()[1]!.querySelector('button[aria-label^="Remove"]') as HTMLButtonElement;
    act(() => {
      removeSecond.click();
    });
    expect(listItems()).toHaveLength(2);

    await act(async () => {
      findButton(container, 'Save').click();
    });

    expect(api.save).toHaveBeenCalledWith(
      expect.objectContaining({
        assistant: {
          enabled: true,
          targets: [{ modelKey: 'gpt-4o-mini' }, { providerId: 'anthropic', modelKey: 'claude-3-7-sonnet' }],
          failOpen: false,
        },
      }),
      { changed: ['assistant'] },
    );
  });
});
