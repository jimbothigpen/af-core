import {
  parsePiiGuardReply,
  PII_GUARD_SYSTEM_PROMPT,
  piiRestoreMapping,
  PiiUnavailableError,
} from '@agent-fabric/core/ai';
import {
  createHttpStatusError,
  ModelSlotRunner,
  resolveSlotRunner,
  type ModelSlotRunnerContext,
} from './slotRunner.js';

export interface PiiScrubResult {
  text: string;
  redacted: boolean;
  entityTypes: string[];
  degraded: boolean;
  /**
   * Placeholder to real value, for `createPiiRestorer` of `@agent-fabric/core/ai`.
   * Empty when nothing was redacted or it cannot be derived. It is not
   * enumerable, so it does not travel with the result into a log or a store;
   * a copy made by spreading the result does not have it.
   */
  readonly mapping?: Readonly<Record<string, string>>;
}

export { PiiUnavailableError };

function withMapping(result: PiiScrubResult, original: string): PiiScrubResult {
  return Object.defineProperty(result, 'mapping', {
    value: Object.freeze(result.redacted ? piiRestoreMapping(original, result.text) : {}),
    enumerable: false,
  });
}

/**
 * Masks PII from outbound queries using the configured `pii_guard` role.
 *
 * The role is optional: when it is disabled or names no model, the text is
 * returned unchanged. A saved role setting, or saved targets, that cannot be read
 * (`slot.error`), and configured targets that all fail or have no usable endpoint, throw
 * {@link PiiUnavailableError} unless the slot has `failOpen: true`.
 */
export async function scrubPii(
  text: string,
  runnerOrContext: ModelSlotRunner | ModelSlotRunnerContext,
): Promise<PiiScrubResult> {
  if (!text || text.trim() === '') {
    return withMapping({ text, redacted: false, entityTypes: [], degraded: false }, text);
  }

  const runner = resolveSlotRunner(runnerOrContext);
  const slot = runner.getRoleSlot('pii_guard');
  // An unreadable saved setting or target list arrives as an empty slot with `error`.
  if (slot && 'error' in slot && slot.error) {
    if (slot.failOpen !== true) {
      throw new PiiUnavailableError();
    }
    return withMapping({ text, redacted: false, entityTypes: [], degraded: true }, text);
  }
  if (!slot?.enabled || slot.targets.length === 0) {
    return withMapping({ text, redacted: false, entityTypes: [], degraded: false }, text);
  }

  const ordered = await runner.orderedCandidates(
    'pii_guard',
    slot.targets,
    4000,
  );

  const result = await runner.runEntries<PiiScrubResult>(
    ordered.map((target) => ({ role: 'pii_guard', target })),
    4000,
    async ({ endpoint, fetchFn }) => {
      const res = await fetchFn(`${endpoint.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...endpoint.headers,
        },
        body: JSON.stringify({
          model: endpoint.modelKey,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: PII_GUARD_SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
        }),
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const payload = (await res.json()) as any;
      return {
        ...parsePiiGuardReply(payload?.choices?.[0]?.message?.content, text),
        degraded: false,
      };
    },
    ({ target }, err) => {
      console.warn(
        `PII guard target "${target.modelKey}" failed (fail-open=${slot.failOpen}):`,
        err instanceof Error ? err.message : err,
      );
    },
  );

  if (result) {
    return withMapping(result, text);
  }

  if (slot.failOpen !== true) {
    throw new PiiUnavailableError();
  }

  return withMapping({ text, redacted: false, entityTypes: [], degraded: true }, text);
}
