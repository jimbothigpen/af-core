import {
  ENCRYPTED_PREFIX,
  ENCRYPTED_V2_PREFIX,
  decryptSecret,
  type EncryptionOptions,
} from '../config/crypto.js';
import { getEnvBool, getEnvOrFile } from '../config/env.js';
import {
  SecretStoreError,
  isBaoRef,
  parseBaoRef,
  parseRelativeSecretPath,
  type SecretStore,
  type SecretStoreHealth,
} from './types.js';

export class SecretStoreProtocolError extends SecretStoreError {
  constructor(operation: string, status: number) {
    super('request_failed', `Malformed OpenBao ${operation} response`, { status });
    this.name = 'SecretStoreProtocolError';
  }
}

export const DEFAULT_OPENBAO_MOUNT = 'secret';
export const DEFAULT_OPENBAO_APPROLE_MOUNT = 'approle';
export const DEFAULT_OPENBAO_TIMEOUT_MS = 10_000;
export const DEFAULT_OPENBAO_MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_RENEW_MARGIN_SECONDS = 60;
const DEFAULT_SECRET_FIELD = 'value';
const MAX_CAS_ATTEMPTS = 5;
const CAS_RETRY_BASE_MS = 10;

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
  /** Maximum response body size in bytes (default: 1 MiB). */
  maxResponseBytes?: number;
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
    data?: Record<string, unknown> | null;
    metadata?: {
      version?: unknown;
    };
    keys?: unknown[];
    version?: unknown;
  };
  errors?: unknown[];
}

