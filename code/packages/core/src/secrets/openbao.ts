import { ENCRYPTED_PREFIX, decryptSecret, type EncryptionOptions } from '../config/crypto.js';
import { getEnvBool, getEnvOrFile } from '../config/env.js';
import {
  SecretStoreError,
  isBaoRef,
  parseBaoRef,
  parseRelativeSecretPath,
  type SecretStore,
  type SecretStoreHealth,
} from './types.js';

export const DEFAULT_OPENBAO_MOUNT = 'secret';
export const DEFAULT_OPENBAO_APPROLE_MOUNT = 'approle';
export const DEFAULT_OPENBAO_TIMEOUT_MS = 10_000;
const DEFAULT_RENEW_MARGIN_SECONDS = 60;
const DEFAULT_SECRET_FIELD = 'value';

const HEALTHY_SYS_HEALTH_STATUSES = new Set([200, 429, 472, 473]);

export interface OpenBaoConfig {
  addr: string;
  token?: string;
  roleId?: string;
  secretId?: string;
  mount: string;
  approleMount: string;
  namespace?: string;
  allowInsecureHttp: boolean;
  timeoutMs: number;
}

export interface OpenBaoSecretStoreOptions extends OpenBaoConfig {
  /** Custom `fetch` implementation for deterministic tests. */
  fetchImpl?: typeof fetch;
  /** Clock injection (epoch milliseconds) for deterministic renewal tests. */
  now?: () => number;
  /** Renew AppRole token when remaining TTL is within this margin in seconds (default: 60). */
  renewMarginSeconds?: number;
  /** Default KV field name used by `get(key)` / `set(key, value)` when no `#field` is specified (default: `'value'`). */
  defaultField?: string;
  /** Optional encryption options used if `resolveRef` receives an `enc:v1:` value. */
  encryptionOptions?: EncryptionOptions;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function normalizeMount(mount: string, name: string): string {
  const trimmed = mount.trim().replace(/^\/+|\/+$/g, '');
  const segments = parseRelativeSecretPath(trimmed, { label: name });
  return segments.join('/');
}

/**
 * Validates an {@link OpenBaoConfig} and returns a normalized copy.
 * Fails closed with {@link SecretStoreError} (`invalid_config`) on invalid URLs,
 * insecure non-loopback HTTP, embedded URL credentials, or missing auth credentials.
 */
export function validateOpenBaoConfig(config: OpenBaoConfig): OpenBaoConfig {
  const rawAddr = config.addr.trim();
  if (!rawAddr) {
    throw new SecretStoreError('invalid_config', 'OPENBAO_ADDR must not be empty');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawAddr);
  } catch (error) {
    throw new SecretStoreError('invalid_config', 'OPENBAO_ADDR must be a valid URL', { cause: error });
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new SecretStoreError('invalid_config', 'OPENBAO_ADDR must not contain embedded credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new SecretStoreError('invalid_config', 'OPENBAO_ADDR must not contain query parameters or fragments');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SecretStoreError('invalid_config', 'OPENBAO_ADDR must use https:// or http://');
  }

  const allowInsecureHttp = Boolean(config.allowInsecureHttp);
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname) && !allowInsecureHttp) {
    throw new SecretStoreError(
      'invalid_config',
      'OPENBAO_ADDR must use https:// for non-loopback hosts unless OPENBAO_ALLOW_INSECURE_HTTP=true',
    );
  }

  const token = config.token?.trim() || undefined;
  const roleId = config.roleId?.trim() || undefined;
  const secretId = config.secretId?.trim() || undefined;
  const hasAppRole = Boolean(roleId && secretId);

  if ((roleId && !secretId) || (!roleId && secretId)) {
    throw new SecretStoreError(
      'invalid_config',
      'OpenBao AppRole authentication requires both OPENBAO_ROLE_ID and OPENBAO_SECRET_ID',
    );
  }
  if (!token && !hasAppRole) {
    throw new SecretStoreError(
      'invalid_config',
      'OpenBao configuration requires OPENBAO_TOKEN or both OPENBAO_ROLE_ID and OPENBAO_SECRET_ID',
    );
  }

  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) {
    throw new SecretStoreError('invalid_config', 'OPENBAO_TIMEOUT_MS must be a positive number');
  }

  const mount = normalizeMount(config.mount || DEFAULT_OPENBAO_MOUNT, 'OPENBAO_MOUNT');
  const approleMount = normalizeMount(
    config.approleMount || DEFAULT_OPENBAO_APPROLE_MOUNT,
    'OPENBAO_APPROLE_MOUNT',
  );
  const namespace = config.namespace?.trim() || undefined;

  return {
    addr: rawAddr.replace(/\/+$/, ''),
    ...(token ? { token } : {}),
    ...(roleId ? { roleId } : {}),
    ...(secretId ? { secretId } : {}),
    mount,
    approleMount,
    ...(namespace ? { namespace } : {}),
    allowInsecureHttp,
    timeoutMs: Math.floor(config.timeoutMs),
  };
}

