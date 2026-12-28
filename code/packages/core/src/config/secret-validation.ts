import { getEnvOrFile } from './env.js';

/** Minimum accepted character length for a production secret. */
export const MIN_SECRET_CHARS = 16;

export type SecretValidationReason = 'empty' | 'placeholder' | 'too_short';

export interface ValidateSecretOptions {
  /** Minimum accepted character length (defaults to `MIN_SECRET_CHARS`). */
  minLength?: number;
  /** Human-readable name used in error messages (defaults to `'Secret'`). */
  name?: string;
  /** Additional exact placeholder values (compared case-insensitively after trimming). */
  extraPlaceholders?: readonly string[];
}

export type SecretValidationResult =
  | { valid: true }
  | { valid: false; reason: SecretValidationReason; message: string };

export interface SecretRequirement {
  name: string;
  value: string | undefined;
  minLength?: number;
  optional?: boolean;
}

export interface AssertSecretsOptions {
  env?: NodeJS.ProcessEnv;
  mode?: 'enforce' | 'warn';
  extraPlaceholders?: {
    prefixes?: readonly string[];
    contains?: readonly string[];
  };
}

export function assertSecrets(
  secrets: readonly SecretRequirement[],
  options: AssertSecretsOptions = {},
): void {
  const env = options.env ?? process.env;
  const rawOverride = env.SECRET_CHECK_MODE;
  let override: 'enforce' | 'warn' | undefined;
  if (rawOverride !== undefined && rawOverride.trim() !== '') {
    const normalizedOverride = rawOverride.trim().toLowerCase();
    if (normalizedOverride === 'enforce' || normalizedOverride === 'warn') {
      override = normalizedOverride;
    } else {
      throw new Error(
        `Invalid SECRET_CHECK_MODE ${JSON.stringify(rawOverride)}; expected "enforce" or "warn"`,
      );
    }
  }
  const mode = override ?? options.mode ?? (env.NODE_ENV === 'production' ? 'enforce' : 'warn');
  const extraPrefixes = (options.extraPlaceholders?.prefixes ?? [])
    .map((prefix) => prefix.trim().toLowerCase())
    .filter((prefix) => prefix.length > 0);
  const extraContains = (options.extraPlaceholders?.contains ?? [])
    .map((word) => word.trim().toLowerCase())
    .filter((word) => word.length > 0);

  const failures: Array<{ reason: SecretValidationReason; message: string }> = [];

  for (const { name, value, minLength = 32, optional } of secrets) {
    if (optional && (value === undefined || value.trim() === '')) continue;

    let result = validateSecret(value, { name, minLength });
    if (value !== undefined && value.trim() !== '') {
      const normalized = value.trim().toLowerCase();
      if (
        extraPrefixes.some((prefix) => normalized.startsWith(prefix)) ||
        extraContains.some((word) => normalized.includes(word))
      ) {
        result = {
          valid: false,
          reason: 'placeholder',
          message: `${name} is set to a placeholder or development value; use a unique secret`,
        };
      }
    }

    if (!result.valid) {
      if (mode === 'enforce') {
        failures.push({ reason: result.reason, message: result.message });
      } else {
        console.warn(result.message);
      }
    }
  }

  if (mode === 'enforce' && failures.length > 0) {
    throw new SecretValidationError(failures.map((f) => f.message).join('; '), failures[0]!.reason);
  }
}

export interface RequireValidSecretEnvOptions extends Omit<ValidateSecretOptions, 'name'> {
  /** Override the environment (useful for tests). */
  env?: NodeJS.ProcessEnv;
  /** Optional label for error messages (defaults to the env var `name`). */
  label?: string;
}

export class SecretValidationError extends Error {
  readonly reason: SecretValidationReason;

  constructor(message: string, reason: SecretValidationReason) {
    super(message);
    this.name = 'SecretValidationError';
    this.reason = reason;
  }
}

