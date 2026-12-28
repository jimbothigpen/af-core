/**
 * Where a user's preferences are kept: `local_users.preferences` for a local
 * user, `users.preferences` for everyone else. A user without a row (an OIDC
 * sign-in that the service does not record, the environment admin) gets one
 * on the first write.
 */

import { createHash } from 'node:crypto';
import type { DbClient } from '../db/client.js';
import { withTransaction, type TransactionClient } from '../db/transaction.js';
import { isPlainObject } from './util.js';

export interface PreferencesOwner {
  tenantId: string;
  subject: string;
  /** `local` also matches a local user by name; `oidc` never matches a local user. */
  authMethod?: string;
}

export interface PreferencesStore {
  get(owner: PreferencesOwner): Promise<Record<string, unknown>>;
  /** Reads, changes and writes under a lock; a throwing `change` writes nothing. */
  update(
    owner: PreferencesOwner,
    change: (current: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}

type Table = 'users' | 'local_users';
interface Row {
  table: Table;
  id: string;
  preferences: Record<string, unknown>;
}

async function query(tx: DbClient | TransactionClient, text: string, values: unknown[]): Promise<Record<string, unknown>[]> {
  if (tx.backend === 'postgres') {
    let at = 0;
    const numbered = text.replace(/\?/g, () => `$${++at}`);
    const runner = 'client' in tx ? tx.client : tx.pool;
    return (await runner.query<Record<string, unknown>>(numbered, values)).rows;
  }
  const statement = tx.sqlite.prepare(text);
  if (statement.reader) return statement.all(...values) as Record<string, unknown>[];
  statement.run(...values);
  return [];
}

function parse(value: unknown): Record<string, unknown> {
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return {};
    }
  }
  return isPlainObject(parsed) ? parsed : {};
}

/** The environment admin is not an OIDC subject, even when the two read the same. */
const isEnvAdmin = ({ subject, authMethod }: PreferencesOwner): boolean =>
  authMethod !== 'oidc' && subject.startsWith('env:');

/** The id of the row made for a subject: the same each time, so two first writes make one row. */
function rowId(owner: PreferencesOwner): string {
  const kind = isEnvAdmin(owner) ? 'env' : 'oidc';
  const hex = createHash('sha256').update(JSON.stringify(['af-preferences', owner.tenantId, kind, owner.subject])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function findRow(tx: DbClient | TransactionClient, owner: PreferencesOwner, lock: boolean): Promise<Row | null> {
  const { tenantId, subject, authMethod } = owner;
  const suffix = lock && tx.backend === 'postgres' ? ' FOR UPDATE' : '';
  const find = async (table: Table, column: string, value: string): Promise<Row | null> => {
    const [row] = await query(
      tx,
      `SELECT id, preferences FROM ${table} WHERE tenant_id = ? AND ${column} = ? ORDER BY id LIMIT 1${suffix}`,
      [tenantId, value],
    );
    return row ? { table, id: String(row.id), preferences: parse(row.preferences) } : null;
  };
  const asText = tx.backend === 'postgres' ? 'id::text' : 'id';

  if (authMethod !== 'oidc' && !isEnvAdmin(owner)) {
    const local =
      (await find('local_users', asText, subject)) ??
      (authMethod === 'local' ? await find('local_users', 'username', subject) : null);
    if (local) return local;
  }
  return (
    (await find('users', asText, subject)) ??
    (await find('users', asText, rowId(owner))) ??
    (isEnvAdmin(owner) ? null : await find('users', 'oidc_subject', subject))
  );
}

async function createRow(tx: TransactionClient, owner: PreferencesOwner): Promise<void> {
  const oidcSubject = isEnvAdmin(owner) ? null : owner.subject;
  if (tx.backend === 'postgres') {
    await query(tx, 'INSERT INTO users (id, tenant_id, oidc_subject) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING', [
      rowId(owner), owner.tenantId, oidcSubject,
    ]);
    return;
  }
  const now = Date.now();
  await query(
    tx,
    'INSERT INTO users (id, tenant_id, oidc_subject, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
    [rowId(owner), owner.tenantId, oidcSubject, now, now],
  );
}

/** Preferences in the core tables; needs `coreMigrations` (or `usersMigrations` and `localUsersMigrations`). */
export function createDbPreferencesStore(client: DbClient): PreferencesStore {
  return {
    async get(owner) {
      return (await findRow(client, owner, false))?.preferences ?? {};
    },
    update(owner, change) {
      return withTransaction(client, async (tx) => {
        let row = await findRow(tx, owner, true);
        // Refuse before a row is made: a rolled back insert would do, but costs a write.
        if (!row) {
          change({});
          await createRow(tx, owner);
          row = await findRow(tx, owner, true);
          if (!row) throw new Error('No row for the preferences of this user');
        }
        const next = change(row.preferences);
        await query(tx, `UPDATE ${row.table} SET preferences = ? WHERE tenant_id = ? AND ${tx.backend === 'postgres' ? 'id::text' : 'id'} = ?`, [
          JSON.stringify(next), owner.tenantId, row.id,
        ]);
        return next;
      });
    },
  };
}
