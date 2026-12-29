/**
 * Atomic sign-in upsert of an OIDC user into the `users` table, keyed on
 * `(issuer, oidc_subject)`, for PostgreSQL and SQLite.
 */

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { DbClient } from '../db/client.js';
import * as pgSchema from '../db/schema.pg.js';
import * as sqliteSchema from '../db/schema.sqlite.js';
import { normalizeTenantId } from './actor.js';

export interface OidcUserUpsertInput {
  /** The ID token's `iss`. */
  issuer: string;
  /** The ID token's `sub`. */
  subject: string;
  /** Blank or omitted keeps the stored value, as for `displayName`. */
  email?: string;
  displayName?: string;
  /** Replaces the stored groups; omitted keeps them. */
  groups?: string[];
  /** Set when the row is created; later sign-ins do not change it. */
  tenantId?: string;
  /** Set when the row is created (default `'user'`); later sign-ins do not change it. */
  role?: string;
  /** Sign-in time; defaults to now. */
  now?: Date;
}

export interface OidcUserRecord {
  id: string;
  issuer: string;
  oidcSubject: string;
  email: string | null;
  displayName: string | null;
  groups: string[];
  role: string;
  isActive: boolean;
  tenantId: string;
  sessionVersion: number;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** This call made the row. */
  created: boolean;
  /** Another row of the tenant holds `email`, so it was not stored on this one. */
  emailConflict: boolean;
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const err = current as { code?: unknown; cause?: unknown };
    if (err.code === '23505') return true;
    if (typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT')) return true;
    current = err.cause;
  }
  return false;
}

/**
 * Creates the user of `(issuer, subject)` or records a new sign-in on it, in one
 * statement. A disabled user (`isActive: false`) keeps its `lastLoginAt`; the
 * caller decides what else to refuse. Rows are never matched by email.
 * Requires `coreMigrations` (`0024_users_identity_key`).
 */
export async function upsertOidcUser(client: DbClient, input: OidcUserUpsertInput): Promise<OidcUserRecord> {
  const { issuer, subject } = input;
  if (!issuer?.trim()) throw new TypeError('upsertOidcUser requires an issuer');
  if (!subject?.trim()) throw new TypeError('upsertOidcUser requires a subject');

  // Both backends share column names and query builder methods; SQLite builders are thenable.
  const db = client.db as unknown as NodePgDatabase<typeof pgSchema>;
  const users = (client.backend === 'postgres' ? pgSchema.users : sqliteSchema.users) as typeof pgSchema.users;

  const now = input.now ?? new Date();
  const id = randomUUID();
  const email = input.email?.trim() || null;
  const displayName = input.displayName?.trim() || null;

  const write = async (storedEmail: string | null) => {
    const [row] = await db
      .insert(users)
      .values({
        id,
        issuer,
        oidcSubject: subject,
        email: storedEmail,
        displayName,
        groups: input.groups ?? [],
        role: input.role ?? 'user',
        tenantId: normalizeTenantId(input.tenantId),
        lastLoginAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [users.issuer, users.oidcSubject],
        set: {
          email: sql`coalesce(excluded.email, ${users.email})`,
          displayName: sql`coalesce(excluded.display_name, ${users.displayName})`,
          ...(input.groups ? { groups: sql`excluded.groups` } : {}),
          lastLoginAt: sql`case when ${users.isActive} then excluded.last_login_at else ${users.lastLoginAt} end`,
          updatedAt: sql`excluded.updated_at`,
        },
      })
      .returning();
    return row!;
  };

  const result = (row: Awaited<ReturnType<typeof write>>, emailConflict: boolean): OidcUserRecord => ({
    id: row.id,
    issuer,
    oidcSubject: subject,
    email: row.email,
    displayName: row.displayName,
    groups: row.groups,
    role: row.role,
    isActive: row.isActive,
    tenantId: row.tenantId,
    sessionVersion: row.sessionVersion,
    lastLoginAt: row.lastLoginAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    created: row.id === id,
    emailConflict,
  });

  // PostgreSQL checks the email index before the identity arbiter's insert is
  // final, so a concurrent first sign-in can fail once on it; the second try updates.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return result(await write(email), false);
    } catch (error) {
      if (email === null || !isUniqueViolation(error)) throw error;
    }
  }
  return result(await write(null), true);
}
