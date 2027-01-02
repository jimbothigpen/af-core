/**
 * The `InfraStore` that keeps saved infrastructure settings in the service
 * database (`app_config`), each section encrypted with `APP_ENCRYPTION_KEY`.
 * No file and no volume is needed.
 *
 * Only what differs from the environment is kept, so the other fields go on
 * following it. A saved server address is kept together with its secrets.
 *
 * A `bootstrap.json` left by an earlier release is read and imported for the
 * sections that have no saved value. It is never written.
 *
 * A value that cannot be read (database down, wrong key, damaged row) is an
 * error: it is neither replaced by the environment nor overwritten.
 */

import type { DbClient } from '../db/client.js';
import { isPlainObject } from '../auth/util.js';
import { PublicError } from '../ops/errors.js';
import { loadBootstrapConfig, type BootstrapConfig } from './bootstrap.js';
import { decryptSecret, decryptSecretsInObject, encryptSecret, hasEncryptionKey } from './crypto.js';
import { createDbConfigStore } from './dbStore.js';
import { ADDRESS_FIELDS, SECRET_FIELDS, type InfraConfig, type InfraSection, type InfraStore } from './infraSettingsStore.js';
import { ConfigConflictError, REDACTED, type ConfigRow } from './manager.js';

export interface DbInfraStoreOptions {
  /** The service database, migrated with `coreMigrations`. */
  database: () => Promise<DbClient> | DbClient;
  /** The environment's values; give every field that may be saved a value. */
  environment: InfraStore['environment'];
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Picks the sections out of a `bootstrap.json` that does not name them `redis` and `s3`. */
  readBootstrap?: (file: BootstrapConfig) => Pick<InfraConfig, 'redis' | 's3'>;
  /** A `bootstrap.json` that could not be imported; it is tried again at the next read. */
  onImportError?: (error: unknown) => void;
}

const SECTIONS = ['redis', 's3'] as const;
type Section = (typeof SECTIONS)[number];
type Entry = Section | 'version';
/** Marked on imported `bootstrap.json` rows so an environment-named server still wins. */
const IMPORTED_MARK = '_imported';
/** The saved rows, and why `bootstrap.json` could not be imported in the read that loaded them. */
type Read = { stored: Map<string, ConfigRow>; failure?: { error: unknown } };

const rowKey = (name: Entry): string => `infra_settings.${name}`;

function hasServer(name: Section, section: InfraSection): boolean {
  return ADDRESS_FIELDS[name].some((key) => {
    const value = section[key];
    return typeof value === 'string' ? value.trim() !== '' : Boolean(value);
  });
}

/** `values` without the fields `section` does not have or has with another type. */
function known(section: InfraSection, values: unknown): InfraSection {
  if (!isPlainObject(values)) return {};
  return Object.fromEntries(
    Object.entries(values).filter(([key, value]) => Object.hasOwn(section, key) && typeof value === typeof section[key]),
  );
}

/** What is kept of `next`: the fields the environment does not already give. */
function changes(name: Section, next: InfraSection, environment: InfraSection): InfraSection {
  const unit = [...ADDRESS_FIELDS[name], ...SECRET_FIELDS[name]];
  const whole = unit.some((key) => next[key] !== environment[key]);
  return Object.fromEntries(
    Object.entries(next).filter(([key, value]) => value !== environment[key] || (whole && unit.includes(key))),
  );
}

/** Formats an import failure for logs and errors without exposing file contents or secrets. */
function describeImportError(error: unknown): string {
  // Safe for callers by contract, such as the missing APP_ENCRYPTION_KEY.
  if (error instanceof PublicError) return error.message;
  if (
    error instanceof SyntaxError ||
    (error instanceof Error &&
      (error.cause instanceof SyntaxError || error.message.startsWith('Invalid bootstrap config JSON')))
  ) {
    return 'invalid JSON';
  }
  if (error instanceof Error && error.message.startsWith('Invalid bootstrap config')) {
    return 'expected a JSON object';
  }
  if (error instanceof Error && error.name === 'EncryptionKeyError') {
    return error.message;
  }
  if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return `read failed (${(error as { code: string }).code})`;
  }
  return error instanceof Error ? error.name : 'unknown error';
}

