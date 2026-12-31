import { getEnvBool, getEnvOrFile } from '../config/env.js';
import { parseDefaultRole, parseRoleMapping } from './oidc.js';

/**
 * Why sign-in with OpenID Connect cannot tell users apart by group: `undefined`
 * when OIDC is off or a role mapping is set. `mapping` is the one a service
 * passes to sign-in itself, instead of `OIDC_ROLE_MAPPING`.
 */
export function oidcRoleMappingProblem(
  env: NodeJS.ProcessEnv = process.env,
  mapping?: Record<string, string> | string,
): string | undefined {
  try {
    if (!getEnvBool('OIDC_ENABLED', true, env)) return undefined;
    if (!getEnvOrFile('OIDC_ISSUER', env)?.trim() || !getEnvOrFile('OIDC_CLIENT_ID', env)?.trim()) return undefined;
    const roles = typeof mapping === 'object' ? mapping : parseRoleMapping(mapping ?? getEnvOrFile('OIDC_ROLE_MAPPING', env));
    if (Object.keys(roles).length > 0) return undefined;
    const fallback = parseDefaultRole(getEnvOrFile('OIDC_DEFAULT_ROLE', env));
    const effect = fallback ? `every user signing in gets the role '${fallback}'` : 'every user signing in is refused';
    return `OIDC is enabled without a role mapping, so ${effect}; set OIDC_ROLE_MAPPING (group=role,…)`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
