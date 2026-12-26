/**
 * Unified OIDC access/role resolution and API key role derivation for `@agent-fabric/core/auth`.
 *
 * Ensures `OIDC_ALLOWED_GROUPS`, `OIDC_ROLE_MAPPING`, `OIDC_DEFAULT_ROLE`, and
 * `OIDC_FIRST_USER_ADMIN` behave identically across every service, and that
 * API-key admin derivation requires an explicit `<service>:admin` scope.
 */

import { getEnvOrFile } from '../config/env.js';
import type { LocalUserRole } from './local.js';
import { extractGroups, parseRoleMapping } from './oidc.js';

export type OidcAccessReason =
  | 'first_user_admin'
  | 'mapped_role'
  | 'default_role'
  | 'group_not_allowed'
  | 'no_role';

export interface OidcAccessSettings {
  /** Claim carrying group memberships; defaults to `OIDC_GROUPS_CLAIM` or `'groups'`. */
  groupsClaim?: string;
  /** Allowed group list; defaults to `OIDC_ALLOWED_GROUPS` when `env` is provided. */
  allowedGroups?: string[] | string;
  /** Group-to-role mapping; defaults to `OIDC_ROLE_MAPPING` when `env` is provided. */
  roleMapping?: Record<string, string> | string;
  /** Fallback role when no group matches; defaults to `OIDC_DEFAULT_ROLE` when `env` is provided. */
  defaultRole?: string | null;
  /** Whether the signing-in user would be the first user in the local store. */
  isFirstUser?: boolean;
  /** Promote the first user to `'admin'`; only active when `true` or `OIDC_FIRST_USER_ADMIN=true`. */
  firstUserAdmin?: boolean;
  /** Environment variables used when explicit settings are omitted. */
  env?: NodeJS.ProcessEnv;
}

export interface OidcAccessResult {
  allowed: boolean;
  role: string | null;
  reason: OidcAccessReason;
}

function resolveAllowedGroups(raw: string[] | string | undefined, env?: NodeJS.ProcessEnv): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => item.trim()).filter(Boolean);
  }
  const value = raw !== undefined ? raw : env ? getEnvOrFile('OIDC_ALLOWED_GROUPS', env) : undefined;
  if (!value) return [];
  return value
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveRoleMapping(
  raw: Record<string, string> | string | undefined,
  env?: NodeJS.ProcessEnv,
): Record<string, string> {
  if (typeof raw === 'string') return parseRoleMapping(raw);
  if (raw !== undefined) return raw;
  return env ? parseRoleMapping(getEnvOrFile('OIDC_ROLE_MAPPING', env)) : {};
}

function resolveDefaultRole(raw: string | null | undefined, env?: NodeJS.ProcessEnv): string | undefined {
  if (raw !== undefined) {
    return raw === null ? undefined : raw.trim() || undefined;
  }
  return env ? getEnvOrFile('OIDC_DEFAULT_ROLE', env)?.trim() || undefined : undefined;
}

function resolveFirstUserAdmin(raw: boolean | undefined, env?: NodeJS.ProcessEnv): boolean {
  if (raw !== undefined) return Boolean(raw);
  return env ? getEnvOrFile('OIDC_FIRST_USER_ADMIN', env)?.trim().toLowerCase() === 'true' : false;
}

/**
 * Decides whether an OIDC user may sign in and which role they receive.
 *
 * Evaluation order:
 * 1. `OIDC_ALLOWED_GROUPS` (when non-empty, at least one group must match).
 * 2. `OIDC_FIRST_USER_ADMIN=true` + `isFirstUser` -> `'admin'`.
 * 3. `OIDC_ROLE_MAPPING` (`'admin'` wins over other mapped roles regardless of group order).
 * 4. `OIDC_DEFAULT_ROLE` (when non-empty).
 * 5. Otherwise denied (`no_role`).
 */
export function resolveOidcAccess(
  claims: Record<string, unknown>,
  settings: OidcAccessSettings = {},
): OidcAccessResult {
  const groupsClaim =
    settings.groupsClaim?.trim() ||
    (settings.env ? getEnvOrFile('OIDC_GROUPS_CLAIM', settings.env)?.trim() : undefined) ||
    'groups';
  const groups = extractGroups(claims, groupsClaim);
  const allowedGroups = resolveAllowedGroups(settings.allowedGroups, settings.env);

  if (allowedGroups.length > 0 && !groups.some((group) => allowedGroups.includes(group))) {
    return { allowed: false, role: null, reason: 'group_not_allowed' };
  }

  if (settings.isFirstUser === true && resolveFirstUserAdmin(settings.firstUserAdmin, settings.env)) {
    return { allowed: true, role: 'admin', reason: 'first_user_admin' };
  }

  const roleMapping = resolveRoleMapping(settings.roleMapping, settings.env);
  const mappedRoles: string[] = [];
  for (const group of groups) {
    const mapped = roleMapping[group];
    if (typeof mapped === 'string' && mapped.trim() !== '') {
      mappedRoles.push(mapped.trim());
    }
  }

  if (mappedRoles.length > 0) {
    const role = mappedRoles.includes('admin') ? 'admin' : mappedRoles[0]!;
    return { allowed: true, role, reason: 'mapped_role' };
  }

  const defaultRole = resolveDefaultRole(settings.defaultRole, settings.env);
  if (defaultRole) {
    return { allowed: true, role: defaultRole, reason: 'default_role' };
  }

  return { allowed: false, role: null, reason: 'no_role' };
}

/**
 * Derives a service role from API-key scopes.
 *
 * Returns `'admin'` only when `scopes` explicitly includes `'<service>:admin'`.
 */
export function deriveKeyRole(scopes: readonly string[] | undefined | null, service: string): LocalUserRole {
  const normalizedService = typeof service === 'string' ? service.trim() : '';
  if (!normalizedService || !Array.isArray(scopes) || scopes.length === 0) {
    return 'user';
  }
  return scopes.includes(`${normalizedService}:admin`) ? 'admin' : 'user';
}
