import { describe, expect, it, vi } from 'vitest';
import {
  AllTargetsFailedError,
  defineRoleCatalogue,
  formatTargets,
  parseTargets,
  type ChatModel,
  type ChatRequest,
  type RoleCatalogueEntry,
  type RoleSlot,
  type RoleSlotTarget,
} from '../../src/ai/index.js';
import { ConfigManager } from '../../src/config/manager.js';

function makeFakeModel(name: string, opts: { failWith?: Error; reply?: string } = {}): ChatModel & {
  calls: ChatRequest[];
} {
  const calls: ChatRequest[] = [];
  return {
    model: name,
    calls,
    async complete(request: ChatRequest) {
      calls.push(request);
      if (opts.failWith) throw opts.failWith;
      return {
        model: name,
        content: opts.reply ?? `reply:${name}`,
        toolCalls: [],
        finishReason: 'stop',
      };
    },
  };
}

const SAMPLE_CATALOGUE: readonly RoleCatalogueEntry<'assistant' | 'writer' | 'ocr'>[] = [
  {
    key: 'assistant',
    name: 'Assistant',
    category: 'chat',
    description: 'Primary chat assistant',
    defaultFailOpen: true,
    placeholder: 'primary::llama-3.3-70b, gpt-4o-mini',
  },
  {
    key: 'writer',
    name: 'Writer',
    category: 'writing',
    description: 'Long-form writer',
    defaultFailOpen: false,
    placeholder: 'gpt-4o',
  },
  {
    key: 'ocr',
    name: 'OCR',
    category: 'vision',
    description: 'Document OCR',
    defaultFailOpen: true,
    placeholder: 'vision::qwen-vl',
  },
];

describe('parseTargets and formatTargets', () => {
  it('parses provider-qualified and unqualified targets in order', () => {
    const parsed = parseTargets(' primary::model-a , model-b , backup::model-c ');
    expect(parsed).toEqual([
      { providerId: 'primary', modelKey: 'model-a' },
      { modelKey: 'model-b' },
      { providerId: 'backup', modelKey: 'model-c' },
    ]);
    expect(formatTargets(parsed)).toBe('primary::model-a, model-b, backup::model-c');
  });

  it('undoes each other across round-trips and handles empty input', () => {
    expect(parseTargets('')).toEqual([]);
    expect(parseTargets('   ')).toEqual([]);
    expect(formatTargets([])).toBe('');

    const targets: RoleSlotTarget[] = [
      { providerId: 'vllm', modelKey: 'qwen-32b', timeoutMs: 12000 },
      { modelKey: 'gpt-4o-mini' },
    ];
    const formatted = formatTargets(targets);
    expect(formatted).toBe('vllm::qwen-32b, gpt-4o-mini');
    expect(parseTargets(formatted)).toEqual([
      { providerId: 'vllm', modelKey: 'qwen-32b' },
      { modelKey: 'gpt-4o-mini' },
    ]);
  });
});

