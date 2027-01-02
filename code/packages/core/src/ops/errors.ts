import { randomUUID } from 'node:crypto';
import { PUBLIC_ERROR_SYMBOL, isPublicError, type PublicErrorLike } from './publicErrorMark.js';
import { createLogger, redactSensitiveFields, type Logger } from './logger.js';
import { json } from './response.js';

/**
 * Standard API error helpers for `@agent-fabric/core/ops`.
 *
 * `PublicError` represents safe, caller-facing HTTP errors. `publicError()`
 * passes marked errors through and converts every other thrown value into
 * a `500` `{ error: 'internal_error', message: 'Internal error', requestId }`
 * response while logging the redacted detail with the same `requestId`.
 */

export type CommonErrorCode =
  'unauthorized' | 'forbidden' | 'not_found' | 'method_not_allowed' | 'conflict' | 'invalid_request' | 'body_too_large' | 'unsupported_media_type' | 'rate_limited' | 'unavailable';

export interface ErrorCodeDefinition {
  status: number;
  meaning: string;
  /** Further statuses core answers with this code. */
  alsoStatus?: readonly number[];
  /** The answer carries `Retry-After`. */
  retryAfter?: boolean;
  /** Older core spelling of a common case; clients treat both alike. */
  sameAs?: CommonErrorCode;
}

const commonCodes = {
  unauthorized: { status: 401, meaning: 'No valid credential' },
  forbidden: { status: 403, meaning: 'The caller lacks the right' },
  not_found: { status: 404, meaning: 'No such address or object' },
  method_not_allowed: { status: 405, meaning: 'The address does not take this method' },
  conflict: { status: 409, meaning: 'The request contradicts the current state' },
  invalid_request: { status: 400, meaning: 'The request is malformed or a value is invalid' },
  body_too_large: { status: 413, meaning: 'The request body is too large' },
  unsupported_media_type: { status: 415, meaning: 'The content type is not accepted' },
  rate_limited: { status: 429, meaning: 'Too many requests; retry after Retry-After', retryAfter: true },
  unavailable: { status: 503, meaning: 'The service cannot answer now' },
} satisfies Record<CommonErrorCode, ErrorCodeDefinition>;