const PLACEHOLDER_SECRETS: ReadonlySet<string> = new Set([
  'changeme',
  'change-me',
  'change_me',
  'change me',
  'placeholder',
  'replace-me',
  'replace_me',
  'replaceme',
  'replace-with-secret',
  'replace_with_secret',
  'your-secret-here',
  'your_secret_here',
  'your-key-here',
  'your_key_here',
  'your-api-key',
  'your_api_key',
  'insert-secret-here',
  'insert_secret_here',
  'secret',
  'my-secret',
  'my_secret',
  'default',
  'default-secret',
  'default_secret',
  'default-key',
  'default_key',
  'example',
  'example-secret',
  'example_secret',
  'example-key',
  'example_key',
  'dev-secret',
  'dev_secret',
  'development-secret',
  'development_secret',
  'dev-key',
  'dev_key',
  'insecure-dev-key',
  'insecure_dev_key',
  'test-secret',
  'test_secret',
  'test-key',
  'test_key',
  'testing-secret',
  'testing_secret',
  'dummy',
  'dummy-secret',
  'dummy_secret',
  'fake-secret',
  'fake_secret',
  'sample-secret',
  'sample_secret',
  'todo',
  'fixme',
  'tbd',
  'xxx',
  'none',
  'null',
  'undefined',
  'empty',
  'af-core-development-key-do-not-use-in-production',
]);

const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^(?:your|my|insert|enter|put)[_-].+[_-]here$/,
  /^replace[_-](?:me|this|with[_-].+)$/,
  /^change[_-]?me(?:[_-].*)?$/,
  /^placeholder(?:[_-].*)?$/,
  /^<[^<>]+>$/,
  /^\$\{[^{}]+\}$/,
];

const PLACEHOLDER_FRAGMENTS: readonly string[] = [
  'change-me',
  'changeme',
  'change_me',
  'replace-me',
  'replace_me',
  'replaceme',
  'placeholder',
];

/**
 * Returns `true` when `value` matches a known placeholder, template, or
 * published development secret, or contains a placeholder fragment
 * (case-insensitively, ignoring surrounding whitespace).
 */
export function isPlaceholderSecret(value: string, extraPlaceholders?: readonly string[]): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return false;
  if (PLACEHOLDER_SECRETS.has(normalized)) return true;
  if (extraPlaceholders) {
    for (const extra of extraPlaceholders) {
      if (normalized === extra.trim().toLowerCase()) return true;
    }
  }
  return (
    PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(normalized)) ||
    PLACEHOLDER_FRAGMENTS.some((fragment) => normalized.includes(fragment))
  );
}

/**
 * Validates that a secret is non-empty, not a common placeholder/dev value,
 * and meets the minimum length requirement.
 */
export function validateSecret(
  value: string | undefined,
  options: ValidateSecretOptions = {},
): SecretValidationResult {
  const minLength = options.minLength ?? MIN_SECRET_CHARS;
  const name = options.name ?? 'Secret';

  if (value === undefined || value.trim() === '') {
    return {
      valid: false,
      reason: 'empty',
      message: `${name} is required and must not be empty`,
    };
  }

  if (isPlaceholderSecret(value, options.extraPlaceholders)) {
    return {
      valid: false,
      reason: 'placeholder',
      message: `${name} is set to a placeholder or development value; use a unique secret`,
    };
  }

  if (value.length < minLength) {
    return {
      valid: false,
      reason: 'too_short',
      message: `${name} must be at least ${minLength} characters`,
    };
  }

  return { valid: true };
}

/**
 * Reads an environment variable (or `<name>_FILE`) via `getEnvOrFile` and
 * validates it with `validateSecret`, throwing `SecretValidationError` on failure.
 */
export function requireValidSecretEnv(name: string, options: RequireValidSecretEnvOptions = {}): string {
  const { env = process.env, label = name, ...validationOptions } = options;
  const value = getEnvOrFile(name, env);
  const result = validateSecret(value, { ...validationOptions, name: label });
  if (!result.valid) {
    const message =
      result.reason === 'empty'
        ? `${label} (or ${name}_FILE) is required and must not be empty`
        : result.message;
    throw new SecretValidationError(message, result.reason);
  }
  return value as string;
}
