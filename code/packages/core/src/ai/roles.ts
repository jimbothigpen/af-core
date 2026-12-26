/**
 * Service role subsets for `@agent-fabric/core/ai`.
 *
 * Each service only needs a small subset of model roles (for example an
 * assistant chat model, a cheap writer, an embedding model, and a reranker).
 * `defineServiceRoles` lets a service declare exactly the roles it uses and
 * binds each one to a concrete model id through either:
 *
 * - an environment variable `AF_<SVC>_ROLE_<ROLE>` (e.g.
 *   `AF_RSCH_ROLE_ASSISTANT=llama-3.3-70b`), or
 * - a configuration store (`app_config`), keyed `ai.roles.<role>` by default.
 *
 * Missing bindings throw a descriptive {@link RoleNotConfiguredError} so a
 * misconfigured service fails loudly at startup instead of silently calling a
 * default model.
 */

import { getEnvOrFile } from '../config/env.js';

/** A role name is a camelCase/PascalCase/snake identifier. */
const ROLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Converts a service name (`af-rsch`) into an env var prefix (`AF_RSCH`). */
export function serviceEnvPrefix(service: string): string {
  const normalized = service
    .trim()
    .replace(/^af[-_]?/i, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase();
  if (normalized === '') throw new Error(`Invalid service name ${JSON.stringify(service)}`);
  return `AF_${normalized}`;
}

/** Converts a role name (`writerBalanced`) into `WRITER_BALANCED`. */
export function roleEnvSuffix(role: string): string {
  return role
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase();
}

/** The env var name that binds `role` for `service`. */
export function roleEnvVar(service: string, role: string): string {
  return `${serviceEnvPrefix(service)}_ROLE_${roleEnvSuffix(role)}`;
}

/** Reads a role binding from a `ConfigManager`-like store. */
export interface RoleConfigSource {
  get(key: string): string | undefined;
}

export interface DefineServiceRolesOptions {
  /** Environment used for `AF_<SVC>_ROLE_<ROLE>` bindings. */
  env?: NodeJS.ProcessEnv;
  /** Optional config store (`app_config`), consulted when env is absent. */
  config?: RoleConfigSource;
  /** Config key template. Defaults to `ai.roles.<role>`. */
  configKey?: (role: string) => string;
  /** When `false`, unresolved roles resolve to `undefined` instead of throwing. */
  strict?: boolean;
}

export class RoleNotConfiguredError extends Error {
  readonly service: string;
  readonly role: string;
  readonly envVar: string;

  constructor(service: string, role: string) {
    const envVar = roleEnvVar(service, role);
    super(
      `Model role ${JSON.stringify(role)} for service ${JSON.stringify(service)} is not configured (set ${envVar})`,
    );
    this.name = 'RoleNotConfiguredError';
    this.service = service;
    this.role = role;
    this.envVar = envVar;
  }
}

export interface RoleTarget {
  providerId?: string;
  modelKey: string;
}

export interface ServiceRoles<Role extends string> {
  readonly service: string;
  /** Declared roles in declaration order. */
  readonly roles: readonly Role[];
  /** Resolves a role to its bound model id. */
  resolve(role: Role): string;
  resolveTargets(role: Role): RoleTarget[];
  /** Resolves a role, returning `undefined` when unbound (never throws). */
  tryResolve(role: Role): string | undefined;
  /** Resolves every declared role to a `{ role: model }` map. */
  resolveAll(): Record<Role, string>;
  /** True when the role is bound. */
  has(role: Role): boolean;
  /** The env var name for a role. */
  envVar(role: Role): string;
}

export function parseRoleTargets(raw?: string): RoleTarget[] {
  if (!raw || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry): RoleTarget => {
      const separator = entry.indexOf('::');
      if (separator !== -1) {
        const providerId = entry.slice(0, separator).trim();
        const modelKey = entry.slice(separator + 2).trim();
        return providerId ? { providerId, modelKey } : { modelKey };
      }
      return { modelKey: entry };
    })
    .filter((target) => target.modelKey.length > 0);
}

/**
 * Declares the model roles a service uses and binds them via env/config.
 *
 * @example
 * ```ts
 * const roles = defineServiceRoles('af-rsch', ['assistant', 'embedding', 'reranker']);
 * const model = roles.resolve('assistant'); // AF_RSCH_ROLE_ASSISTANT
 * ```
 */
export function defineServiceRoles<Role extends string>(
  service: string,
  roleNames: readonly Role[],
  options: DefineServiceRolesOptions = {},
): ServiceRoles<Role> {
  if (!service || service.trim() === '') throw new Error('service name is required');
  if (roleNames.length === 0) throw new Error(`Service ${JSON.stringify(service)} must declare at least one role`);

  const env = options.env ?? process.env;
  const configKey = options.configKey ?? ((role: string) => `ai.roles.${role}`);
  const strict = options.strict !== false;

  const seen = new Set<string>();
  for (const role of roleNames) {
    if (!ROLE_NAME_PATTERN.test(role)) throw new Error(`Invalid role name ${JSON.stringify(role)}`);
    if (seen.has(role))
      throw new Error(`Duplicate role ${JSON.stringify(role)} for service ${JSON.stringify(service)}`);
    seen.add(role);
  }

  const lookup = (role: Role): string | undefined => {
    const fromEnv = getEnvOrFile(roleEnvVar(service, role), env);
    if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv.trim();
    const fromConfig = options.config?.get(configKey(role));
    if (fromConfig !== undefined && fromConfig.trim() !== '') return fromConfig.trim();
    return undefined;
  };

  return {
    service,
    roles: [...roleNames],
    resolve(role: Role): string {
      const value = lookup(role);
      if (value === undefined) {
        if (strict) throw new RoleNotConfiguredError(service, role);
        return undefined as unknown as string;
      }
      return value;
    },
    resolveTargets(role: Role): RoleTarget[] {
      const value = lookup(role);
      const parsed = parseRoleTargets(value);
      if (parsed.length === 0) {
        if (strict) throw new RoleNotConfiguredError(service, role);
        return [];
      }
      return parsed;
    },
    tryResolve: (role: Role) => lookup(role),
    resolveAll(): Record<Role, string> {
      const out = {} as Record<Role, string>;
      for (const role of roleNames) out[role] = this.resolve(role);
      return out;
    },
    has: (role: Role) => lookup(role) !== undefined,
    envVar: (role: Role) => roleEnvVar(service, role),
  };
}
