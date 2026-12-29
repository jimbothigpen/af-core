import { PUBLIC_ERROR_SYMBOL } from '../ops/publicErrorMark.js';

export type SettingType = 'string' | 'boolean' | 'number' | 'int' | 'json' | 'document' | 'choice';

const VALID_SETTING_TYPES = new Set<SettingType>([
  'string',
  'boolean',
  'number',
  'int',
  'json',
  'document',
  'choice',
]);

export interface SettingFieldDefinition {
  type: SettingType;
  label?: string;
  secret?: boolean;
  /** Dot-separated paths (or leaf keys) inside a `json`/`document` setting to encrypt individually. */
  secretPaths?: readonly string[];
  /** Allowed option values when `type` is `'choice'`. */
  options?: readonly string[];
  default?: unknown;
  env?: string;
  /** Older variable names, read in order when `env` is unset. */
  envAliases?: readonly string[];
  description?: string;
  /** A change takes effect only after a restart of the service. */
  restart?: boolean;
  /**
   * Only an admin may change it (role `admin`, `*` or `<service>:admin`), not a
   * holder of the settings right alone. For sign-in settings: who may sign in, who is admin.
   */
  adminOnly?: boolean;
}

export type SettingsDefinition = Record<string, SettingFieldDefinition>;

export class UnknownSettingError extends Error {
  readonly [PUBLIC_ERROR_SYMBOL] = true as const;
  readonly status = 400 as const;
  readonly code = 'unknown_setting' as const;
  readonly key: string;

  constructor(key: string) {
    super(`Unknown setting key: "${key}"`);
    this.name = 'UnknownSettingError';
    this.key = key;
  }
}

export interface SettingsSchema<T extends SettingsDefinition = SettingsDefinition> {
  readonly definition: Readonly<T>;
  readonly keys: readonly (keyof T & string)[];
  has(key: string): key is keyof T & string;
  get(key: string): SettingFieldDefinition | undefined;
  assertKnownKey(key: string): void;
  isSecret(key: string): boolean;
  getSecretPaths(key: string): readonly string[];
  getDefault(key: string): unknown;
  getEnvName(key: string): string | undefined;
  getOptions(key: string): readonly string[] | undefined;
}

/**
 * Declares the known configuration keys for a service so unknown keys are
 * refused at read/write time and defaults/env fallbacks/secret metadata can be
 * enforced centrally by `ConfigManager`.
 */
export function defineSettings<T extends SettingsDefinition>(definition: T): SettingsSchema<T> {
  if (typeof definition !== 'object' || definition === null || Array.isArray(definition)) {
    throw new Error('defineSettings requires a plain object mapping setting keys to definitions');
  }

  const frozenEntries: Record<string, SettingFieldDefinition> = {};
  const keys: string[] = [];

  for (const [key, field] of Object.entries(definition)) {
    if (!key || key.trim() === '') {
      throw new Error('Setting key must be a non-empty string');
    }
    if (!field || typeof field !== 'object' || !VALID_SETTING_TYPES.has(field.type)) {
      throw new Error(`Invalid setting type for "${key}": ${String((field as { type?: unknown })?.type)}`);
    }
    if (field.env !== undefined && (typeof field.env !== 'string' || field.env.trim() === '')) {
      throw new Error(`Invalid env name for setting "${key}"`);
    }
    if (field.label !== undefined && (typeof field.label !== 'string' || field.label.trim() === '')) {
      throw new Error(`Invalid label for setting "${key}"`);
    }
    if (
      field.secretPaths !== undefined &&
      (!Array.isArray(field.secretPaths) || field.secretPaths.some((p) => typeof p !== 'string' || p.trim() === ''))
    ) {
      throw new Error(`Invalid secretPaths for setting "${key}"`);
    }
    // A mistyped value must not leave the key open.
    if (field.adminOnly !== undefined && typeof field.adminOnly !== 'boolean') {
      throw new Error(`Invalid adminOnly for setting "${key}"`);
    }
    if (field.type === 'choice') {
      if (
        !Array.isArray(field.options) ||
        field.options.length === 0 ||
        field.options.some((o) => typeof o !== 'string' || o.length === 0)
      ) {
        throw new Error(`Setting "${key}" of type "choice" requires a non-empty options array`);
      }
    }

    const cloned: SettingFieldDefinition = {
      ...field,
      ...(field.secretPaths ? { secretPaths: Object.freeze([...field.secretPaths]) } : {}),
      ...(field.options ? { options: Object.freeze([...field.options]) } : {}),
    };
    frozenEntries[key] = Object.freeze(cloned);
    keys.push(key);
  }

  const frozenDefinition = Object.freeze(frozenEntries) as Readonly<T>;
  const frozenKeys = Object.freeze(keys) as readonly (keyof T & string)[];
  const keySet = new Set<string>(keys);

  return {
    definition: frozenDefinition,
    keys: frozenKeys,
    has(key: string): key is keyof T & string {
      return keySet.has(key);
    },
    get(key: string): SettingFieldDefinition | undefined {
      return keySet.has(key) ? frozenDefinition[key] : undefined;
    },
    assertKnownKey(key: string): void {
      if (!keySet.has(key)) {
        throw new UnknownSettingError(key);
      }
    },
    isSecret(key: string): boolean {
      return keySet.has(key) && frozenDefinition[key]?.secret === true;
    },
    getSecretPaths(key: string): readonly string[] {
      return (keySet.has(key) ? frozenDefinition[key]?.secretPaths : undefined) ?? [];
    },
    getDefault(key: string): unknown {
      return keySet.has(key) ? frozenDefinition[key]?.default : undefined;
    },
    getEnvName(key: string): string | undefined {
      return keySet.has(key) ? frozenDefinition[key]?.env : undefined;
    },
    getOptions(key: string): readonly string[] | undefined {
      return keySet.has(key) ? frozenDefinition[key]?.options : undefined;
    },
  };
}

/**
 * Runtime settings of outgoing calls. Spread into a service's `defineSettings` to show them
 * on the Settings page and `/api/settings`; `configManagerOutboundSettings` applies them.
 */
export const outboundSettingsDefinition = {
  'outbound.allowPrivate': {
    type: 'boolean',
    label: 'Allow outgoing calls to private addresses',
    default: true,
    env: 'OUTBOUND_ALLOW_PRIVATE',
    envAliases: ['SCRAPER_ALLOW_INTERNAL_URLS'],
    description: 'Turn off to refuse private and loopback addresses, except the allowed hosts.',
  },
  'outbound.allowedHosts': {
    type: 'string',
    label: 'Allowed internal hosts',
    default: '',
    env: 'OUTBOUND_ALLOWED_HOSTS',
    envAliases: ['SCRAPER_ALLOWED_INTERNAL_HOSTS'],
    description: 'Comma-separated hosts that may be called when private addresses are blocked.',
  },
} as const satisfies SettingsDefinition;