describe('defineRoleCatalogue', () => {
  it('derives AF_<SERVICE>_ROLE_<ROLE> env var names and exposes definitions', () => {
    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, { env: {} });
    expect(catalogue.service).toBe('af-rsch');
    expect(catalogue.envVar('assistant')).toBe('AF_RSCH_ROLE_ASSISTANT');
    expect(catalogue.envVar('writer')).toBe('AF_RSCH_ROLE_WRITER');
    expect(catalogue.getDefinition('ocr').category).toBe('vision');
  });

  it('prefers a saved slot from the settings manager over the environment', async () => {
    const settings = new ConfigManager({ env: {} });
    await settings.set(
      'ai.roles.assistant',
      JSON.stringify({
        enabled: true,
        targets: [{ providerId: 'saved-provider', modelKey: 'saved-model' }],
        failOpen: false,
      } satisfies RoleSlot),
    );

    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      settings,
      env: {
        AF_RSCH_ROLE_ASSISTANT: 'env-provider::env-model, fallback-env',
      },
    });

    expect(catalogue.getSlot('assistant')).toEqual({
      enabled: true,
      targets: [{ providerId: 'saved-provider', modelKey: 'saved-model' }],
      failOpen: false,
    });
  });

  it('falls back to AF_<SERVICE>_ROLE_<ROLE> in the environment when no saved slot exists', () => {
    const catalogue = defineRoleCatalogue('af-wiki', SAMPLE_CATALOGUE, {
      env: {
        AF_WIKI_ROLE_WRITER: 'p1::model-1, model-2',
      },
    });

    expect(catalogue.getSlot('writer')).toEqual({
      enabled: true,
      targets: [{ providerId: 'p1', modelKey: 'model-1' }, { modelKey: 'model-2' }],
      failOpen: false,
    });
  });

  it('saves and clears slots via the settings manager', async () => {
    const settings = new ConfigManager({ env: {} });
    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      settings,
      env: { AF_RSCH_ROLE_WRITER: 'env-writer' },
    });

    await catalogue.saveSlot('writer', {
      enabled: true,
      targets: [{ providerId: 'local', modelKey: 'llama-8b', timeoutMs: 5000 }],
      failOpen: true,
    });
    expect(catalogue.getSlot('writer')).toEqual({
      enabled: true,
      targets: [{ providerId: 'local', modelKey: 'llama-8b', timeoutMs: 5000 }],
      failOpen: true,
    });

    await catalogue.clearSlot('writer');
    expect(catalogue.getSlot('writer')).toEqual({
      enabled: true,
      targets: [{ modelKey: 'env-writer' }],
      failOpen: false,
    });
  });

  it('returns undefined from resolveRole when the slot is switched off', async () => {
    const settings = new ConfigManager({ env: {} });
    await settings.set(
      'ai.roles.assistant',
      JSON.stringify({
        enabled: false,
        targets: [{ modelKey: 'model-a' }],
        failOpen: true,
      }),
    );

    const createModel = vi.fn(() => makeFakeModel('model-a'));
    const defaultModel = makeFakeModel('default-model');
    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      settings,
      env: { AF_RSCH_ROLE_ASSISTANT: 'env-model' },
      createModel,
      defaultModel,
    });

    expect(catalogue.getSlot('assistant').enabled).toBe(false);
    expect(catalogue.resolveRole('assistant')).toBeUndefined();
    expect(createModel).not.toHaveBeenCalled();
  });

  it('handles no targets with failOpen off and failOpen on', async () => {
    const defaultModel = makeFakeModel('default-model');
    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      env: {},
      createModel: (t) => makeFakeModel(t.modelKey),
      defaultModel,
    });

    // writer has defaultFailOpen: false and no targets -> undefined
    expect(catalogue.getSlot('writer').targets).toEqual([]);
    expect(catalogue.resolveRole('writer')).toBeUndefined();

    // assistant has defaultFailOpen: true and no targets -> uses defaultModel
    const resolved = catalogue.resolveRole('assistant');
    expect(resolved).toBeDefined();
    const res = await resolved!.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.content).toBe('reply:default-model');
    expect(defaultModel.calls).toHaveLength(1);
  });

  it('passes ordered targets to FallbackLLM and uses defaultModel when failOpen is on', async () => {
    const first = makeFakeModel('p1::m1', { failWith: new Error('down 1') });
    const second = makeFakeModel('m2', { failWith: new Error('down 2') });
    const defaultModel = makeFakeModel('service-default');

    const models: Record<string, ChatModel> = {
      'p1::m1': first,
      m2: second,
    };

    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      env: { AF_RSCH_ROLE_ASSISTANT: 'p1::m1, m2' },
      createModel: (target) => models[formatTargets([target])],
      defaultModel,
    });

    const resolved = catalogue.resolveRole('assistant');
    expect(resolved).toBeDefined();
    const res = await resolved!.complete({ messages: [{ role: 'user', content: 'hello' }] });

    expect(res.content).toBe('reply:service-default');
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(defaultModel.calls).toHaveLength(1);
  });

  it('throws AllTargetsFailedError without calling defaultModel when failOpen is off', async () => {
    const first = makeFakeModel('m1', { failWith: new Error('down 1') });
    const second = makeFakeModel('m2', { failWith: new Error('down 2') });
    const defaultModel = makeFakeModel('service-default');

    const models: Record<string, ChatModel> = { m1: first, m2: second };

    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      env: { AF_RSCH_ROLE_WRITER: 'm1, m2' },
      createModel: (target) => models[target.modelKey],
      defaultModel,
    });

    const resolved = catalogue.resolveRole('writer');
    expect(resolved).toBeDefined();
    await expect(
      resolved!.complete({ messages: [{ role: 'user', content: 'hello' }] }),
    ).rejects.toThrow(AllTargetsFailedError);

    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(defaultModel.calls).toHaveLength(0);
  });

  it('caches built FallbackLLM per role until slot changes and skips cache when resolveOptions are passed', async () => {
    const first = makeFakeModel('m1', { failWith: Object.assign(new Error('HTTP 503'), { status: 503 }) });
    const second = makeFakeModel('m2');
    const createModel = vi.fn((t: { modelKey: string }) => (t.modelKey === 'm1' ? first : second));
    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      env: { AF_RSCH_ROLE_WRITER: 'm1, m2' },
      createModel,
    });

    await catalogue.resolveRole('writer')!.complete({ messages: [{ role: 'user', content: '1' }] });
    await catalogue.resolveRole('writer')!.complete({ messages: [{ role: 'user', content: '2' }] });
    expect(createModel).toHaveBeenCalledTimes(2);
    // m1 cooled down on call 1, so call 2 skips m1 directly
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(2);

    // Passing resolveOptions bypasses cache
    catalogue.resolveRole('writer', { createModel });
    expect(createModel).toHaveBeenCalledTimes(4);
  });

  it('enforces target.timeoutMs and fails over when a target hangs', async () => {
    const hanging: ChatModel = {
      model: 'hang',
      complete: () => new Promise(() => {}),
    };
    const fast = makeFakeModel('fast');
    const settingsStore = new Map<string, string>([
      ['ai.roles.writer', JSON.stringify({ enabled: true, targets: [{ modelKey: 'hang', timeoutMs: 50 }, { modelKey: 'fast' }], failOpen: false })],
    ]);
    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      settings: { get: (k) => settingsStore.get(k) },
      createModel: (t) => (t.modelKey === 'hang' ? hanging : fast),
    });

    const res = await catalogue.resolveRole('writer')!.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.content).toBe('reply:fast');
  });

  it('works with a real ConfigManager and ignores damaged saved JSON with a warning', async () => {
    const { ConfigManager, defineSettings } = await import('../../src/config/index.js');
    const schema = defineSettings({ 'ai.roles.writer': { type: 'string' } });
    const cfg = new ConfigManager({ schema, env: { AF_RSCH_ROLE_WRITER: 'env-model' } });
    const model = makeFakeModel('env-model');
    const catalogue = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
      env: { AF_RSCH_ROLE_WRITER: 'env-model' },
      settings: {
        get: (k) => cfg.get(k),
        set: (k, v) => cfg.set(k, v),
        delete: async (k) => { await cfg.delete(k); },
      },
      createModel: () => model,
    });

    expect(catalogue.getSlot('writer').targets).toEqual([{ modelKey: 'env-model' }]);
    await catalogue.saveSlot('writer', { targets: [{ modelKey: 'saved-model' }] });
    expect(catalogue.getSlot('writer').targets).toEqual([{ modelKey: 'saved-model' }]);
    await catalogue.clearSlot('writer');
    expect(catalogue.getSlot('writer').targets).toEqual([{ modelKey: 'env-model' }]);

    await cfg.set('ai.roles.writer', '{"enabled":tru');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(catalogue.getSlot('writer').targets).toEqual([{ modelKey: 'env-model' }]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).not.toContain('{"enabled":tru');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('skips targets whose createModel throws and throws naming role if all fail with failOpen off', () => {
    const good = makeFakeModel('good');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cat1 = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
        env: { AF_RSCH_ROLE_WRITER: 'bad::m1, good' },
        createModel: (t) => {
          if (t.providerId === 'bad') throw new Error('provider deleted');
          return good;
        },
      });
      expect(cat1.resolveRole('writer')).toBeDefined();

      const cat2 = defineRoleCatalogue('af-rsch', SAMPLE_CATALOGUE, {
        env: { AF_RSCH_ROLE_WRITER: 'bad::m1' },
        createModel: () => { throw new Error('provider deleted'); },
      });
      expect(() => cat2.resolveRole('writer')).toThrow(/writer/);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('roundtrips modelKey containing :: via formatTargets/parseTargets and rejects commas in formatTargets', () => {
    const formatted = formatTargets([{ modelKey: 'a::b' }]);
    expect(formatted).toBe('::a::b');
    expect(parseTargets(formatted)).toEqual([{ modelKey: 'a::b' }]);
    expect(() => formatTargets([{ modelKey: 'a,b' }])).toThrow(/comma/i);
  });
});
