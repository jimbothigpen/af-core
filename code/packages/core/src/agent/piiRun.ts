/**
 * The PII guard of one agent run. The run's messages keep the real values; the
 * model gets a copy with placeholders, and its answer is restored. The mapping
 * lives in this object only, which ends with the run.
 */

import type { ChatCompletionResult, ChatMessage, ChatModel } from '../ai/client.js';
import type { RerankEndpoint } from '../ai/reranker.js';
import {
  createPiiRestorer,
  escapeRegExp,
  locatePiiSpans,
  parsePiiGuardReply,
  PII_GUARD_SYSTEM_PROMPT,
  PII_PLACEHOLDER_PATTERN,
  PiiUnavailableError,
  type PiiSpan,
} from '../ai/piiRestore.js';
import type { RoleCatalogue } from '../ai/roleSettings.js';

/** The guard of an agent run. */
export interface AgentPiiGuard {
  /** Model of the role `pii_guard`; `undefined` when the role names one that cannot be used. */
  model: ChatModel | undefined;
  /** With `true` a failing guard lets the text through unchecked; by default the run fails. */
  failOpen?: boolean;
}

/** Model roles of an agent. `getSlot` is what says whether `pii_guard` has a model. */
export type AgentModelRoles = Pick<RoleCatalogue<string>, 'resolveRole' | 'getSlot'> & {
  resolveReranker?: () => RerankEndpoint | undefined;
};

/**
 * Model roles of the agent routes that rank knowledge: `resolveReranker` gives
 * the `/rerank` model of `reranker`, or `undefined` when it has none.
 */
export type AgentRoutesModelRoles = AgentModelRoles & Required<Pick<AgentModelRoles, 'resolveReranker'>>;

/** Throws at once for model roles with which a role of `entryPoint` would silently not be applied. */
export function assertModelRoles(
  entryPoint: string,
  roles: Partial<AgentModelRoles> | undefined,
  names: ReadonlyArray<'getSlot' | 'resolveReranker'> = ['getSlot'],
): void {
  for (const name of names) {
    if (typeof roles?.[name] !== 'function') {
      throw new TypeError(
        `${entryPoint} option "modelRoles.${name}" is required: without it the role ` +
          `${name === 'getSlot' ? 'pii_guard' : 'reranker'} is not applied`,
      );
    }
  }
}

/**
 * The guard of the role `pii_guard`, or `undefined` when the role has no model.
 * Throws a `TypeError` for roles without `getSlot`, which cannot say whether it has one.
 */
export function piiGuardFromRoles(roles: AgentModelRoles): AgentPiiGuard | undefined {
  assertModelRoles('piiGuardFromRoles', roles);
  let slot;
  try {
    slot = roles.getSlot('pii_guard');
  } catch (error) {
    // A catalogue of a service's own without this role has no guard.
    if (error instanceof Error && error.message.startsWith('Unknown role ')) return undefined;
    return { model: undefined, failOpen: false };
  }
  const failOpen = slot?.failOpen === true;
  if (slot?.error) return { model: undefined, failOpen };
  if (!slot?.enabled || slot.targets.length === 0) return undefined;
  try {
    return { model: roles.resolveRole('pii_guard'), failOpen };
  } catch {
    return { model: undefined, failOpen };
  }
}

/** Literal placeholders of a text, disguised at the same length so the guard's own stand out. */
const disguise = (text: string): string =>
  text.replace(PII_PLACEHOLDER_PATTERN, (found) => `{${found.slice(1, -1)}}`);

const boundary = /[\p{L}\p{N}]/u;