/**
 * Resolves OpenBao configuration from `env` (`*_FILE`-aware via `getEnvOrFile`).
 * Returns `null` when `OPENBAO_ADDR` is unset or empty; throws
 * {@link SecretStoreError} (`invalid_config`) when `OPENBAO_ADDR` is set with invalid settings.
 */
export function resolveOpenBaoConfig(env: NodeJS.ProcessEnv = process.env): OpenBaoConfig | null {
  let rawAddr: string | undefined;
  try {
    rawAddr = getEnvOrFile('OPENBAO_ADDR', env);
  } catch (error) {
    throw new SecretStoreError(
      'invalid_config',
      error instanceof Error ? error.message : 'Failed to read OPENBAO_ADDR',
      { cause: error },
    );
  }

  if (rawAddr === undefined || rawAddr.trim() === '') {
    return null;
  }

  try {
    const token = getEnvOrFile('OPENBAO_TOKEN', env);
    const roleId = getEnvOrFile('OPENBAO_ROLE_ID', env);
    const secretId = getEnvOrFile('OPENBAO_SECRET_ID', env);
    const mount = getEnvOrFile('OPENBAO_MOUNT', env) || DEFAULT_OPENBAO_MOUNT;
    const approleMount = getEnvOrFile('OPENBAO_APPROLE_MOUNT', env) || DEFAULT_OPENBAO_APPROLE_MOUNT;
    const namespace = getEnvOrFile('OPENBAO_NAMESPACE', env);
    const allowInsecureHttp = getEnvBool('OPENBAO_ALLOW_INSECURE_HTTP', false, env);
    const rawTimeout = getEnvOrFile('OPENBAO_TIMEOUT_MS', env);
    const trimmedTimeout = rawTimeout?.trim();
    const timeoutMs =
      trimmedTimeout !== undefined && trimmedTimeout !== ''
        ? /^\d+$/.test(trimmedTimeout)
          ? Number.parseInt(trimmedTimeout, 10)
          : Number.NaN
        : DEFAULT_OPENBAO_TIMEOUT_MS;

    return validateOpenBaoConfig({
      addr: rawAddr,
      token,
      roleId,
      secretId,
      mount,
      approleMount,
      namespace,
      allowInsecureHttp,
      timeoutMs,
    });
  } catch (error) {
    if (error instanceof SecretStoreError) throw error;
    throw new SecretStoreError(
      'invalid_config',
      error instanceof Error ? error.message : 'Invalid OpenBao configuration',
      { cause: error },
    );
  }
}

/** True when `OPENBAO_ADDR` (or `OPENBAO_ADDR_FILE`) is configured and non-empty. */
export function isOpenBaoConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const addr = getEnvOrFile('OPENBAO_ADDR', env);
  return addr !== undefined && addr.trim() !== '';
}

interface OpenBaoAuthPayload {
  client_token?: string;
  lease_duration?: number;
  renewable?: boolean;
}