/** Codes core also answers with. They stay on the wire as they are. */
const coreCodes = {
  payload_too_large: { status: 413, meaning: 'The request body is too large', sameAs: 'body_too_large' },
  invalid_json: { status: 400, meaning: 'The request body is not valid JSON', sameAs: 'invalid_request' },
  validation_error: { status: 400, meaning: 'A value in the request is invalid', sameAs: 'invalid_request' },
  service_unavailable: { status: 503, meaning: 'A dependency of the request failed', sameAs: 'unavailable' },
  authentication_unavailable: { status: 503, meaning: 'The credential could not be checked', sameAs: 'unavailable' },
  internal_error: { status: 500, meaning: 'Unexpected failure' },
  request_timeout: { status: 408, meaning: 'The request body did not arrive in time' },
  invalid_limit: { status: 400, meaning: 'limit is not a positive integer' },
  invalid_cursor: { status: 400, meaning: 'cursor does not belong to the list' },
  invalid_date: { status: 400, meaning: 'A date filter is not ISO 8601' },
  blocked_address: { status: 400, meaning: 'The address is private or reserved', sameAs: 'invalid_request' },
  invalid_event_cursor: { status: 400, meaning: 'The event cursor is invalid' },
  unknown_setting: { status: 400, meaning: 'No setting has this key' },
  config_locked: { status: 409, meaning: 'Runtime configuration changes are locked' },
  config_conflict: { status: 409, meaning: 'The setting changed since it was read' },
  idempotency_completed: { status: 409, meaning: 'The request completed without a stored reply' },
  idempotency_conflict: { status: 409, meaning: 'The idempotency key was used for another request' },
  idempotency_in_progress: { status: 409, meaning: 'The request is still running' },
  idempotency_expired: { status: 409, meaning: 'The request reservation expired' },
  csrf_rejected: { status: 403, meaning: 'Cross-site request rejected' },
  infra_config_locked: { status: 403, meaning: 'Infrastructure settings are locked by INFRA_CONFIG_LOCKED' },
  csrf_origin_mismatch: { status: 403, meaning: 'Sign-in from a foreign origin' },
  forbidden_origin: { status: 403, meaning: 'The Origin header is not allowed' },
  local_login_disabled: { status: 403, meaning: 'Local login is switched off' },
  missing_username: { status: 400, meaning: 'Sign-in without a user name' },
  invalid_credentials: { status: 401, meaning: 'Wrong user name or password' },
  invalid_password: { status: 401, meaning: 'The current password is wrong' },
  local_account_required: { status: 403, meaning: 'Only local accounts have a password' },
  local_account_not_found: { status: 403, meaning: 'The caller has no changeable local account' },
  account_disabled: { status: 403, meaning: 'The account is disabled' },
  read_only_user: { status: 403, meaning: 'The account cannot be changed' },
  cannot_disable_self: { status: 400, meaning: 'Administrators cannot disable themselves' },
  cannot_demote_self: { status: 400, meaning: 'Administrators cannot demote themselves' },
  last_active_admin: { status: 409, meaning: 'The change would leave no active administrator' },
  not_supported: { status: 501, meaning: 'The user store cannot do this' },
  unsupported: { status: 501, meaning: 'The user store cannot do this' },
  missing_token: { status: 401, meaning: 'No bearer credential was sent' },
  invalid_token: { status: 401, meaning: 'The token or key is invalid' },
  revoked: { status: 401, meaning: 'The key is revoked' },
  expired: { status: 401, meaning: 'The key has expired' },
  invalid_expiry: { status: 401, meaning: 'The key has an invalid expiry' },
  owner_inactive: { status: 401, meaning: 'The key owner is inactive' },
  no_store: { status: 401, meaning: 'Local API keys are not configured' },
  central_keys_disabled: { status: 401, meaning: 'Central keys are not accepted' },
  kill_switch: { status: 403, meaning: 'The key is disabled centrally' },
  insufficient_scope: { status: 403, meaning: 'The key lacks a required scope' },
  introspection_unavailable: { status: 503, meaning: 'The key could not be checked centrally' },
  mcp_disabled: { status: 404, meaning: 'The MCP endpoint is switched off' },
  mcp_tool_error: { status: 502, meaning: 'A downstream MCP tool failed' },
  not_configured: { status: 404, meaning: 'The feature is not configured' },
  ui_disabled: { status: 404, meaning: 'The web UI is switched off' },
  provider_unavailable: { status: 502, meaning: 'The OIDC provider cannot be reached' },
  oidc_provider_error: { status: 502, meaning: 'The OIDC provider failed' },
  oidc_unavailable: { status: 503, meaning: 'The OIDC provider could not confirm the groups' },
  invalid_state: { status: 400, meaning: 'The OIDC state is invalid or expired' },
  provider_error: { status: 400, meaning: 'The OIDC provider returned an unknown error' },
  session_revocation_failed: { status: 503, meaning: 'The session could not be revoked' },
  unauthorized_client: { status: 400, meaning: 'Passed through from the OIDC provider' },
  access_denied: { status: 400, meaning: 'Passed through from the OIDC provider', alsoStatus: [403] },
  unsupported_response_type: { status: 400, meaning: 'Passed through from the OIDC provider' },
  invalid_scope: { status: 400, meaning: 'Passed through from the OIDC provider' },
  server_error: { status: 400, meaning: 'Passed through from the OIDC provider' },
  temporarily_unavailable: { status: 400, meaning: 'Passed through from the OIDC provider' },
  interaction_required: { status: 400, meaning: 'Passed through from the OIDC provider' },
  login_required: { status: 400, meaning: 'Passed through from the OIDC provider' },
  account_selection_required: { status: 400, meaning: 'Passed through from the OIDC provider' },
  consent_required: { status: 400, meaning: 'Passed through from the OIDC provider' },
  invalid_request_uri: { status: 400, meaning: 'Passed through from the OIDC provider' },
  invalid_request_object: { status: 400, meaning: 'Passed through from the OIDC provider' },
  request_not_supported: { status: 400, meaning: 'Passed through from the OIDC provider' },
  request_uri_not_supported: { status: 400, meaning: 'Passed through from the OIDC provider' },
  registration_not_supported: { status: 400, meaning: 'Passed through from the OIDC provider' },
  group_not_allowed: { status: 403, meaning: 'The signed-in user may not use the service' },
  no_role: { status: 403, meaning: 'The signed-in user may not use the service' },
  http_error: { status: 401, meaning: 'OIDC sign-in failed' },
  insecure_url: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_allowed_groups: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_audience: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_code_verifier: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_discovery: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_issuer: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_jwks: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_nonce: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_role_mapping: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_signature: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_token_response: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_url: { status: 401, meaning: 'OIDC sign-in failed' },
  invalid_userinfo: { status: 401, meaning: 'OIDC sign-in failed' },
  missing_client_id: { status: 401, meaning: 'OIDC sign-in failed' },
  missing_id_token: { status: 401, meaning: 'OIDC sign-in failed' },
  missing_issuer: { status: 401, meaning: 'OIDC sign-in failed' },
  missing_redirect_uri: { status: 401, meaning: 'OIDC sign-in failed' },
  revocation_failed: { status: 401, meaning: 'OIDC sign-in failed' },
  token_exchange_failed: { status: 401, meaning: 'OIDC sign-in failed' },
  token_expired: { status: 401, meaning: 'OIDC sign-in failed' },
  unknown_key: { status: 401, meaning: 'OIDC sign-in failed' },
  unsupported_alg: { status: 401, meaning: 'OIDC sign-in failed' },
  userinfo_failed: { status: 401, meaning: 'OIDC sign-in failed' },
  no_model_for_role: { status: 409, meaning: 'No model is configured for the requested role' },
  data_agent_tool_invalid: { status: 400, meaning: 'A tool given to the data agent is not allowed for it' },
  data_agent_forbidden: { status: 403, meaning: 'A pending data agent action may only be confirmed by the actor who asked for it' },
  data_agent_pending_action: { status: 404, meaning: 'The pending data agent action is unknown or already done' },
  data_agent_action_already_decided: { status: 409, meaning: 'The pending data agent action was already confirmed or rejected' },
  data_agent_action_invalid: { status: 409, meaning: 'The pending data agent action no longer matches the tool input' },
  data_agent_tool_unavailable: { status: 409, meaning: 'The tool of the pending data agent action is no longer available' },
  data_agent_action_expired: { status: 410, meaning: 'The pending data agent action has expired' },
  agent_error: { status: 502, meaning: 'The agent failed while it answered a protocol or A2A call' },
  agent_disabled: { status: 409, meaning: 'The agent is turned off in the settings' },
  proposal_expired: { status: 410, meaning: 'The assistant proposal has expired' },
  proposal_already_decided: { status: 409, meaning: 'The assistant proposal has already been applied or rejected' },
  proposal_conflict: { status: 409, meaning: 'A target setting changed since the proposal was created' },
  unknown_role: { status: 400, meaning: 'The service has no such model role' },
  role_locked: { status: 409, meaning: 'The environment sets the model role' },
} satisfies Record<string, ErrorCodeDefinition>;

