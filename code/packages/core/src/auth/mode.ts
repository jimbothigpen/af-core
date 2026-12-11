/**
 * Authentication-mode resolution for `@agent-fabric/core/auth`.
 *
 * Services must not silently become "anonymous admin" when OIDC is disabled.
 * `resolveAuthMode` states exactly why authentication is (or is not) required,
 * and `requireAuthConfigured` turns "nothing configured" into a boot failure
 * unless the operator opted into an explicitly open development mode.
 */

import { hasLocalUserSource, isLocalAdminEnabled } from './local.js';
import { isLocalLoginEnabled } from './login.js';

/** Env var that opts a deployment into anonymous admin (development only). */
export const AUTH_MODE_ENV = 'AUTH_MODE';

/** Auth modes: `required` (default) or explicit `open-dev`. */
export type AuthMode = 'required' | 'open-dev';

export class AuthConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigurationError';
  }
}

export interface AuthModeOptions {
  /** Whether the service has OIDC configured and enabled. */
  oidcEnabled: boolean;
  /** Whether a service-owned local user store is available (e.g. `local_users`). */
  localUserSource?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Warning sink for open-dev mode; defaults to `console.warn`. */
  warn?: (message: string) => void;
}

export interface AuthModeResolution {
  mode: AuthMode;
  /** True when OIDC or a local credential source is available. */
  configured: boolean;
  /** Why the mode was chosen. */
  reason: 'oidc' | 'local-user' | 'open-dev' | 'unconfigured';
  oidcEnabled: boolean;
  /** Runtime `LOCAL_LOGIN_ENABLED` flag. */
  localEnabled: boolean;
  /** Runtime `LOCAL_ADMIN_ENABLED` flag. */
  localAdminEnabled: boolean;
  /** Env break-glass admin configured (and enabled). */
  localAdminConfigured: boolean;
  /** Effective local credential source (store or env admin). */
  localUserSource: boolean;
}

/** True when `AUTH_MODE=open-dev` is set explicitly. */
export function isOpenDevMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[AUTH_MODE_ENV] ?? '').trim().toLowerCase() === 'open-dev';
}

let warnedOpenDev = false;

/**
 * Resolves the authentication mode without throwing.
 *
 * Order: explicit `AUTH_MODE=open-dev` → OIDC → local credential source →
 * unconfigured. `configured: false` is the dangerous state callers must handle
 * (normally by failing boot via {@link requireAuthConfigured}).
 */
export function resolveAuthMode(options: AuthModeOptions): AuthModeResolution {
  const env = options.env ?? process.env;
  const localEnabled = isLocalLoginEnabled(env);
  const localAdminEnabled = isLocalAdminEnabled(env);
  const localAdminConfigured = hasLocalUserSource(env);
  const localUserSource = options.localUserSource ?? localAdminConfigured;

  if (isOpenDevMode(env)) {
    if (!warnedOpenDev) {
      warnedOpenDev = true;
      (options.warn ?? ((message: string) => console.warn(message)))(
        `AUTH_MODE=open-dev: authentication is DISABLED and anonymous callers are administrators. Never use this in a public or corporate deployment.`,
      );
    }
    return {
      mode: 'open-dev',
      configured: false,
      reason: 'open-dev',
      oidcEnabled: options.oidcEnabled,
      localEnabled,
      localAdminEnabled,
      localAdminConfigured,
      localUserSource,
    };
  }

  const hasLocal = localEnabled && localUserSource;
  return {
    mode: 'required',
    configured: options.oidcEnabled || hasLocal,
    reason: options.oidcEnabled ? 'oidc' : hasLocal ? 'local-user' : 'unconfigured',
    oidcEnabled: options.oidcEnabled,
    localEnabled,
    localAdminEnabled,
    localAdminConfigured,
    localUserSource,
  };
}

/**
 * Resolves the auth mode and throws when nothing can authenticate a caller.
 *
 * Call this at boot. A deployment with neither OIDC nor local credentials must
 * set `AUTH_MODE=open-dev` explicitly (which logs loudly) or fail fast.
 */
export function requireAuthConfigured(options: AuthModeOptions): AuthModeResolution {
  const resolution = resolveAuthMode(options);
  if (resolution.configured || resolution.mode === 'open-dev') return resolution;
  throw new AuthConfigurationError(
    'No authentication is configured: enable OIDC (OIDC_ENABLED=true with issuer/client) or set LOCAL_ADMIN_* credentials. ' +
      `Set ${AUTH_MODE_ENV}=open-dev only for an isolated development deployment.`,
  );
}

/** True when local login is enabled and at least one local credential exists. */
export function hasLocalAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  return isLocalLoginEnabled(env) && isLocalAdminEnabled(env) && hasLocalUserSource(env);
}