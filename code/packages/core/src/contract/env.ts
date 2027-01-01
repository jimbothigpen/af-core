import { serviceEnvPrefix } from '../ai/roles.js';
import { getEnvBool, getEnvInt, getEnvOrFile } from '../config/env.js';

/**
 * The contract for settings: one list of the environment variables of core and
 * models, and the same form for the settings a service adds.
 */

export type EnvType = 'string' | 'int' | 'bool';

export interface EnvSpec {
  type: EnvType;
  /** Value used when the variable is unset. Absent when there is none or when it depends on other settings. */
  default?: string | number | boolean;
  /** Secrets never appear with a value in generated text. */
  secret: boolean;
  /** One line. */
  description: string;
  /** Named here for services; core itself does not read it. */
  declaredOnly?: boolean;
}

export type EnvTable = Readonly<Record<string, EnvSpec>>;

type ValueOfType<T extends EnvType> = T extends 'int' ? number : T extends 'bool' ? boolean : string;

/** The typed value of one setting; `undefined` is possible only without a default. */
export type EnvValue<S extends EnvSpec> = S extends { default: string | number | boolean }
  ? ValueOfType<S['type']>
  : ValueOfType<S['type']> | undefined;

type Extra = Pick<EnvSpec, 'default' | 'declaredOnly'>;

const spec = <T extends EnvType, E extends Extra>(type: T, secret: boolean, description: string, extra: E) => ({
  type,
  secret,
  description,
  ...extra,
});

function str(description: string): { type: 'string'; secret: boolean; description: string };
function str<E extends Extra>(description: string, extra: E): { type: 'string'; secret: boolean; description: string } & E;
function str(description: string, extra: Extra = {}) {
  return spec('string', false, description, extra);
}
const secret = (description: string) => spec('string', true, description, {});
function int(description: string): { type: 'int'; secret: boolean; description: string };
function int<E extends Extra>(description: string, extra: E): { type: 'int'; secret: boolean; description: string } & E;
function int(description: string, extra: Extra = {}) {
  return spec('int', false, description, extra);
}
function bool(description: string): { type: 'bool'; secret: boolean; description: string };
function bool<E extends Extra>(description: string, extra: E): { type: 'bool'; secret: boolean; description: string } & E;
function bool(description: string, extra: Extra = {}) {
  return spec('bool', false, description, extra);
}

