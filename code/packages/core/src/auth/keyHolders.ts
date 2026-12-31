/**
 * Names and owners of the local keys this process has authenticated, so that
 * audit entries whose actor is a key id stay readable after the key is deleted.
 */

export interface KeyHolder {
  name: string;
  owner: string | null;
}

const MAX_KEY_HOLDERS = 10_000;

// Shared through `globalThis`: separately bundled entries must see one map.
const stateKey = Symbol.for('@agent-fabric/core/key-holders.v1');
const shared = globalThis as typeof globalThis & { [stateKey]?: Map<string, KeyHolder> };
const holders = shared[stateKey] ??= new Map<string, KeyHolder>();

export function rememberKeyHolder(record: {
  id: string;
  name?: string;
  userId?: string | null;
  subject?: string | null;
  createdBy?: string | null;
}): void {
  if (!record.name) return;
  holders.delete(record.id);
  holders.set(record.id, { name: record.name, owner: record.userId ?? record.subject ?? record.createdBy ?? null });
  if (holders.size > MAX_KEY_HOLDERS) holders.delete(holders.keys().next().value as string);
}

/** Adds `keyHolder` to an audit `detail` when `actor` is the id of a known key. */
export function withKeyHolder(detail: unknown, actor: string | null | undefined): unknown {
  const keyHolder = actor ? holders.get(actor) : undefined;
  if (!keyHolder) return detail;
  if (detail === undefined || detail === null) return { keyHolder };
  if (typeof detail === 'object' && !Array.isArray(detail) && !(detail instanceof Date) && !(detail instanceof Error)) {
    return { ...(detail as Record<string, unknown>), keyHolder };
  }
  return { detail, keyHolder };
}
