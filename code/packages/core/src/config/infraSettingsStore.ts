/**
 * The reading, saving, health checks and connection tests of
 * `createInfraSettingsRoutes` over a service's stored configuration. Nothing
 * here touches a disk: where values are kept is the service's `InfraStore`.
 *
 * Secret rules: `********` keeps the stored secret; a stored secret is never
 * carried to another server address, neither by a save nor by a test; an
 * address the environment sets cannot be cleared; a new S3 endpoint needs both
 * keys, so the AWS credentials of the host are never used for it.
 */

import { createRedisClient, probeRedis } from '../cache/client.js';
import { parseSentinelHosts, type RedisConnectionConfig } from '../cache/config.js';
import { createDbClient, findSslAddressParams, type DbClient } from '../db/client.js';
import { isPlainObject } from '../auth/util.js';
import { PublicError } from '../ops/errors.js';
import { testS3Config, type S3StorageConfig } from '../storage/index.js';
import { REDACTED } from './manager.js';
import type { InfraStatus, InfraTarget, InfraTestResult } from './infraSettingsRoutes.js';

export type InfraSection = Record<string, unknown>;

/** A service's infrastructure settings; a section it does not use is left out. */
export interface InfraConfig {
  version?: number;
  dbBackend?: string;
  postgres?: InfraSection;
  redis?: InfraSection;
  s3?: InfraSection;
}

export interface InfraStore {
  /** The environment's values, without anything saved. */
  environment: () => Promise<InfraConfig> | InfraConfig;
  /** The environment with the saved values over it, as the next start reads it. Defaults to `environment`. */
  saved?: () => Promise<InfraConfig> | InfraConfig;
  /** Persists the changed sections, secrets resolved. Without it the settings are read-only. */
  save?: (patch: Partial<InfraConfig>) => Promise<void> | void;
}

export interface InfraStoreOptions {
  store: InfraStore;
  /** The database client the service runs with; it is what the database check and test use. */
  database?: () => Promise<DbClient> | DbClient;
  /** Health checks that replace the defaults. Only `ok` leaves the server. */
  checks?: Partial<Record<keyof InfraStatus, () => Promise<{ ok: boolean }> | { ok: boolean }>>;
  /** Connection tests that replace the defaults; they get the resolved section. Only `ok` leaves the server. */
  testers?: Partial<Record<InfraTarget, (section: InfraSection) => Promise<{ ok: boolean }> | { ok: boolean }>>;
}

type Section = 'redis' | 's3';
const SECTIONS: readonly Section[] = ['redis', 's3'];

/** Fields that name the server, and fields that are sent to it. */
export const ADDRESS_FIELDS: Record<Section, readonly string[]> = {
  redis: ['url', 'host', 'port', 'sentinelHosts'],
  s3: ['endpoint'],
};
export const SECRET_FIELDS: Record<Section, readonly string[]> = {
  redis: ['password', 'sentinelPassword'],
  s3: ['accessKey', 'secretKey'],
};
const CHOICES: Record<string, readonly string[]> = {
  'redis.backend': ['memory', 'standalone', 'sentinel'],
};
const TIMEOUT_MS = 5_000;

const invalid = (message: string): PublicError => new PublicError(400, 'invalid_request', message);

function assertValue(name: string, value: unknown, current: unknown): void {
  if (typeof value !== typeof current || (typeof value === 'number' && !Number.isInteger(value))) {
    throw invalid(`Invalid value for ${name}`);
  }
  const choices = CHOICES[name];
  if (choices && !choices.includes(value as string)) {
    throw invalid(`Invalid value for ${name}: expected ${choices.join(', ')}`);
  }
}

/** Refuses the field combinations no Redis client can be built from, or that would connect to localhost unasked. */
function assertUsableRedis(section: InfraSection, current: InfraSection): void {
  const { backend, sentinelHosts } = section;
  const url = String(section.url ?? '').trim();
  const host = String(section.host ?? '').trim();
  if (backend === 'memory') return;
  if (url && host) throw invalid('Set redis.url or redis.host, not both');
  // A port alone means localhost, as the runtime reads it.
  const port = Number(section.port);
  const hasPort = Number.isInteger(port) && port > 0 && port <= 65_535;
  const hadAddress = [current.url, current.host].some((value) => String(value ?? '').trim());
  if (backend === 'standalone' && !url && !host && (!hasPort || hadAddress)) {
    throw invalid('Enter redis.url: the standalone backend needs a server address');
  }
  if (backend === 'sentinel' || (!backend && sentinelHosts)) {
    try {
      parseSentinelHosts(String(sentinelHosts ?? ''));
    } catch {
      throw invalid('Enter redis.sentinelHosts as host:port entries separated by commas for the sentinel backend');
    }
  }
}