export function createPiiRun(guard: AgentPiiGuard, signal: AbortSignal, ownSystemPrompt: string | undefined) {
  /** Real value to placeholder, and back. */
  const placeholders = new Map<string, string>();
  const values = new Map<string, string>();
  const counts = new Map<string, number>();
  /** Placeholder-like text that was there before the run made its own. */
  const reserved = new Set<string>();
  const checked = new Map<string, PiiSpan[]>();
  /** The model's own message, before its values were restored. */
  const asSent = new WeakMap<ChatMessage, ChatMessage>();

  const check = async (text: string): Promise<PiiSpan[]> => {
    const known = checked.get(text);
    if (known) return known;
    for (const found of text.match(PII_PLACEHOLDER_PATTERN) ?? []) reserved.add(found);
    if (text.trim() === '') return [];
    try {
      if (!guard.model) throw new PiiUnavailableError();
      const sent = disguise(text);
      const answer = await guard.model.complete({
        messages: [
          { role: 'system', content: PII_GUARD_SYSTEM_PROMPT },
          { role: 'user', content: sent },
        ],
        temperature: 0,
        responseFormat: { type: 'json_object' },
        signal,
      });
      const reply = parsePiiGuardReply(answer.content, sent);
      const spans = reply.redacted ? locatePiiSpans(sent, reply.text) : [];
      // A redaction that cannot be taken back would hand a tool the placeholder.
      if (!spans) throw new PiiUnavailableError();
      checked.set(text, spans);
      return spans;
    } catch {
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      // The cause is dropped: it may quote the text.
      if (guard.failOpen !== true) throw new PiiUnavailableError();
      console.warn('PII guard failed; the text is passed on unchecked (failOpen)');
      return [];
    }
  };

  const placeholderFor = (value: string, type: string): string => {
    const known = placeholders.get(value);
    if (known) return known;
    let count = counts.get(type) ?? 0;
    let placeholder: string;
    do placeholder = `[${type}_${(count += 1)}]`;
    while (reserved.has(placeholder));
    counts.set(type, count);
    placeholders.set(value, placeholder);
    values.set(placeholder, value);
    return placeholder;
  };

  const learn = (text: string, spans: PiiSpan[]): void => {
    for (const { placeholder, start, end } of spans) {
      const type = placeholder.slice(1, -1).replace(/[_ -]?\d+$/, '').replace(/[^A-Z0-9]+/g, '_') || 'PII';
      placeholderFor(text.slice(start, end), type);
    }
  };

  /** Replaces every known value, also where the guard did not look or did not see it. */
  const hide = (text: string): string => {
    if (placeholders.size === 0) return text;
    const forms = new Map<string, string>();
    for (const value of placeholders.keys()) {
      forms.set(value, value);
      forms.set(JSON.stringify(value).slice(1, -1), value);
    }
    // A literal text equal to a placeholder of the run must not be restored as one.
    for (const placeholder of values.keys()) forms.set(placeholder, placeholder);
    const pattern = [...forms.keys()]
      .sort((a, b) => b.length - a.length)
      .map((form) => {
        const before = boundary.test(form[0]!) ? '(?<![\\p{L}\\p{N}])' : '';
        const after = boundary.test(form.at(-1)!) ? '(?![\\p{L}\\p{N}])' : '';
        return `${before}${escapeRegExp(form)}${after}`;
      })
      .join('|');
    return text.replace(new RegExp(pattern, 'gu'), (found) => placeholderFor(forms.get(found)!, 'LITERAL'));
  };

  const render = (text: string): string => {
    let out = '';
    let from = 0;
    for (const { start, end } of checked.get(text) ?? []) {
      out += hide(text.slice(from, start)) + placeholders.get(text.slice(start, end))!;
      from = end;
    }
    return out + hide(text.slice(from));
  };

  const textsOf = (message: ChatMessage): string[] => [
    ...(message.content ? [message.content] : []),
    ...(message.role === 'assistant' ? (message.toolCalls ?? []).map((call) => call.arguments) : []),
  ];

  return {
    /** A text that no model reads as a message, with the values known so far hidden. */
    hide: render,
    /** The copy of the messages that the model may see. */
    async mask(messages: readonly ChatMessage[]): Promise<ChatMessage[]> {
      const found: Array<[string, PiiSpan[]]> = [];
      for (const message of messages) {
        if (asSent.has(message)) continue;
        // The agent's own instructions are not personal data, and a long text rarely comes back unchanged.
        if (message.role === 'system' && message.content === ownSystemPrompt) continue;
        for (const text of textsOf(message)) found.push([text, await check(text)]);
      }
      // All values first, so that each is hidden in every message.
      for (const [text, spans] of found) learn(text, spans);
      return messages.map((message): ChatMessage => {
        const sent = asSent.get(message);
        if (sent) return sent;
        if (message.role !== 'assistant') return { ...message, content: render(message.content) };
        return {
          ...message,
          content: message.content === null ? null : render(message.content),
          ...(message.toolCalls
            ? { toolCalls: message.toolCalls.map((call) => ({ ...call, arguments: render(call.arguments) })) }
            : {}),
        };
      });
    },
    /** The model's answer with the real values. */
    restore(completion: ChatCompletionResult): ChatCompletionResult {
      const restorer = createPiiRestorer(Object.fromEntries(values));
      return {
        ...completion,
        content: completion.content === null ? null : restorer.restore(completion.content),
        toolCalls: completion.toolCalls.map((call) => ({ ...call, arguments: restorer.restoreJson(call.arguments) })),
      };
    },
    /** Keeps what the model wrote, so that it is sent back as it was. */
    remember(message: ChatMessage, completion: ChatCompletionResult): void {
      asSent.set(
        message,
        message.role === 'assistant' && message.toolCalls
          ? { role: 'assistant', content: completion.content ?? null, toolCalls: completion.toolCalls }
          : { role: 'assistant', content: completion.content },
      );
    },
  };
}