export type ErrorCode = CommonErrorCode | keyof typeof coreCodes;

/** The closed list of error codes (`body.error`) of `af-core`. */
export const errorCodes: Readonly<Record<ErrorCode, ErrorCodeDefinition>> = Object.freeze({
  ...commonCodes,
  ...coreCodes,
});

/** Other spellings of the common cases, refused as a service's own code. */
const SYNONYMS: Readonly<Record<CommonErrorCode, readonly string[]>> = {
  unauthorized: ['unauthenticated', 'not_authenticated', 'authentication_required', 'auth_required', 'unauthorised'],
  forbidden: ['not_authorized', 'permission_denied', 'insufficient_permissions', 'insufficient_scope'],
  not_found: ['resource_not_found', 'does_not_exist'],
  method_not_allowed: ['method_not_supported'],
  conflict: ['already_exists', 'duplicate'],
  invalid_request: ['bad_request', 'invalid_input', 'invalid_parameter', 'invalid_argument', 'invalid_body', 'validation_failed'],
  body_too_large: ['request_too_large', 'request_entity_too_large', 'content_too_large'],
  unsupported_media_type: ['unsupported_content_type', 'invalid_content_type'],
  rate_limited: ['rate_limit_exceeded', 'too_many_requests', 'throttled'],
  unavailable: ['temporary_unavailable', 'not_available'],
};

/**
 * Adds a service's own codes to {@link errorCodes}. Throws when a code is not
 * in small letters with underscores, is already core's, or names a common case
 * under another word.
 */
