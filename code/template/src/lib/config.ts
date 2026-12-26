/**
 * Normalized Agent Fabric service configuration (docs/ARCHITECTURE.md §3).
 *
 * Every `af-*` service reads the same env contract so one Dockerfile, one
 * entrypoint, and one verification gate work across the suite.
 */

import { getEnvBool, getEnvInt, getEnvOrFile } from '@agent-fabric/core/config';
import pkg from '../../package.json';

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function resolveDbBackend(raw: string | undefined, databaseUrl: string | undefined): 'postgres' | 'sqlite' {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return databaseUrl ? 'postgres' : 'sqlite';
  }
  switch (trimmed.toLowerCase()) {
    case 'postgres':
    case 'postgresql':
    case 'pg':
      return 'postgres';
    case 'sqlite':
      return 'sqlite';
    default:
      throw new Error(`Invalid DB_BACKEND: "${trimmed}" (expected postgres, postgresql, pg, or sqlite)`);
  }
}

export interface ServiceConfig {
  /** Short service id (e.g. `af-template`); used in cookies, logs, and audit rows. */
  service: string;
  version: string;
  port: number;
  hostname: string;
  /** Public base URL (no trailing slash) used for cookies/OIDC redirects. */
  publicUrl: string;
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
  ai: {
    baseUrl?: string;
    apiKey?: string;
  };
}

/** Reads the normalized env contract for a service (defaults to `af-template`). */
export function loadServiceConfig(service = 'af-template', version = pkg.version): ServiceConfig {
  const publicUrlRaw = getEnvOrFile('PUBLIC_URL') ?? `http://localhost:${getEnvInt('PORT', 3000)}`;
  const databaseUrl = getEnvOrFile('DATABASE_URL');
  const dbBackend = resolveDbBackend(getEnvOrFile('DB_BACKEND'), databaseUrl);

  return {
    service,
    version,
    port: getEnvInt('PORT', 3000),
    hostname: getEnvOrFile('HOSTNAME') ?? '0.0.0.0',
    publicUrl: trimSlash(publicUrlRaw),
    dataDir: getEnvOrFile('DATA_DIR') ?? '/data',
    isProduction: getEnvOrFile('NODE_ENV') === 'production',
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
    ai: {
      baseUrl: getEnvOrFile('OPENAI_BASE_URL'),
      apiKey: getEnvOrFile('OPENAI_API_KEY'),
    },
  };
}
