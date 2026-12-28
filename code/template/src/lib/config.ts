/**
 * Normalized Agent Fabric service configuration (docs/ARCHITECTURE.md §3).
 *
 * Every `af-*` service reads the same env contract so one Dockerfile, one
 * entrypoint, and one verification gate work across the suite.
 */

import { getEnvBool, getEnvInt, getEnvOrFile } from '@agent-fabric/core/config';
import { defineServiceEnv, type EnvTable } from '@agent-fabric/core/contract';
import { resolveBackend } from '@agent-fabric/core/db';
import { createLogger } from '@agent-fabric/core/ops';
import pkg from '../../package.json';

export const templateEnvTable = {
  AF_TEMPLATE_STATES_PAGE: {
    type: 'bool',
    default: false,
    secret: false,
    description: 'Serve the /states reference gallery page',
  },
  AF_TEMPLATE_AUTH_COOKIE_SECURE: {
    type: 'bool',
    secret: false,
    description:
      'Override the Secure attribute on session cookies (set false for plain HTTP behind a local proxy in production)',
  },
} as const satisfies EnvTable;

/** Reads `af-template`-specific settings via `defineServiceEnv`. */
export function readTemplateEnv(env: NodeJS.ProcessEnv = process.env) {
  return defineServiceEnv('af-template', templateEnvTable, { env }).values;
}

const MISSING_PUBLIC_URL_WARNED_KEY = Symbol.for('af-template.missingPublicUrlWarned');

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

export interface ServiceConfig {
  /** Short service id (e.g. `af-template`); used in cookies, logs, and audit rows. */
  service: string;
  version: string;
  port: number;
  hostname: string;
  /** Public base URL (no trailing slash) used for cookies/OIDC redirects; undefined in production when `PUBLIC_URL` is unset. */
  publicUrl?: string;
  dataDir: string;
  isProduction: boolean;
  /** True when infra-managed config must not be mutated from the UI. */
  infraConfigLocked: boolean;
  /** Resolved database mode. */
  dbBackend: 'postgres' | 'sqlite';
  databaseUrl?: string;
  databaseReadUrl?: string;
  /** Encryption key for `enc:v1:` secrets (raw hex or passphrase). */
  appEncryptionKey?: string;
  sessionSecret?: string;
  oidc: {
    enabled: boolean;
    issuer?: string;
    clientId?: string;
    clientSecret?: string;
    scopes: string;
  };
  /** MCP calls a minute per caller; `0` turns the limit off. */
  mcpRateLimitRpm: number;
  ai: {
    baseUrl?: string;
    apiKey?: string;
  };
}

/** Reads the normalized env contract for a service (defaults to `af-template`). */
export function loadServiceConfig(service = 'af-template', version = pkg.version): ServiceConfig {
  const isProduction = getEnvOrFile('NODE_ENV') === 'production';
  const configuredPublicUrl = getEnvOrFile('PUBLIC_URL')?.trim() || undefined;
  if (isProduction && !configuredPublicUrl) {
    const shared = globalThis as typeof globalThis & { [MISSING_PUBLIC_URL_WARNED_KEY]?: boolean };
    if (!shared[MISSING_PUBLIC_URL_WARNED_KEY]) {
      shared[MISSING_PUBLIC_URL_WARNED_KEY] = true;
      createLogger(service, { fields: { version } }).warn(
        'PUBLIC_URL is not set in production; session cookies default to Secure unless AF_TEMPLATE_AUTH_COOKIE_SECURE=false',
        { envVar: 'PUBLIC_URL' },
      );
    }
  }
  const publicUrlRaw = configuredPublicUrl ?? (isProduction ? undefined : `http://localhost:${getEnvInt('PORT', 3000)}`);
  const databaseUrl = getEnvOrFile('DATABASE_URL');
  const dbBackend = resolveBackend(process.env, { databaseUrl });

  return {
    service,
    version,
    port: getEnvInt('PORT', 3000),
    hostname: getEnvOrFile('HOSTNAME') ?? '0.0.0.0',
    publicUrl: publicUrlRaw ? trimSlash(publicUrlRaw) : undefined,
    dataDir: getEnvOrFile('DATA_DIR') ?? '/data',
    isProduction,
    infraConfigLocked: getEnvBool('INFRA_CONFIG_LOCKED', false),
    dbBackend,
    databaseUrl,
    databaseReadUrl: getEnvOrFile('DATABASE_READ_URL'),
    appEncryptionKey: getEnvOrFile('APP_ENCRYPTION_KEY'),
    sessionSecret: getEnvOrFile('AUTH_SESSION_SECRET'),
    oidc: {
      enabled: getEnvBool('OIDC_ENABLED', false),
      issuer: getEnvOrFile('OIDC_ISSUER'),
      clientId: getEnvOrFile('OIDC_CLIENT_ID'),
      clientSecret: getEnvOrFile('OIDC_CLIENT_SECRET'),
      scopes: getEnvOrFile('OIDC_SCOPES') ?? 'openid profile email',
    },
    mcpRateLimitRpm: getEnvInt('MCP_RATE_LIMIT_RPM', 120),
    ai: {
      baseUrl: getEnvOrFile('OPENAI_BASE_URL'),
      apiKey: getEnvOrFile('OPENAI_API_KEY'),
    },
  };
}
