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
    const writerInput = writerCard.querySelector('input[type="text"]') as HTMLInputElement;

    act(() => {
      writerEnableSwitch.click();
    });
    act(() => {
      writerFailOpenSwitch.click();
      setInputValue(writerInput, 'anthropic::claude-3-7-sonnet, gpt-4o-mini');
    });

    const saveBtn = findButton(container, 'Save');
    await act(async () => {
      saveBtn.click();
    });

    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.save).toHaveBeenCalledWith({
      embedder: {
        enabled: true,
        targets: [{ providerId: 'local', modelKey: 'bge-large' }],
        failOpen: true,
      },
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
    });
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
});
