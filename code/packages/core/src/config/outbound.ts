/**
 * Saved runtime settings of outgoing calls. `safeFetch` and everything built on it ask the
 * registered provider before each call and redirect, so a change needs no restart.
 */
import type { ConfigManager } from './manager.js';

export interface OutboundSettings {
  /** `outbound.allowPrivate`; absent when nothing is saved. */
  allowPrivate?: boolean;
  /** `outbound.allowedHosts`, comma-separated; absent when nothing is saved. */
  allowedHosts?: string;
}

export type OutboundSettingsProvider = () => OutboundSettings | Promise<OutboundSettings>;

// A bundler may load this module more than once; the provider is one per process.
const KEY = Symbol.for('@agent-fabric/core.outboundSettings');
const shared = globalThis as typeof globalThis & { [KEY]?: OutboundSettingsProvider };

/** Registers the source of saved settings; `undefined` removes it. A failing provider refuses the call. */
export function setOutboundSettingsProvider(provider: OutboundSettingsProvider | undefined): void {
  shared[KEY] = provider;
}

export async function getSavedOutboundSettings(): Promise<OutboundSettings> {
  return (await shared[KEY]?.()) ?? {};
}

/**
 * The saved values of a manager whose schema holds `outboundSettingsDefinition`. Environment and
 * defaults are left to `safeFetch`. Call `load()` first to see what other processes have saved.
 */
export function configManagerOutboundSettings(manager: Pick<ConfigManager, 'getRaw'>): OutboundSettings {
  const allowPrivate = manager.getRaw('outbound.allowPrivate');
  const allowedHosts = manager.getRaw('outbound.allowedHosts');
  return {
    ...(allowPrivate === undefined
      ? {}
      : { allowPrivate: ['1', 'true', 'yes', 'on'].includes(allowPrivate.trim().toLowerCase()) }),
    ...(allowedHosts === undefined ? {} : { allowedHosts }),
  };
}