export function defineErrorCodes<const T extends Record<string, ErrorCodeDefinition>>(
  own: T,
): Readonly<Record<ErrorCode | keyof T, ErrorCodeDefinition>> {
  const refuse = (code: string, why: string): never => {
    throw new Error(`Invalid error code "${code}": ${why}`);
  };
  const normalize = (text: string): string => text.trim().toLowerCase().replace(/[.\s]+/g, ' ').trim();
  for (const [code, definition] of Object.entries(own)) {
    if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(code)) refuse(code, 'use small letters with underscores');
    if (Object.hasOwn(errorCodes, code)) refuse(code, 'core already defines it');
    if (!Number.isInteger(definition.status) || definition.status < 400 || definition.status > 599) {
      refuse(code, 'status must be 400 to 599');
    }
    if (!definition.meaning.trim()) refuse(code, 'meaning is required');
    for (const [common, commonDefinition] of Object.entries(commonCodes)) {
      if (
        SYNONYMS[common as CommonErrorCode].includes(code) ||
        normalize(definition.meaning) === normalize(commonDefinition.meaning)
      ) {
        refuse(code, `use "${common}" for this case`);
      }
    }
  }
  return Object.freeze({ ...errorCodes, ...own }) as Readonly<Record<ErrorCode | keyof T, ErrorCodeDefinition>>;
}

export interface PublicErrorOptions extends ErrorOptions {
  /** Optional `Retry-After` delay in seconds (e.g. for `429` or `503`). */
  retryAfter?: number;
}

/** An error whose status, code, and message are safe to return to HTTP callers. */
export class PublicError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: PublicErrorOptions,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PublicError';
    this.status = status;
    this.code = code;
    if (options?.retryAfter !== undefined) {
      this.retryAfter = options.retryAfter;
    }
  }
}

export interface ApiErrorOptions {
  /** Optional `Retry-After` delay in seconds. */
  retryAfter?: number;
  /** Additional legacy field names to populate with `message`. */
  legacyFields?: readonly string[];
  /** Optional correlation identifier included in the JSON body. */
  requestId?: string;
  /** Extra response headers. `Cache-Control: no-store` is always enforced. */
  headers?: HeadersInit;
}

export interface ErrorLogger {
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface PublicErrorHandlerOptions {
  /** Logger for unexpected (non-`PublicError`) failures. */
  logger?: ErrorLogger;
  /** Optional correlation identifier; generated with `randomUUID()` when omitted on 500s. */
  requestId?: string;
  /** Additional legacy field names to populate with the public `message`. */
  legacyFields?: readonly string[];
  /** Extra response headers. `Cache-Control: no-store` is always enforced. */
  headers?: HeadersInit;
  /** Custom log message for unexpected errors; defaults to `'Unhandled error'`. */
  logMessage?: string;
}

let defaultErrorLogger: Logger | undefined;

function getDefaultErrorLogger(): Logger {
  defaultErrorLogger ??= createLogger('af-core');
  return defaultErrorLogger;
}

/** Builds a non-cached JSON error `Response` with `{ error, message }`. */
export function apiError(
  status: number,
  code: string,
  message: string,
  options?: ApiErrorOptions,
): Response {
  const body: Record<string, unknown> = {
    error: code,
    message,
  };
  if (options?.requestId !== undefined) {
    body.requestId = options.requestId;
  }
  if (options?.legacyFields) {
    for (const field of options.legacyFields) {
      body[field] = message;
    }
  }

  const headers = new Headers(options?.headers);
  headers.set('cache-control', 'no-store');
  if (options?.retryAfter !== undefined && Number.isFinite(options.retryAfter)) {
    headers.set('retry-after', String(Math.max(1, Math.ceil(options.retryAfter))));
  }

  return json(body, status, headers);
}

function isCallerFacingError(err: unknown): err is PublicErrorLike {
  return err instanceof Error && isPublicError(err);
}

/**
 * Converts an unknown thrown value into a safe HTTP `Response`.
 *
 * Errors carrying `PUBLIC_ERROR_SYMBOL = true` are returned with their
 * `status`, `code`, `message`, and optional `retryAfter`; all other errors
 * produce a `500` `internal_error` response with a `requestId` while logging
 * the redacted detail.
 */
export function publicError(
  err: unknown,
  options?: PublicErrorHandlerOptions,
): Response {
  if (isCallerFacingError(err)) {
    const retryAfter = typeof err.retryAfter === 'number' ? err.retryAfter : undefined;
    return apiError(err.status, err.code, err.message, {
      retryAfter,
      legacyFields: options?.legacyFields,
      requestId: options?.requestId,
      headers: options?.headers,
    });
  }

  const requestId = options?.requestId || randomUUID();
  const logger = options?.logger ?? getDefaultErrorLogger();
  logger.error(redactSensitiveFields(options?.logMessage ?? 'Unhandled error'), {
    requestId,
    error: redactSensitiveFields(err),
  });

  return apiError(500, 'internal_error', 'Internal error', {
    requestId,
    legacyFields: options?.legacyFields,
    headers: options?.headers,
  });
}