interface RawOpenBaoResponse {
  status: number;
  ok: boolean;
  bodyText: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isCasConflictResponse(status: number, json: OpenBaoResponseEnvelope | null): boolean {
  if (status === 409) return true;
  if (status !== 400) return false;
  const errors = json?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return true;
  return errors.some(
    (entry) =>
      typeof entry === 'string' && /check-and-set|cas|did not match|version/i.test(entry),
  );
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
  private readonly maxResponseBytes: number;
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
    const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_OPENBAO_MAX_RESPONSE_BYTES;
    if (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new SecretStoreError(
        'invalid_config',
        'OpenBao maxResponseBytes must be a positive number',
      );
    }
    this.maxResponseBytes = Math.floor(maxResponseBytes);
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

  private raceAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    onAbort?: () => void,
  ): Promise<T> {
    if (signal.aborted) {
      onAbort?.();
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    return new Promise<T>((resolve, reject) => {
      const abortHandler = () => {
        onAbort?.();
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      };
      signal.addEventListener('abort', abortHandler, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', abortHandler);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', abortHandler);
          reject(err);
        },
      );
    });
  }

  private async readResponseTextBounded(
    response: Response,
    method: string,
    apiPath: string,
    signal: AbortSignal,
  ): Promise<string> {
    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new SecretStoreError(
          'request_failed',
          `OpenBao response exceeded ${this.maxResponseBytes} bytes (${method} ${apiPath})`,
          { status: response.status },
        );
      }
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      if (typeof response.text !== 'function') return '';
      const text = await this.raceAbort(response.text(), signal);
      if (Buffer.byteLength(text, 'utf8') > this.maxResponseBytes) {
        throw new SecretStoreError(
          'request_failed',
          `OpenBao response exceeded ${this.maxResponseBytes} bytes (${method} ${apiPath})`,
          { status: response.status },
        );
      }
      return text;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const result = await this.raceAbort(reader.read(), signal, () => {
          void reader.cancel().catch(() => undefined);
        });
        if (result.done) break;
        const chunk = result.value;
        if (chunk) {
          totalBytes += chunk.byteLength;
          if (totalBytes > this.maxResponseBytes) {
            await reader.cancel().catch(() => undefined);
            throw new SecretStoreError(
              'request_failed',
              `OpenBao response exceeded ${this.maxResponseBytes} bytes (${method} ${apiPath})`,
              { status: response.status },
            );
          }
          chunks.push(chunk);
        }
      }
    } finally {
      reader.releaseLock?.();
    }

    return Buffer.concat(chunks).toString('utf8');
  }

  private async rawRequest(
    method: string,
    apiPath: string,
    options: { token?: string; body?: unknown; readBody?: boolean } = {},
  ): Promise<RawOpenBaoResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    timer.unref?.();

    const url = `${this.config.addr}${apiPath}`;
    const hasBody = options.body !== undefined;
    const readBody = options.readBody ?? true;

    try {
      const response = await this.raceAbort(
        this.fetchImpl(url, {
          method,
          headers: this.buildHeaders(options.token, hasBody),
          body: hasBody ? JSON.stringify(options.body) : undefined,
          redirect: 'manual',
          signal: controller.signal,
        }),
        controller.signal,
      );

      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new SecretStoreError(
          'request_failed',
          `OpenBao request rejected redirect status ${response.status} (${method} ${apiPath})`,
          { status: response.status },
        );
      }

      let bodyText = '';
      if (readBody) {
        bodyText = await this.readResponseTextBounded(response, method, apiPath, controller.signal);
      } else {
        await response.body?.cancel().catch(() => undefined);
      }

      return {
        status: response.status,
        ok: response.ok,
        bodyText,
      };
    } catch (error) {
      if (error instanceof SecretStoreError) {
        throw error;
      }
      const timedOut =
        controller.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError');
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

  private parseJsonEnvelope(bodyText: string): OpenBaoResponseEnvelope | null {
    if (!bodyText) return null;
    try {
      const parsed: unknown = JSON.parse(bodyText);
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
    const response = await this.rawRequest('POST', loginPath, {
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

    const json = this.parseJsonEnvelope(response.bodyText);
    if (!isPlainRecord(json?.auth) || typeof json.auth.client_token !== 'string' || !json.auth.client_token) {
      throw new SecretStoreProtocolError('login', response.status);
    }
    return this.applyAuthPayload(json.auth);
  }

  private async renewSelf(token: string): Promise<string | null> {
    const response = await this.rawRequest('POST', '/v1/auth/token/renew-self', {
      token,
    });
    if (!response.ok) {
      return null;
    }
    const json = this.parseJsonEnvelope(response.bodyText);
    if (!isPlainRecord(json?.auth)) {
      throw new SecretStoreProtocolError('renew', response.status);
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
    const promise = Promise.resolve().then(task);
    const guarded = promise.finally(() => {
      if (this.authPromise === guarded) {
        this.authPromise = null;
      }
    });
    this.authPromise = guarded;
    return guarded;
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
        } catch (error) {
          if (error instanceof SecretStoreProtocolError) throw error;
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
  ): Promise<RawOpenBaoResponse> {
    const token = await this.ensureToken();
    const response = await this.rawRequest(method, apiPath, { token, body });

    if (response.status === 403 && this.hasAppRole) {
      const freshToken = await this.reauthenticateAfter403(token);
      const retryResponse = await this.rawRequest(method, apiPath, { token: freshToken, body });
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

  private readRecord(response: RawOpenBaoResponse): { data: Record<string, unknown>; version: number } {
    const json = this.parseJsonEnvelope(response.bodyText);
    const data = json?.data?.data;
    const version = json?.data?.metadata?.version;
    if (!isPlainRecord(data) || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new SecretStoreProtocolError('read', response.status);
    }
    return { data, version };
  }

  private checkWrite(response: RawOpenBaoResponse): void {
    const version = this.parseJsonEnvelope(response.bodyText)?.data?.version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new SecretStoreProtocolError('write', response.status);
    }
  }

  async getRecordWithVersion(path: string): Promise<{ data: Record<string, unknown>; version: number } | null> {
    const target = this.resolveTarget(path, { allowField: false });
    const response = await this.requestWithAuth('GET', this.kvDataPath(target.mount, target.pathSegments));
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new SecretStoreError('request_failed', `OpenBao KV v2 read failed with status ${response.status}`, { status: response.status });
    }
    return this.readRecord(response);
  }

  async getRecord(path: string): Promise<Record<string, unknown> | null> {
    return (await this.getRecordWithVersion(path))?.data ?? null;
  }

  async getJson(path: string): Promise<Record<string, unknown> | null> {
    return this.getRecord(path);
  }

  /** Writes a full KV v2 record object `{ data }` at `path` (or `bao:<mount>/<path>`). */
  async setRecord(path: string, data: Record<string, unknown>, options: { replace?: boolean } = {}): Promise<void> {
    if (options.replace !== true) {
      throw new SecretStoreError('invalid_config', 'Whole-record writes require replace: true');
    }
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
    this.checkWrite(response);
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

    const record = this.readRecord(response).data;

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
    const apiPath = this.kvDataPath(target.mount, target.pathSegments);

    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const readResponse = await this.requestWithAuth('GET', apiPath);
      let existingData: Record<string, unknown> = {};
      let cas: number | undefined;

      if (readResponse.status === 404) {
        const errJson = this.parseJsonEnvelope(readResponse.bodyText);
        const deletedVersion = errJson?.data?.metadata?.version;
        cas =
          typeof deletedVersion === 'number' &&
          Number.isInteger(deletedVersion) &&
          deletedVersion >= 0
            ? deletedVersion
            : 0;
      } else if (!readResponse.ok) {
        throw new SecretStoreError(
          'request_failed',
          `OpenBao KV v2 read failed with status ${readResponse.status}`,
          { status: readResponse.status },
        );
      } else {
        const record = this.readRecord(readResponse);
        existingData = record.data;
        cas = record.version;
      }

      const payload: Record<string, unknown> = {
        data: { ...existingData, [target.field ?? this.defaultField]: value },
        ...(cas !== undefined ? { options: { cas } } : {}),
      };

      const writeResponse = await this.requestWithAuth('POST', apiPath, payload);
      if (writeResponse.ok) {
        this.checkWrite(writeResponse);
        return;
      }

      if (
        cas !== undefined &&
        isCasConflictResponse(writeResponse.status, this.parseJsonEnvelope(writeResponse.bodyText)) &&
        attempt + 1 < MAX_CAS_ATTEMPTS
      ) {
        const delayMs =
          CAS_RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * CAS_RETRY_BASE_MS);
        await sleep(delayMs);
        continue;
      }

      throw new SecretStoreError(
        'request_failed',
        `OpenBao KV v2 write failed with status ${writeResponse.status}`,
        { status: writeResponse.status },
      );
    }
  }

  private async deleteAt(key: string, kind: 'data' | 'metadata' | 'delete', versions?: number[]): Promise<void> {
    const target = this.resolveTarget(key, { allowField: false });
    const apiPath = `/v1/${encodePathSegments(target.mount.split('/'))}/${kind}/${encodePathSegments(target.pathSegments)}`;
    const response = await this.requestWithAuth(versions ? 'POST' : 'DELETE', apiPath, versions ? { versions } : undefined);
    if (response.status === 404) return;
    if (!response.ok) {
      throw new SecretStoreError('request_failed', `OpenBao KV v2 delete failed with status ${response.status}`, { status: response.status });
    }
    if (response.status !== 204 || response.bodyText !== '') {
      throw new SecretStoreProtocolError('delete', response.status);
    }
  }

  async delete(key: string): Promise<void> {
    await this.deleteAt(key, 'data');
  }

  async destroyAll(key: string): Promise<void> {
    await this.deleteAt(key, 'metadata');
  }

  async deleteVersions(path: string, versions: number[]): Promise<void> {
    if (!Array.isArray(versions) || versions.length === 0 || versions.some(v => !Number.isSafeInteger(v) || v < 1)) {
      throw new SecretStoreError('invalid_config', 'Versions must be a nonempty array of positive integers');
    }
    await this.deleteAt(path, 'delete', versions);
  }

  async list(prefix = ''): Promise<string[]> {
    let mount = this.config.mount;
    let filter = prefix;
    if (isBaoRef(prefix)) {
      const parsed = parseBaoRef(prefix);
      if (parsed.field !== undefined) throw new SecretStoreError('invalid_ref', 'OpenBao list prefix must not contain #field');
      mount = parsed.mount;
      filter = parsed.path;
    }
    parseRelativeSecretPath(filter.replace(/%/g, '%25'), { allowEmpty: true, allowTrailingSlash: true });
    const result = new Set<string>();
    const visit = async (segments: string[]): Promise<void> => {
      const response = await this.requestWithAuth('GET', `${this.kvMetadataPath(mount, segments)}?list=true`);
      if (response.status === 404) return;
      if (!response.ok) {
        throw new SecretStoreError('request_failed', `OpenBao KV v2 list failed with status ${response.status}`, { status: response.status });
      }
      const keys = this.parseJsonEnvelope(response.bodyText)?.data?.keys;
      if (!Array.isArray(keys) || keys.some(k => typeof k !== 'string' || !k || k === '/' || k.startsWith('/') || k.replace(/\/$/, '').split('/').some(p => !p || p === '.' || p === '..' || /[\\?#&\u0000-\u001f\u007f]/.test(p)))) {
        throw new SecretStoreProtocolError('list', response.status);
      }
      const records: string[][] = [];
      for (const key of keys as string[]) {
        const directory = key.endsWith('/');
        const parts = key.replace(/\/$/, '').split('/');
        const child = [...segments, ...parts];
        const full = child.join('/');
        if (directory) {
          if (filter.startsWith(`${full}/`) || `${full}/`.startsWith(filter)) await visit(child);
        } else if (full.startsWith(filter)) {
          records.push(child);
        }
      }
      for (let offset = 0; offset < records.length; offset += 8) {
        await Promise.all(records.slice(offset, offset + 8).map(async (child) => {
          const read = await this.requestWithAuth('GET', this.kvDataPath(mount, child));
          if (read.status === 404) return;
          if (!read.ok) throw new SecretStoreError('request_failed', `OpenBao KV v2 read failed with status ${read.status}`, { status: read.status });
          const full = child.join('/');
          try {
            this.readRecord(read);
          } catch (error) {
            if (!(error instanceof SecretStoreProtocolError)) throw error;
            console.warn(`OpenBao list skipped damaged record: ${full}`);
            return;
          }
          result.add(full);
        }));
      }
    };
    const folder = filter.slice(0, filter.lastIndexOf('/') + 1);
    await visit(folder ? folder.slice(0, -1).split('/') : []);
    return [...result].sort();
  }

  async resolveRef(value: string): Promise<string> {
    if (isBaoRef(value)) {
      const resolved = await this.get(value);
      if (resolved === null) {
        throw new SecretStoreError('not_found', 'OpenBao secret reference was not found');
      }
      return resolved;
    }
    if (value.startsWith(ENCRYPTED_PREFIX) || value.startsWith(ENCRYPTED_V2_PREFIX)) {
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
      const response = await this.rawRequest(
        'GET',
        '/v1/sys/health?standbyok=true&perfstandbyok=true',
        { readBody: false },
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
