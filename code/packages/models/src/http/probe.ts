import { createProviderInstance, type ProviderConstructor } from '../base/provider.js';
import type { FetchLike } from '../types.js';
import type { ProviderRecord, TestResult } from './contract.js';

export const DEFAULT_TEST_TIMEOUT_MS = 15_000;

export interface ProbeOptions {
  providers: Record<string, ProviderConstructor<any>>;
  fetchImpl?: FetchLike;
  timeoutMs: number;
  signal: AbortSignal;
}

/** Lists the models with the stored configuration, then asks one short completion. */
export async function probeProvider(record: ProviderRecord, options: ProbeOptions): Promise<TestResult> {
  const Provider = options.providers[record.type];
  if (!Provider) return { ok: false, error: `No connection test for provider type "${record.type}"` };

  let failedStatus: number | undefined;
  const base = options.fetchImpl ?? globalThis.fetch;
  const fetchImpl: FetchLike = async (input, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, options.signal]) : options.signal;
    const response = await base(input, { ...init, signal });
    if (!response.ok) failedStatus = response.status;
    return response;
  };

  // ModelRegistry lists a failed discovery as a model with the key "error".
  const real = <T extends { key: string }>(models: T[]): T[] => models.filter((model) => model.key !== 'error');
  const chatModels = real(record.chatModels ?? []);
  const embeddingModels = real(record.embeddingModels ?? []);

  const instance = createProviderInstance(Provider, record.id, record.name, record.config, {
    fetchImpl,
    getConfiguredModels: () => ({ chatModels, embeddingModels }),
  });

  const list = await instance.getModelList();
  const modelsCount = new Set([...list.chat, ...list.embedding].map((model) => model.key)).size;
  if (modelsCount === 0) {
    return { ok: false, error: `No models listed${failedStatus ? ` (HTTP ${failedStatus})` : ''}` };
  }

  // A model the operator added is likelier to be served than a built-in default.
  const model = chatModels[0] ?? list.chat[0];
  if (!model) return { ok: true, modelsCount };

  const llm: any = await instance.loadChatModel(model.key);
  // The OpenAI SDK has its own 60 s timeout and a retry; the probe's limit governs instead.
  if (llm.openAIClient) {
    llm.openAIClient = llm.openAIClient.withOptions({ timeout: options.timeoutMs, maxRetries: 0 });
  }
  const answer = await llm.generateText({
    messages: [{ role: 'user', content: 'Reply with one short greeting.' }],
    options: { maxTokens: 64 },
  });

  const sample = String(answer.content ?? '')
    .replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
    .trim()
    .slice(0, 200);
  return sample ? { ok: true, modelsCount, sample } : { ok: true, modelsCount, reasoningOnly: true };
}