/** The saved section with `incoming` applied, or an error naming the secret rule it breaks. */
function resolveSection(name: Section, incoming: unknown, saved: InfraConfig, env: InfraConfig): InfraSection {
  if (!isPlainObject(incoming)) throw invalid(`${name} must be a JSON object`);
  const current: InfraSection = saved[name] ?? {};
  const next = { ...current };
  for (const [key, value] of Object.entries(incoming)) {
    if (!Object.hasOwn(current, key)) throw invalid(`Unknown field ${name}.${key}`);
    if (value === REDACTED) continue;
    assertValue(`${name}.${key}`, value, current[key]);
    next[key] = value;
  }
  const cleared = ADDRESS_FIELDS[name].find((key) => next[key] === '' && Boolean(env[name]?.[key]));
  if (cleared) throw invalid(`${name}.${cleared} is set by the environment and cannot be cleared`);
  const moved = ADDRESS_FIELDS[name].some((key) => next[key] !== current[key]);
  const reused = SECRET_FIELDS[name].some(
    (key) => current[key] && (incoming[key] === undefined || incoming[key] === REDACTED),
  );
  if (moved && reused) throw invalid(`Enter the ${name} secrets again when you change the server address`);
  if (name === 'redis') assertUsableRedis(next, current);
  // Without both keys the S3 client signs with the AWS credentials of this host.
  if (name === 's3' && next.enabled && next.endpoint && (moved || !current.enabled) && !(next.accessKey && next.secretKey)) {
    throw invalid('Enter both s3 keys for a new S3 endpoint');
  }
  return next;
}

/** Whether `sent` differs from the configured section; `********` stands for the configured value. */
const differs = (sent: InfraSection, current: InfraSection): boolean =>
  Object.entries(sent).some(([key, value]) => value !== REDACTED && value !== current[key]);

const redisConfigured = (section: InfraSection | undefined): section is InfraSection =>
  Boolean(section && (section.backend || section.url || section.sentinelHosts));

async function testRedis(section: InfraSection): Promise<{ ok: boolean }> {
  const backend = section.backend || (section.sentinelHosts ? 'sentinel' : 'standalone');
  if (backend === 'memory') return { ok: true };
  const client = createRedisClient({ ...section, backend } as RedisConnectionConfig, {
    overrides: { maxRetriesPerRequest: 1, retryStrategy: () => null, sentinelRetryStrategy: () => null },
    log: () => undefined,
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      probeRedis(client),
      new Promise<{ ok: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false }), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    client?.disconnect();
  }
}

/** `url`, or an address made of the parts. */
function postgresUrl(section: InfraSection): string {
  if (section.url) return String(section.url);
  const part = (value: unknown): string => encodeURIComponent(String(value ?? ''));
  const password = section.password ? `:${part(section.password)}` : '';
  const auth = section.user ? `${part(section.user)}${password}@` : '';
  return `postgresql://${auth}${section.host || 'localhost'}:${section.port || 5432}/${part(section.database)}`;
}

async function testPostgres(section: InfraSection, nodeEnv: string | undefined): Promise<{ ok: boolean }> {
  const databaseUrl = postgresUrl(section);
  const { sslMode } = section;
  const ssl = sslMode === 'disable' ? false : { rejectUnauthorized: sslMode !== 'require' };
  const client = await createDbClient({
    backend: 'postgres',
    databaseUrl,
    useReadReplica: false,
    // Only the settings under test: no DB_* of this process, and no HA check.
    env: { NODE_ENV: nodeEnv } as NodeJS.ProcessEnv,
    assertHa: false,
    // An `ssl` option is refused beside SSL parameters in the URL.
    pool: {
      max: 1,
      connectTimeoutMs: TIMEOUT_MS,
      ...(!sslMode || findSslAddressParams(databaseUrl).length > 0 ? {} : { ssl }),
    },
    onPoolError: () => undefined,
  });
  try {
    if (client.backend !== 'postgres') return { ok: false };
    await client.pool.query('SELECT 1');
    return { ok: true };
  } finally {
    try {
      await client.close();
    } catch {
      // The outcome of the test stands.
    }
  }
}