const entries = {
  // Application and build
  NODE_ENV: str('Node environment; production turns on the strict checks'),
  AF_TEST_ALLOW_LOCAL_STATE: bool('Tests only: allows SQLite and local blob storage with NODE_ENV=production; warned at start and reported by /api/ready. Never set it in a deployment', { default: false }),
  PUBLIC_URL: str('Public base URL of the service'),
  DATA_DIR: str('Development and tests only: directory below which SQLite and local files are stored (default: working directory)'),
  AF_BOOTSTRAP_PATH: str('Path of a bootstrap.json from an earlier release, read once to import it into the database and never written; overrides XDG_CONFIG_HOME and HOME'),
  HOME: str('Only locates an old .config/agent-fabric/bootstrap.json to import when AF_BOOTSTRAP_PATH and XDG_CONFIG_HOME are unset (default: os.homedir()); nothing is written there'),
  XDG_CONFIG_HOME: str('Only locates an old agent-fabric/bootstrap.json to import when AF_BOOTSTRAP_PATH is unset; overrides HOME/.config'),
  UI_ENABLED: bool('Serve the web interface', { default: true }),
  DOCKER: str('Any value makes the default Ollama address point at the container host'),
  SERVICE_VERSION: str('Version reported by the service; wins over BUILD_VERSION'),
  LOG_LEVEL: str('Lowest level that is logged: debug, info, warn or error', { default: 'info' }),
  BUILD_VERSION: str('Version of the build (default: from package.json)'),
  BUILD_ID: str('Build identifier; wins over BUILD_TAG'),
  BUILD_TAG: str('Tag of the build'),
  GIT_COMMIT: str('Source commit of the build'),
  HA_MODE: bool('High-availability mode', { default: false }),
  REPLICAS: int('Number of replicas of the service', { default: 1 }),
  INFRA_CONFIG_LOCKED: bool('Refuse changes to infrastructure settings at run time', { default: false }),

  // Database
  DB_BACKEND: str('postgres or sqlite (default: from the database address)'),
  DATABASE_URL: secret('PostgreSQL address; wins over the old DATABASE_* address parts'),
  DATABASE_READ_URL: secret('PostgreSQL address of a read replica'),
  DB_HOST: str('PostgreSQL host, when DATABASE_URL is not set'),
  PGHOST: str('PostgreSQL host the pg driver uses when the connection settings name none', { declaredOnly: true }),
  DB_PORT: int('PostgreSQL port, when DATABASE_URL is not set'),
  DB_NAME: str('PostgreSQL database, when DATABASE_URL is not set'),
  DB_USER: str('PostgreSQL user, when DATABASE_URL is not set'),
  DB_PASSWORD: secret('PostgreSQL password, when DATABASE_URL is not set'),
  DB_SSL: str('TLS mode: disable, require or verify-full'),
  DB_SSL_CA_FILE: str('Path of the CA certificate for the database'),
  DB_POOL_MAX: int('Largest number of pooled connections', { default: 10 }),
  DB_CONNECT_TIMEOUT_MS: int('Time limit for a connection', { default: 10_000 }),
  DB_IDLE_TIMEOUT_MS: int('Time after which an idle connection is closed', { default: 30_000 }),
  DB_STATEMENT_TIMEOUT_MS: int('Time limit for a statement; 0 sets none', { default: 0 }),
  PGVECTOR_DIMS: int('Dimensions of the pgvector columns', { declaredOnly: true }),
  TEST_DATABASE_URL: secret('PostgreSQL address used by the test helpers'),

  // Sign-in and sessions
  AUTH_MODE: str('required, or open-dev for development without sign-in', { default: 'required' }),
  AUTH_OPEN_DEV_ALLOW_REMOTE: bool('Allow open-dev on a bind address that is not loopback', { default: false }),
  AUTH_SESSION_SECRET: secret('Key that signs sessions'),
  AUTH_SESSION_SECRET_PREVIOUS: secret('Previous session key, accepted during a rotation'),
  AUTH_SESSION_MAX_AGE_SECONDS: int('Lifetime of a session', { default: 604_800 }),
  TRUST_PROXY: str('Trusted proxies: number of hops or address list', { default: '0' }),
  LOCAL_LOGIN_ENABLED: bool('Sign-in with local users', { default: true }),
  LOCAL_LOGIN_RPM: int('Login attempts per caller and window', { default: 10 }),
  LOCAL_LOGIN_GLOBAL_RPM: int('Login attempts of all callers per window', { default: 100 }),
  LOCAL_LOGIN_WINDOW_MS: int('Length of the login rate-limit window', { default: 60_000 }),
  LOCAL_ADMIN_ENABLED: bool('Allow the administrator from the environment', { default: true }),
  LOCAL_ADMIN_USERNAME: str('User name of the administrator from the environment'),
  LOCAL_ADMIN_PASSWORD_HASH: secret('Password hash of the administrator from the environment'),

  // OpenID Connect
  OIDC_ENABLED: bool('Sign-in with OpenID Connect'),
  OIDC_ISSUER: str('Issuer URL'),
  OIDC_CLIENT_ID: str('Client id'),
  OIDC_CLIENT_SECRET: secret('Client secret'),
  OIDC_REDIRECT_URI: str('Redirect URI registered at the issuer'),
  OIDC_SCOPES: str('Requested scopes', { default: 'openid profile email' }),
  OIDC_USERNAME_CLAIM: str('Claim that holds the user name', { default: 'preferred_username', declaredOnly: true }),
  OIDC_GROUPS_CLAIM: str('Claim that holds the groups', { default: 'groups' }),
  OIDC_ROLE_MAPPING: str('Mapping of groups to roles'),
  OIDC_DEFAULT_ROLE: str('Role of a user whom no mapping gives one'),
  OIDC_ALLOWED_GROUPS: str('Groups that may sign in (default: all)'),
  OIDC_FIRST_USER_ADMIN: bool('Make the first user an administrator', { default: false }),

  // API keys and MCP
  AF_KEYS_URL: str('Address of af-keys for key introspection'),
  AF_KEYS_INTROSPECT_TOKEN: secret('Per-service credential for key introspection at af-keys'),
  AF_OAUTH_AUTHORIZATION_SERVER: str('Authorization server named in the protected-resource metadata'),
  MCP_ENABLED: bool('Serve the MCP address', { default: true }),
  MCP_RATE_LIMIT_RPM: int('MCP requests per caller and minute; 0 sets no limit', { default: 120, declaredOnly: true }),
  MCP_MAX_OUTPUT_CHARS: int('Character budget of MCP tool output, at least 200', { default: 24_000 }),
  AF_MCP_KEY: secret('API key of the af-mcp-events command'),
  AF_MCP_TOKEN: secret('Token of the af-mcp-events command, when AF_MCP_KEY is unset'),

  // Encryption and secrets
  APP_ENCRYPTION_KEY: secret('Key that encrypts stored secrets'),
  LDGR_ENCRYPTION_KEY: secret('Encryption key of af-ldgr data'),
  MSGS_ENCRYPTION_KEY: secret('Encryption key of af-msgs data'),
  TASK_ENCRYPTION_KEY: secret('Encryption key of af-task data'),
  SECRET_CHECK_MODE: str('enforce or warn for weak secrets (default: enforce in production)'),
  SECRETS_BACKEND: str('Secret store: openbao, sql or memory'),
  OPENBAO_ADDR: str('Address of OpenBao'),
  OPENBAO_TOKEN: secret('OpenBao token'),
  OPENBAO_ROLE_ID: secret('OpenBao AppRole role id'),
  OPENBAO_SECRET_ID: secret('OpenBao AppRole secret id'),
  OPENBAO_MOUNT: str('OpenBao secret mount', { default: 'secret' }),
  OPENBAO_APPROLE_MOUNT: str('OpenBao AppRole mount', { default: 'approle' }),
  OPENBAO_NAMESPACE: str('OpenBao namespace'),
  OPENBAO_TIMEOUT_MS: int('Time limit for OpenBao requests', { default: 10_000 }),
  OPENBAO_ALLOW_INSECURE_HTTP: bool('Allow OpenBao over plain HTTP', { default: false }),

  // Cache
  REDIS_BACKEND: str('memory, standalone or sentinel (default: from the addresses)'),
  REDIS_URL: secret('Redis address'),
  REDIS_SENTINELS: str('Sentinel hosts, host:port separated by commas'),
  REDIS_MASTER_NAME: str('Sentinel master name', { default: 'mymaster' }),
  REDIS_SENTINEL_USERNAME: str('Sentinel user'),
  REDIS_SENTINEL_PASSWORD: secret('Sentinel password'),
  REDIS_USERNAME: str('Redis user'),
  REDIS_PASSWORD: secret('Redis password'),
  REDIS_DB: int('Redis database number', { default: 0 }),
  REDIS_TLS: bool('Connect to Redis with TLS', { default: false }),
  REDIS_CA_FILE: str('Path of the CA certificate for Redis'),
  REDIS_KEY_PREFIX: str('Prefix of the Redis keys', { default: 'af:' }),
  REDIS_ENABLE_CLIENT_KEY_PREFIX: bool('Let the Redis client add the prefix', { default: false }),

  // File storage
  S3_ENABLED: bool('Store files in S3', { default: false }),
  S3_ENDPOINT: str('S3 endpoint'),
  S3_BUCKET: str('S3 bucket'),
  S3_REGION: str('S3 region', { default: 'us-east-1' }),
  S3_ACCESS_KEY: secret('S3 access key'),
  S3_ACCESS_KEY_ID: secret('S3 access key, when S3_ACCESS_KEY is unset'),
  S3_SECRET_KEY: secret('S3 secret key'),
  S3_SECRET_ACCESS_KEY: secret('S3 secret key, when S3_SECRET_KEY is unset'),
  S3_FORCE_PATH_STYLE: bool('Path-style S3 addresses', { default: true }),

  // Outgoing requests
  OUTBOUND_ALLOW_PRIVATE: bool('Allow outgoing calls to private addresses', { default: true }),
  OUTBOUND_ALLOWED_HOSTS: str('Internal hosts that may be requested when private addresses are blocked'),
  SCRAPER_ALLOW_INTERNAL_URLS: bool('Deprecated; used when OUTBOUND_ALLOW_PRIVATE is unset'),
  SCRAPER_ALLOWED_INTERNAL_HOSTS: str('Deprecated; used when OUTBOUND_ALLOWED_HOSTS is unset'),

  // Traces
  OTEL_ENABLED: bool('Send traces (default: on when an endpoint is set)'),
  OTEL_EXPORTER_OTLP_ENDPOINT: str('OTLP endpoint'),
  OTEL_EXPORTER_OTLP_HEADERS: secret('Headers of the OTLP requests'),
  OTEL_SERVICE_NAME: str('Service name in traces'),

  // Models
  OPENAI_BASE_URL: str('Base URL of the OpenAI-compatible API'),
  OPENAI_API_KEY: secret('Key of the OpenAI-compatible API'),
  OPENAI_CUSTOM_HEADERS: secret('Extra request headers'),
  OPENAI_TIMEOUT_MS: int('Time limit for model requests', { default: 60_000 }),
  ANTHROPIC_API_KEY: secret('Anthropic key'),
  GEMINI_API_KEY: secret('Gemini key'),
  GROQ_API_KEY: secret('Groq key'),
  LEMONADE_BASE_URL: str('Base URL of Lemonade'),
  LEMONADE_API_KEY: secret('Lemonade key'),
  LM_STUDIO_BASE_URL: str('Base URL of LM Studio'),
  OLLAMA_BASE_URL: str('Base URL of Ollama'),
};

