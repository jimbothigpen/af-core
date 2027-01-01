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
}

export class PiiUnavailableError extends Error {
  constructor() {
    super('PII guard unavailable and fail-closed mode is enabled.');
    this.name = 'PiiUnavailableError';
  }
}

const PII_SYSTEM_PROMPT =
  'Detect and redact personally identifiable information (emails, phone numbers, SSNs, street addresses, credit cards, API keys/passwords, personal full names tied to private records) from the user text. Preserve search intent. Return ONLY valid JSON: {"redactedText":"...","hadPii":boolean,"entityTypes":["..."]}.';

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
    return { text, redacted: false, entityTypes: [], degraded: false };
  }

  const runner = resolveSlotRunner(runnerOrContext);
  const slot = runner.getRoleSlot('pii_guard');
  // An unreadable saved setting or target list arrives as an empty slot with `error`.
  if (slot && 'error' in slot && slot.error) {
    if (slot.failOpen !== true) {
      throw new PiiUnavailableError();
    }
    return { text, redacted: false, entityTypes: [], degraded: true };
  }
  if (!slot?.enabled || slot.targets.length === 0) {
    return { text, redacted: false, entityTypes: [], degraded: false };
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
            { role: 'system', content: PII_SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
        }),
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const payload = (await res.json()) as any;
      const rawContent = payload?.choices?.[0]?.message?.content;
      if (typeof rawContent !== 'string' || rawContent.trim() === '') {
        throw new Error('Empty PII guard response');
      }

      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawContent) as {
        redactedText?: unknown;
        hadPii?: unknown;
        entityTypes?: unknown;
      };

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid PII guard response: expected JSON object');
      }

      if (typeof parsed.hadPii !== 'boolean') {
        throw new Error('Invalid PII guard response: missing boolean hadPii');
      }

      if (parsed.hadPii) {
        if (
          typeof parsed.redactedText !== 'string' ||
          parsed.redactedText.trim().length === 0
        ) {
          throw new Error(
            'Invalid PII guard response: hadPii is true without non-empty redactedText',
          );
        }
        if (parsed.redactedText.trim() === text.trim()) {
          throw new Error(
            'Invalid PII guard response: hadPii is true with unchanged redactedText',
          );
        }
      }

      const redactedText = parsed.hadPii
        ? (parsed.redactedText as string).trim()
        : typeof parsed.redactedText === 'string' && parsed.redactedText.trim()
          ? parsed.redactedText.trim()
          : text;
      const entityTypes = Array.isArray(parsed.entityTypes)
        ? parsed.entityTypes.map(String)
        : [];

      return {
        text: redactedText,
        redacted: parsed.hadPii,
        entityTypes,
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
    return result;
  }

  if (slot.failOpen !== true) {
    throw new PiiUnavailableError();
  }

  return { text, redacted: false, entityTypes: [], degraded: true };
}
