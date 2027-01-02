/**
 * A service's own A2A skills and methods for `createServiceAgents`. Each one
 * declares the right it needs; the protocol layer checks it before the handler.
 */

import { agentSkillSchema } from '../a2a/card.js';
import type {
  A2aAgentSkill,
  A2aMethodHandler,
  A2aSkillContext,
  A2aSkillDefinition,
  A2aSkillInput,
  A2aSkillOutput,
} from '../a2a/types.js';
import { isA2aError } from '../a2a/types.js';
import type { Actor } from '../auth/actor.js';
import { rightVerbs } from '../contract/rights.js';

/** The signed-in caller, as a service's handler gets it. */
export interface ServiceA2aActor {
  subject?: string;
  tenantId: string;
  /** The rights the caller holds; `['*']` for an administrator. */
  rights: readonly string[];
}

export interface ServiceA2aContext {
  actor: ServiceA2aActor;
  /** The JSON-RPC id of the call. */
  requestId: string | number | null;
  signal: AbortSignal;
}

interface ServiceA2aEntry {
  /** Right the caller needs: `<service>:<thing>:<verb>` or `<service>:admin`. */
  right: string;
  /** Set when the handler calls a model: a `SendMessage` or a method call then counts against `rateLimit`. */
  usesModel?: boolean;
}

/** A skill the caller picks with `metadata.skillId` of `SendMessage`. */
export interface ServiceA2aSkill extends A2aAgentSkill, ServiceA2aEntry {
  handler: (input: A2aSkillInput, context: ServiceA2aContext) => A2aSkillOutput | Promise<A2aSkillOutput>;
}

/** A JSON-RPC method of the service, such as `GetTask` or an older name of it. */
export interface ServiceA2aMethod extends ServiceA2aEntry {
  /** Name in the agent card; the method name by default. */
  name?: string;
  /** Said in the agent card. */
  description: string;
  /** Gets the `params` as sent, unchecked; what it returns is the JSON-RPC `result`. */
  handler: (params: Record<string, unknown>, context: ServiceA2aContext) => unknown;
}

export interface ServiceA2aOptions {
  skills?: readonly ServiceA2aSkill[];
  /** Keyed by method name. */
  methods?: Readonly<Record<string, ServiceA2aMethod>>;
}

const CORE_METHODS: ReadonlySet<string> = new Set(['SendMessage', 'SendStreamingMessage', 'SubscribeToTask']);

const isSend = (method: string): boolean => method === 'SendMessage' || method === 'SendStreamingMessage';

/** Checks the service's extras at once, so that a mistake stops the start. */
export function serviceA2a(
  service: string,
  core: A2aAgentSkill,
  options: ServiceA2aOptions,
  onError: (error: unknown) => void,
) {
  const cards: A2aAgentSkill[] = [];
  const skills: A2aSkillDefinition[] = [];
  const methods: Record<string, A2aMethodHandler> = {};
  const ownSkills = new Map<string, ServiceA2aEntry>();
  const ownMethods = new Map<string, ServiceA2aEntry>();
  const taken = new Set([core.id]);

  const add = (entry: ServiceA2aEntry & { handler: unknown }, card: A2aAgentSkill): void => {
    const refuse = (problem: string): never => {
      throw new TypeError(`createServiceAgents option "a2a": ${JSON.stringify(card.id)} ${problem}`);
    };
    if (taken.has(card.id)) refuse('is already the name of a skill or method');
    taken.add(card.id);
    const parts = typeof entry.right === 'string' ? entry.right.split(':') : [];
    const ownRight =
      parts[0] === service &&
      ((parts.length === 2 && parts[1] === 'admin') ||
        (parts.length === 3 && !['', '*'].includes(parts[1]!) && (rightVerbs as readonly string[]).includes(parts[2]!)));
    if (!ownRight) refuse(`needs a right "${service}:<thing>:<verb>" or "${service}:admin"`);
    if (typeof entry.handler !== 'function') refuse('needs a handler');
    const parsed = agentSkillSchema.safeParse(card);
    if (!parsed.success) {
      refuse(`is no agent card skill: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    cards.push(card);
  };

  /** Runs a handler with the caller; only an `A2aError` is meant for the caller. */
  async function run<T>(context: A2aSkillContext, handler: (own: ServiceA2aContext) => T | Promise<T>): Promise<T> {
    const { actor } = context.auth.metadata as { actor: Actor };
    const rights = actor.roles?.includes('admin') ? ['*'] : [...new Set([...(actor.scopes ?? []), ...(actor.grants ?? [])])];
    try {
      return await handler({
        actor: { ...(actor.subject ? { subject: actor.subject } : {}), tenantId: context.tenantId, rights },
        requestId: context.requestId,
        signal: context.signal,
      });
    } catch (error) {
      if (!isA2aError(error)) onError(error);
      throw error;
    }
  }

  for (const skill of options.skills ?? []) {
    const { right, usesModel, handler, ...card } = skill;
    add(skill, card);
    ownSkills.set(skill.id, { right, usesModel });
    // Only these: a `stream` or `scopes` of the object must not reach the handler around `run`.
    const { id, name, description, tags } = card;
    skills.push({ id, name, description, tags, handler: (input, context) => run(context, (own) => handler(input, own)) });
  }
  for (const [method, entry] of Object.entries(options.methods ?? {})) {
    if (CORE_METHODS.has(method)) {
      throw new TypeError(`createServiceAgents option "a2a": ${JSON.stringify(method)} is a method of core`);
    }
    add(entry, { id: method, name: entry.name ?? method, description: entry.description, tags: ['method', service] });
    ownMethods.set(method, { right: entry.right, usesModel: entry.usesModel });
    methods[method] = (params, context) => run(context, (own) => entry.handler(params, own));
  }

  return {
    cards,
    skills,
    methods,
    /** The service's own skill or method a call is for, if any. */
    target: (method: string, skillId: string | undefined): ServiceA2aEntry | undefined =>
      ownMethods.get(method) ?? (isSend(method) && skillId ? ownSkills.get(skillId) : undefined),
  };
}