interface OpenBaoResponseEnvelope {
  auth?: OpenBaoAuthPayload;
  data?: {
    data?: Record<string, unknown>;
    keys?: unknown[];
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringifyFieldValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function encodePathSegments(segments: readonly string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join('/');
}

/**
 * OpenBao KV v2 + AppRole {@link SecretStore} implementation.
 *
 * Features single-flight AppRole login and `renew-self` token renewal,
 * automatic re-login on renewal failure or 403, `bao:<mount>/<path>[#<field>]`
 * reference resolution, and strict credential scrubbing from all error messages.
 */
export class OpenBaoSecretStore implements SecretStore {
  readonly backend = 'openbao' as const;

  private readonly config: OpenBaoConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly renewMarginSeconds: number;
  private readonly defaultField: string;
  private readonly encryptionOptions: EncryptionOptions;

  private currentToken: string | null;
  private tokenExpiresAtMs: number;
  private tokenLeaseDurationMs: number;
  private tokenRenewable: boolean;
  private authPromise: Promise<string> | null = null;

  constructor(options: OpenBaoSecretStoreOptions) {
    this.config = validateOpenBaoConfig(options);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.renewMarginSeconds = options.renewMarginSeconds ?? DEFAULT_RENEW_MARGIN_SECONDS;
    this.defaultField = options.defaultField ?? DEFAULT_SECRET_FIELD;
    this.encryptionOptions = options.encryptionOptions ?? {};

    if (this.config.token) {
      this.currentToken = this.config.token;
      this.tokenExpiresAtMs = Number.POSITIVE_INFINITY;
      this.tokenLeaseDurationMs = 0;
      this.tokenRenewable = false;
    } else {
      this.currentToken = null;
      this.tokenExpiresAtMs = 0;
      this.tokenLeaseDurationMs = 0;
      this.tokenRenewable = false;
    }
  }

  private get hasAppRole(): boolean {
    return Boolean(this.config.roleId && this.config.secretId);
  }

  private buildHeaders(token?: string, hasJsonBody = false): Record<string, string> {
    const headers: Record<string, string> = {};
    if (token) headers['X-Vault-Token'] = token;
    if (this.config.namespace) headers['X-Vault-Namespace'] = this.config.namespace;
    if (hasJsonBody) headers['Content-Type'] = 'application/json';
    return headers;
  }

  private async rawFetch(
    method: string,
    apiPath: string,
    options: { token?: string; body?: unknown } = {},
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    timer.unref?.();

    const url = `${this.config.addr}${apiPath}`;
    const hasBody = options.body !== undefined;
    try {
      return await this.fetchImpl(url, {
        method,
        headers: this.buildHeaders(options.token, hasBody),
        body: hasBody ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'AbortError';
      throw new SecretStoreError(
        'request_failed',
        timedOut
          ? `OpenBao request timed out after ${this.config.timeoutMs}ms (${method} ${apiPath})`
          : `OpenBao request failed (${method} ${apiPath})`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async readJsonSafe(response: Response): Promise<OpenBaoResponseEnvelope | null> {
    try {
      const text = await response.text();
      if (!text) return null;
      const parsed: unknown = JSON.parse(text);
      return isPlainRecord(parsed) ? (parsed as OpenBaoResponseEnvelope) : null;
    } catch {
      return null;
    }
  }

  private applyAuthPayload(auth: OpenBaoAuthPayload, fallbackToken?: string): string {
    const token = typeof auth.client_token === 'string' && auth.client_token !== ''
      ? auth.client_token
      : fallbackToken;
    if (!token) {
      throw new SecretStoreError('auth_failed', 'OpenBao authentication response missing client_token');
    }

    const leaseSeconds =
      typeof auth.lease_duration === 'number' && Number.isFinite(auth.lease_duration)
        ? Math.max(0, auth.lease_duration)
        : 0;

    this.currentToken = token;
    this.tokenLeaseDurationMs = leaseSeconds * 1000;
    this.tokenExpiresAtMs = leaseSeconds > 0 ? this.now() + this.tokenLeaseDurationMs : Number.POSITIVE_INFINITY;
    this.tokenRenewable = Boolean(auth.renewable);
    return token;
  }

  private async appRoleLogin(): Promise<string> {
    if (!this.config.roleId || !this.config.secretId) {
      throw new SecretStoreError('auth_failed', 'OpenBao AppRole credentials are not configured');
    }

    const loginPath = `/v1/auth/${encodePathSegments(this.config.approleMount.split('/'))}/login`;
    const response = await this.rawFetch('POST', loginPath, {
      body: {
        role_id: this.config.roleId,
        secret_id: this.config.secretId,
      },
    });

    if (response.status === 401 || response.status === 403) {
      throw new SecretStoreError(
        'auth_failed',
        `OpenBao AppRole login failed with status ${response.status}`,
        { status: response.status },
      );
    }
    if (!response.ok) {
      throw new SecretStoreError(
        'request_failed',
        `OpenBao AppRole login failed with status ${response.status}`,
        { status: response.status },
      );
    }

    const json = await this.readJsonSafe(response);
    if (!json?.auth) {
      throw new SecretStoreError('auth_failed', 'OpenBao AppRole login response missing auth payload');
    }
    return this.applyAuthPayload(json.auth);
  }

  private async renewSelf(token: string): Promise<string | null> {
    const response = await this.rawFetch('POST', '/v1/auth/token/renew-self', {
      token,
    });
    if (!response.ok) {
      return null;
    }
    const json = await this.readJsonSafe(response);
    if (!json?.auth) {
      return null;
    }
    return this.applyAuthPayload(json.auth, token);
  }

  private isTokenNearExpiry(): boolean {
    if (this.tokenExpiresAtMs === Number.POSITIVE_INFINITY) return false;
    const remainingMs = this.tokenExpiresAtMs - this.now();
    if (remainingMs <= 0) return true;
    const marginMs = Math.min(
      this.renewMarginSeconds * 1000,
      Math.max(1000, Math.floor(this.tokenLeaseDurationMs / 2)),
    );
    return remainingMs <= marginMs;
  }

  private runSingleFlightAuth(task: () => Promise<string>): Promise<string> {
    if (this.authPromise) return this.authPromise;
    this.authPromise = task().finally(() => {
      this.authPromise = null;
    });
    return this.authPromise;
  }

  private async ensureToken(): Promise<string> {
    if (this.currentToken && !this.isTokenNearExpiry()) {
      return this.currentToken;
    }

    return this.runSingleFlightAuth(async () => {
      if (this.currentToken && !this.isTokenNearExpiry()) {
        return this.currentToken;
      }

      if (this.currentToken && this.tokenRenewable && this.tokenExpiresAtMs > this.now()) {
        try {
          const renewed = await this.renewSelf(this.currentToken);
          if (renewed) return renewed;
        } catch {
          // Fall back to AppRole login if renewal errors out.
        }
      }

      if (this.hasAppRole) {
        return this.appRoleLogin();
      }

      if (this.currentToken) {
        return this.currentToken;
      }

      throw new SecretStoreError('auth_failed', 'OpenBao authentication token is unavailable');
    });
  }

  private async reauthenticateAfter403(failedToken: string): Promise<string> {
    if (!this.hasAppRole) {
      throw new SecretStoreError('auth_failed', 'OpenBao request denied with status 403', { status: 403 });
    }

    return this.runSingleFlightAuth(async () => {
      if (this.currentToken && this.currentToken !== failedToken && !this.isTokenNearExpiry()) {
        return this.currentToken;
      }
      this.currentToken = null;
      this.tokenExpiresAtMs = 0;
      return this.appRoleLogin();
    });
  }

  private async requestWithAuth(
    method: string,
    apiPath: string,
    body?: unknown,
  ): Promise<Response> {
    const token = await this.ensureToken();
    const response = await this.rawFetch(method, apiPath, { token, body });

    if (response.status === 403 && this.hasAppRole) {
      const freshToken = await this.reauthenticateAfter403(token);
      const retryResponse = await this.rawFetch(method, apiPath, { token: freshToken, body });
      if (retryResponse.status === 403) {
        throw new SecretStoreError('auth_failed', 'OpenBao request denied with status 403', {
          status: 403,
        });
      }
      return retryResponse;
    }

    if (response.status === 401 || response.status === 403) {
      throw new SecretStoreError(
        'auth_failed',
        `OpenBao request unauthorized with status ${response.status}`,
        { status: response.status },
      );
    }

    return response;
  }

  private resolveTarget(
    keyOrRef: string,
    options: { allowField?: boolean } = {},
  ): { mount: string; pathSegments: string[]; field?: string } {
    if (isBaoRef(keyOrRef)) {
      const parsed = parseBaoRef(keyOrRef);
      if (!options.allowField && parsed.field !== undefined) {
        throw new SecretStoreError(
          'invalid_ref',
          'OpenBao reference #field fragment is not supported for this operation',
        );
      }
      return {
        mount: parsed.mount,
        pathSegments: parsed.path.split('/'),
        ...(parsed.field !== undefined ? { field: parsed.field } : {}),
      };
    }

    const pathSegments = parseRelativeSecretPath(keyOrRef, { label: 'OpenBao secret key' });
    return {
      mount: this.config.mount,
      pathSegments,
    };
  }

  private kvDataPath(mount: string, pathSegments: readonly string[]): string {
    return `/v1/${encodePathSegments(mount.split('/'))}/data/${encodePathSegments(pathSegments)}`;
  }

  private kvMetadataPath(mount: string, pathSegments: readonly string[]): string {
    const base = `/v1/${encodePathSegments(mount.split('/'))}/metadata`;
    return pathSegments.length > 0 ? `${base}/${encodePathSegments(pathSegments)}` : base;
  }

  /** Reads a full KV v2 record object at `path` (or `bao:<mount>/<path>`), returning `null` on 404. */
  async getRecord(path: string): Promise<Record<string, unknown> | null> {
    const target = this.resolveTarget(path, { allowField: false });
    const apiPath = this.kvDataPath(target.mount, target.pathSegments);
    const response = await this.requestWithAuth('GET', apiPath);

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new SecretStoreError(
        'request_failed',
        `OpenBao KV v2 read failed with status ${response.status}`,
        { status: response.status },
      );
    }

    const json = await this.readJsonSafe(response);
    const record = json?.data?.data;
    if (!isPlainRecord(record)) {
      return null;
    }
    return record;
  }

  async getJson(path: string): Promise<Record<string, unknown> | null> {
    return this.getRecord(path);
  }

  /** Writes a full KV v2 record object `{ data }` at `path` (or `bao:<mount>/<path>`). */
  async setRecord(path: string, data: Record<string, unknown>): Promise<void> {
    const target = this.resolveTarget(path, { allowField: false });
    const apiPath = this.kvDataPath(target.mount, target.pathSegments);
    const response = await this.requestWithAuth('POST', apiPath, { data });

    if (!response.ok) {
      throw new SecretStoreError(
        'request_failed',
        `OpenBao KV v2 write failed with status ${response.status}`,
        { status: response.status },
      );
    }
  }

  async get(key: string): Promise<string | null> {
    const target = this.resolveTarget(key, { allowField: true });
    const apiPath = this.kvDataPath(target.mount, target.pathSegments);
    const response = await this.requestWithAuth('GET', apiPath);

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new SecretStoreError(
        'request_failed',
        `OpenBao KV v2 read failed with status ${response.status}`,
        { status: response.status },
      );
    }

    const json = await this.readJsonSafe(response);
    const record = json?.data?.data;
    if (!isPlainRecord(record)) {
      return null;
    }

    if (target.field !== undefined) {
      return stringifyFieldValue(record[target.field]);
    }

    if (record[this.defaultField] !== undefined && record[this.defaultField] !== null) {
      return stringifyFieldValue(record[this.defaultField]);
    }

    const keys = Object.keys(record);
    if (keys.length === 1) {
      return stringifyFieldValue(record[keys[0]!]);
    }
    if (keys.length > 1) {
      return JSON.stringify(record);
    }
    return null;
  }

  async set(key: string, value: string): Promise<void> {
    const target = this.resolveTarget(key, { allowField: true });
    const fieldName = target.field ?? this.defaultField;
    const apiPath = this.kvDataPath(target.mount, target.pathSegments);
    const response = await this.requestWithAuth('POST', apiPath, {
      data: { [fieldName]: value },
    });

    if (!response.ok) {
      throw new SecretStoreError(
        'request_failed',
        `OpenBao KV v2 write failed with status ${response.status}`,
        { status: response.status },
      );
    }
  }

  async delete(key: string): Promise<void> {
    const target = this.resolveTarget(key, { allowField: false });
    const apiPath = this.kvMetadataPath(target.mount, target.pathSegments);
    const response = await this.requestWithAuth('DELETE', apiPath);

    if (response.status === 404) {
      return;
    }
    if (!response.ok) {
      throw new SecretStoreError(
        'request_failed',
        `OpenBao KV v2 delete failed with status ${response.status}`,
        { status: response.status },
      );
    }
  }

  async list(prefix?: string): Promise<string[]> {
    let mount = this.config.mount;
    let pathSegments: string[] = [];

    if (prefix !== undefined && prefix !== '') {
      if (isBaoRef(prefix)) {
        const parsed = parseBaoRef(prefix);
        if (parsed.field !== undefined) {
          throw new SecretStoreError('invalid_ref', 'OpenBao list prefix must not contain #field');
        }
        mount = parsed.mount;
        pathSegments = parsed.path.split('/');
      } else {
        pathSegments = parseRelativeSecretPath(prefix, {
          allowEmpty: true,
          allowTrailingSlash: true,
          label: 'OpenBao list prefix',
        });
      }
    }

    const apiPath = `${this.kvMetadataPath(mount, pathSegments)}?list=true`;
    const response = await this.requestWithAuth('GET', apiPath);

    if (response.status === 404) {
      return [];
    }
    if (!response.ok) {
      throw new SecretStoreError(
        'request_failed',
        `OpenBao KV v2 list failed with status ${response.status}`,
        { status: response.status },
      );
    }

    const json = await this.readJsonSafe(response);
    const keys = json?.data?.keys;
    if (!Array.isArray(keys)) return [];
    return keys.filter((item): item is string => typeof item === 'string');
  }

  async resolveRef(value: string): Promise<string> {
    if (isBaoRef(value)) {
      const resolved = await this.get(value);
      if (resolved === null) {
        throw new SecretStoreError('not_found', 'OpenBao secret reference was not found');
      }
      return resolved;
    }
    if (value.startsWith(ENCRYPTED_PREFIX)) {
      try {
        return decryptSecret(value, this.encryptionOptions);
      } catch (error) {
        throw new SecretStoreError('invalid_config', 'Failed to decrypt encrypted secret value', {
          cause: error,
        });
      }
    }
    return value;
  }

  async healthCheck(): Promise<SecretStoreHealth> {
    const started = Date.now();
    try {
      const response = await this.rawFetch(
        'GET',
        '/v1/sys/health?standbyok=true&perfstandbyok=true',
      );
      return {
        ok: HEALTHY_SYS_HEALTH_STATUSES.has(response.status),
        backend: this.backend,
        latencyMs: Date.now() - started,
        status: response.status,
      };
    } catch {
      return {
        ok: false,
        backend: this.backend,
        latencyMs: Date.now() - started,
        detail: 'OpenBao health check request failed',
      };
    }
  }
}