/** Every environment variable that core and models read, and those they name for services. */
export const coreEnv = (entries satisfies EnvTable) as typeof entries & EnvTable;

export type CoreEnvName = keyof typeof entries;

function readValue(name: string, entry: EnvSpec, env: NodeJS.ProcessEnv): string | number | boolean | undefined {
  const raw = getEnvOrFile(name, env);
  if (raw === undefined || raw.trim() === '') return entry.default;
  if (entry.type === 'int') return getEnvInt(name, 0, env);
  if (entry.type === 'bool') return getEnvBool(name, false, env);
  return raw;
}

/** Reads one core setting with its type and default. */
export function readCoreEnv<N extends CoreEnvName>(
  name: N,
  env: NodeJS.ProcessEnv = process.env,
): EnvValue<(typeof entries)[N]> {
  return readValue(name, entries[name], env) as EnvValue<(typeof entries)[N]>;
}

export interface DefineServiceEnvOptions {
  /** Environment to read; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Warning sink; defaults to `console.warn`. */
  warn?: (message: string) => void;
  /** Names with the service prefix that are read elsewhere, such as by a settings schema. */
  alsoKnown?: readonly string[];
}

export interface ServiceEnv<T extends EnvTable = EnvTable> {
  service: string;
  prefix: string;
  table: T;
  values: { [K in keyof T]: EnvValue<T[K]> };
}