export function createDbInfraStore(options: DbInfraStoreOptions): Required<InfraStore> {
  const { database, environment, env = process.env, readBootstrap } = options;
  const onImportError =
    options.onImportError ??
    // Log a sanitized cause: JSON errors can quote file contents, secrets included.
    ((error) => console.warn(`bootstrap.json could not be imported (${describeImportError(error)}); saved settings are unchanged`));
  let imported = false;
  const inMemory = new Map<Section, InfraSection>();

  const table = async () => createDbConfigStore(await database());

  const rows = async (): Promise<Map<string, ConfigRow>> =>
    new Map((await (await table()).loadAll()).map((row) => [row.key, row]));

  const decode = (row: ConfigRow): unknown => JSON.parse(decryptSecret(row.value, { env }));

  function encode(name: Entry, value: unknown): ConfigRow {
    if (!hasEncryptionKey(env)) {
      throw new PublicError(400, 'invalid_request', 'APP_ENCRYPTION_KEY is required to save infrastructure settings');
    }
    return { key: rowKey(name), value: encryptSecret(JSON.stringify(value), { env }), isSecret: true, updatedAt: new Date() };
  }

  /** Writes the row only if it still holds what was read; `undefined` means it must not exist. */
  async function write(row: ConfigRow, before: ConfigRow | undefined): Promise<boolean> {
    return (await table()).compareAndSet!(row, before?.value ?? null);
  }

  async function importBootstrap(stored: Map<string, ConfigRow>): Promise<{ added: boolean; failure?: Read['failure'] }> {
    const current = await environment();
    const added: ConfigRow[] = [];
    const memory: Partial<Record<Section, InfraSection>> = {};
    const keyed = hasEncryptionKey(env);
    try {
      const file = loadBootstrapConfig({ env });
      const sections = readBootstrap ? readBootstrap(file) : (file as InfraConfig);
      for (const name of SECTIONS) {
        const base = current[name];
        if (!base || stored.has(rowKey(name))) continue;
        const found = Object.fromEntries(
          Object.entries(known(base, sections[name])).filter(([, value]) => value !== '' && value !== REDACTED),
        );
        if (Object.keys(found).length === 0) continue;
        const value = changes(name, { ...base, ...decryptSecretsInObject(found, { env }) }, base);
        if (keyed) {
          added.push(encode(name, { ...value, [IMPORTED_MARK]: true }));
        } else {
          memory[name] = value;
        }
      }
    } catch (error) {
      onImportError(error);
      return { added: false, failure: { error } };
    }
    for (const [name, value] of Object.entries(memory) as [Section, InfraSection][]) {
      inMemory.set(name, value);
    }
    // Insert only: a value saved meanwhile wins.
    for (const row of added) await write(row, undefined);
    imported = true;
    return { added: added.length > 0 };
  }

  async function read(): Promise<Read> {
    const stored = await rows();
    if (imported) return { stored };
    const { added, failure } = await importBootstrap(stored);
    return { stored: added ? await rows() : stored, failure };
  }

  function merge(current: InfraConfig, stored: Map<string, ConfigRow>): InfraConfig {
    const merged: InfraConfig = { ...current };
    for (const name of SECTIONS) {
      const base = current[name];
      if (!base) continue;
      const row = stored.get(rowKey(name));
      if (row) {
        const value = decode(row);
        if (!isPlainObject(value)) throw new Error(`Saved ${name} settings are not a JSON object`);
        if (value[IMPORTED_MARK] === true && hasServer(name, base)) continue;
        merged[name] = { ...base, ...known(base, value) };
        continue;
      }
      const fileSection = inMemory.get(name);
      if (fileSection && !hasServer(name, base)) {
        merged[name] = { ...base, ...known(base, fileSection) };
      }
    }
    const version = stored.get(rowKey('version'));
    if (version && current.version !== undefined) merged.version = decode(version) as number;
    return merged;
  }

  return {
    environment,

    async saved() {
      const { stored } = await read();
      return merge(await environment(), stored);
    },

    async save(patch) {
      const { stored, failure } = await read();
      const current = await environment();
      if (failure && SECTIONS.some((name) => patch[name] && current[name] && !stored.has(rowKey(name)))) {
        throw new PublicError(
          400,
          'invalid_request',
          `Cannot save infrastructure settings while bootstrap.json cannot be imported (${describeImportError(failure.error)})`,
        );
      }
      // Fails here, before any write, when a saved value cannot be read.
      const merged = merge(current, stored);
      const next: [Entry, unknown][] = [];
      for (const name of SECTIONS) {
        const base = current[name];
        if (patch[name] && base) next.push([name, changes(name, { ...merged[name], ...patch[name] }, base)]);
      }
      if (patch.version !== undefined) next.push(['version', patch.version]);
      const writes = next.map(([name, value]) => [name, encode(name, value)] as const);
      for (const [name, row] of writes) {
        if (!(await write(row, stored.get(rowKey(name))))) throw new ConfigConflictError(rowKey(name));
      }
    },
  };
}
