/**
 * Knowledge-entry reranking for the built-in data agent (`@agent-fabric/core/agent`).
 *
 * When the `reranker` role has a `/rerank` model, ranks the service's
 * `knowledge` entries against the person's message using {@link createReranker}.
 * Never uses a chat model, bounds time, and fails open to the original order
 * without leaking provider error text.
 */

import { resolveProviderConfig } from '../ai/client.js';
import { createReranker, type RerankEndpoint, type RerankItem, type RerankResult } from '../ai/reranker.js';
import type { RoleSlotTarget } from '../ai/roleSettings.js';
import type { AgentModelRoles } from './piiRun.js';
import type { AgentSkill } from './types.js';

function formatSkillForRerank(skill: AgentSkill): string {
  return [skill.name, skill.description, skill.body].filter(Boolean).join('\n');
}

function parseRerankResults(
  payload: unknown,
  documents: readonly string[],
): RerankItem[] | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const rawResults = (payload as { results?: unknown }).results;
  if (!Array.isArray(rawResults)) return undefined;

  const seen = new Set<number>();
  const scored: Array<{ index: number; score: number }> = [];
  for (const item of rawResults) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as { index?: unknown; relevance_score?: unknown; score?: unknown };
    if (typeof entry.index !== 'number' || !Number.isInteger(entry.index)) continue;
    if (entry.index < 0 || entry.index >= documents.length || seen.has(entry.index)) continue;
    const rawScore = typeof entry.relevance_score === 'number' ? entry.relevance_score : entry.score;
    const score = typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : 0;
    seen.add(entry.index);
    scored.push({ index: entry.index, score });
  }
  if (scored.length === 0) return undefined;

  scored.sort((a, b) => b.score - a.score);
  return scored.map(({ index, score }) => ({ index, document: documents[index]!, score }));
}

async function callTargetRerank(
  url: string,
  headers: Record<string, string>,
  target: RoleSlotTarget,
  request: { query: string; documents: readonly string[] },
  options: { signal: AbortSignal; timeoutMs: number },
): Promise<RerankResult> {
  const original: RerankItem[] = request.documents.map((document, index) => ({ index, document, score: 0 }));
  const effectiveMs =
    target.timeoutMs !== undefined ? Math.min(options.timeoutMs, target.timeoutMs) : options.timeoutMs;
  const timeoutSignal = AbortSignal.timeout(Math.max(1, effectiveMs));
  const signal = AbortSignal.any([options.signal, timeoutSignal]);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: target.modelKey, query: request.query, documents: request.documents }),
      signal,
    });
    if (!res.ok) {
      return { results: original, skipped: false, failOpen: true, reason: `HTTP ${res.status}` };
    }
    const payload = (await res.json()) as unknown;
    const ranked = parseRerankResults(payload, request.documents);
    if (!ranked) {
      return { results: original, skipped: false, failOpen: true, reason: 'failed' };
    }
    return { results: ranked, reranked: true, skipped: false, failOpen: false };
  } catch (error) {
    if (options.signal.aborted) throw options.signal.reason ?? error;
    const reason = timeoutSignal.aborted ? 'timed_out' : 'failed';
    return { results: original, skipped: false, failOpen: true, reason };
  }
}

/**
 * Builds a `/rerank` endpoint from saved/env role targets using `OPENAI_BASE_URL`
 * and `OPENAI_API_KEY`. Saved targets that name a provider are skipped.
 */
export function createGatewayRerankEndpoint(
  targets: readonly RoleSlotTarget[],
  env: NodeJS.ProcessEnv,
): RerankEndpoint | undefined {
  const directTargets = targets.filter((target) => !target.providerId);
  if (directTargets.length === 0) return undefined;

  const provider = resolveProviderConfig(env);
  if (!provider.baseUrl) return undefined;

  const url = `${provider.baseUrl}/rerank`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(provider.headers ?? {}),
    ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
  };

  return {
    async rerank(request, options) {
      const original: RerankItem[] = request.documents.map((document, index) => ({ index, document, score: 0 }));
      let lastReason = 'failed';
      for (const target of directTargets) {
        const result = await callTargetRerank(url, headers, target, request, options);
        if (!result.failOpen && !result.skipped) return result;
        if (result.reason) lastReason = result.reason;
      }
      return { results: original, skipped: false, failOpen: true, reason: lastReason };
    },
  };
}

/**
 * Orders `knowledge` by relevance to `query` when the `reranker` role resolves
 * to a `/rerank` endpoint. Returns `knowledge` unchanged otherwise or on failure.
 */
export async function rankKnowledgeEntries(
  knowledge: readonly AgentSkill[] | undefined,
  query: string,
  modelRoles: AgentModelRoles,
  signal?: AbortSignal,
): Promise<readonly AgentSkill[] | undefined> {
  if (!knowledge || knowledge.length < 2 || query.trim() === '') return knowledge;

  let endpoint: unknown;
  try {
    endpoint = modelRoles.resolveReranker
      ? modelRoles.resolveReranker()
      : modelRoles.resolveRole('reranker');
  } catch {
    return knowledge;
  }
  if (!endpoint) return knowledge;

  try {
    const result = await createReranker(endpoint as RerankEndpoint).rerank({
      query,
      documents: knowledge.map(formatSkillForRerank),
      skipThreshold: 1,
      ...(signal ? { signal } : {}),
    });
    if (!result.reranked || result.failOpen || result.skipped) return knowledge;

    const ordered: AgentSkill[] = [];
    const seen = new Set<number>();
    for (const item of result.results) {
      if (item.index >= 0 && item.index < knowledge.length && !seen.has(item.index)) {
        seen.add(item.index);
        ordered.push(knowledge[item.index]!);
      }
    }
    for (let i = 0; i < knowledge.length; i += 1) {
      if (!seen.has(i)) ordered.push(knowledge[i]!);
    }
    return ordered;
  } catch (error) {
    if (signal?.aborted) throw error;
    return knowledge;
  }
}