async function pingClient(client: DbClient): Promise<{ ok: boolean }> {
  if (client.backend === 'postgres') await client.pool.query('SELECT 1');
  else client.sqlite.prepare('SELECT 1').get();
  return { ok: true };
}

export function createStoreHandlers(
  options: InfraStoreOptions & {
    env: NodeJS.ProcessEnv;
    onError: (error: unknown, step: 'read' | 'test') => void;
  },
) {
  const { store, database, checks = {}, testers = {}, env, onError } = options;
  const saved = async (): Promise<InfraConfig> => (store.saved ?? store.environment)();

  /** Error texts may name hosts or credentials, so only the outcome leaves. */
  async function probe(step: 'read' | 'test', check: () => Promise<{ ok: boolean }> | { ok: boolean }) {
    try {
      return { ok: (await check()).ok === true };
    } catch (error) {
      onError(error, step);
      return { ok: false };
    }
  }

  return {
    async getConfig(): Promise<Record<string, unknown>> {
      const { postgres, ...rest } = await saved();
      return { ...rest, ...(postgres ? { database: postgres } : {}) };
    },

    async saveConfig(body: Record<string, unknown>): Promise<void> {
      const [current, environment] = [await saved(), await store.environment()];
      const patch: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(body)) {
        const section = SECTIONS.find((known) => known === name);
        if (section) patch[section] = resolveSection(section, value, current, environment);
        else if (name === 'version') {
          assertValue(name, value, current.version);
          patch[name] = value;
        } else throw invalid(`Unknown field ${name}`);
      }
      await store.save!(patch as Partial<InfraConfig>);
    },

    async healthCheck(includeDatabase: boolean): Promise<InfraStatus> {
      const config = await saved();
      const databaseCheck = checks.database ?? (database && (async () => pingClient(await database())));
      const redisCheck = checks.redis ?? (redisConfigured(config.redis) && config.redis.backend !== 'memory' ? () => testRedis(config.redis!) : undefined);
      const storageCheck =
        checks.storage ??
        (config.s3?.enabled ? () => testS3Config(config.s3 as unknown as S3StorageConfig) : undefined);
      const run = async (check: typeof databaseCheck, unused: string) =>
        check ? probe('read', check) : { message: unused };
      const [databaseStatus, redis, storage] = await Promise.all([
        includeDatabase ? run(databaseCheck, 'Not checked') : undefined,
        run(redisCheck, 'Not configured'),
        run(storageCheck, 'Not used'),
      ]);
      return { database: databaseStatus, redis, storage };
    },

    async testTarget(target: InfraTarget, sent: Record<string, unknown> = {}): Promise<InfraTestResult> {
      const current = await saved();
      let check: () => Promise<{ ok: boolean }> | { ok: boolean };
      if (target === 'postgres') {
        // The route sends no values: the database is tested as configured.
        const section = current.postgres;
        if (!section || (current.dbBackend && current.dbBackend !== 'postgres')) {
          return { ok: false, error: 'PostgreSQL is not configured' };
        }
        check = async () => {
          if (testers.postgres) return testers.postgres(section);
          return database ? pingClient(await database()) : testPostgres(section, env.NODE_ENV);
        };
      } else {
        const configured = current[target];
        if (!store.save && differs(sent, configured ?? {})) {
          return { ok: false, error: 'Only the configured connection can be tested' };
        }
        if (target === 'redis' && !redisConfigured(configured)) return { ok: false, error: 'Redis is not configured' };
        if (!configured) return { ok: false, error: 'Object storage is not enabled' };
        let section: InfraSection;
        try {
          section = resolveSection(target, sent, current, await store.environment());
        } catch (error) {
          if (error instanceof PublicError) return { ok: false, error: error.message };
          throw error;
        }
        if (target === 's3' && !testers.s3 && !section.enabled) return { ok: false, error: 'Object storage is not enabled' };
        const custom = testers[target];
        check = () =>
          custom ? custom(section) : target === 'redis' ? testRedis(section) : testS3Config(section as unknown as S3StorageConfig);
      }
      const result = await probe('test', check);
      return result.ok ? result : { ok: false, error: 'Connection failed' };
    },
  };
}