/**
 * Declares and reads the settings of one service. Every name starts with the
 * service prefix (`af-xyz` gives `AF_XYZ_`), and `NAME_FILE` works for each.
 *
 * @example
 * ```ts
 * const { values } = defineServiceEnv('af-xyz', {
 *   AF_XYZ_LIMIT: { type: 'int', default: 5, secret: false, description: 'Upper limit' },
 * });
 * ```
 */
export function defineServiceEnv<const T extends EnvTable>(
  service: string,
  table: T,
  options: DefineServiceEnvOptions = {},
): ServiceEnv<T> {
  const env = options.env ?? process.env;
  const prefix = `${serviceEnvPrefix(service)}_`;
  const values: Record<string, unknown> = {};

  for (const [name, entry] of Object.entries(table)) {
    if (!name.startsWith(prefix) || name.length === prefix.length) {
      throw new Error(`Setting ${name} of ${service} must begin with ${prefix}`);
    }
    values[name] = readValue(name, entry, env);
  }

  const known = new Set([...Object.keys(table), ...(options.alsoKnown ?? [])]);
  const unknown = Object.keys(env).filter(
    (name) =>
      name.startsWith(prefix) &&
      !name.startsWith(`${prefix}ROLE_`) &&
      !known.has(name) &&
      !(name.endsWith('_FILE') && known.has(name.slice(0, -'_FILE'.length))),
  );
  if (unknown.length > 0) {
    const warn = options.warn ?? ((message: string) => console.warn(message));
    warn(`[env] unknown settings of ${service}: ${unknown.sort().join(', ')}`);
  }

  return { service, prefix, table, values: values as ServiceEnv<T>['values'] };
}

export interface EnvExampleOptions {
  /** Core settings to include, in this order; defaults to all. */
  core?: readonly CoreEnvName[];
}

export interface EnvExample {
  /** Content of `.env.example`; every line is a comment, so a copy changes nothing. */
  dotenv: string;
  /** Settings table for the README. */
  markdown: string;
}

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** Writes `.env.example` and the README table from the service table and the core table. */
export function envExample(service?: Pick<ServiceEnv, 'table'>, options: EnvExampleOptions = {}): EnvExample {
  const names = options.core ?? (Object.keys(entries) as CoreEnvName[]);
  const rows: [string, EnvSpec][] = [
    ...Object.entries(service?.table ?? {}),
    ...names.map((name): [string, EnvSpec] => [name, coreEnv[name]]),
  ];

  const dotenv = rows.map(([name, entry]) => {
    const note = entry.secret ? ` (secret; ${name}_FILE reads it from a file)` : '';
    const value = entry.secret ? '' : String(entry.default ?? '');
    return `# ${entry.description.replace(/\r?\n/g, ' ')}${note}\n# ${name}=${value}\n`;
  });

  const markdown = [
    '| Name | Type | Default | Secret | What it does |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(([name, entry]) => {
      const fallback = entry.secret || entry.default === undefined ? '' : `\`${cell(String(entry.default))}\``;
      return `| \`${name}\` | ${entry.type} | ${fallback} | ${entry.secret ? 'yes' : 'no'} | ${cell(entry.description)} |`;
    }),
  ];

  return { dotenv: dotenv.join('\n'), markdown: `${markdown.join('\n')}\n` };
}
