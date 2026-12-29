import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createOidcClient, createOidcHandlers, createSessionManager, upsertOidcUser,
  type OidcHandlersOptions,
} from '../../src/auth/index.js';
import { coreMigrations, createDbClient, runAdvisoryMigrations, type DbClient } from '../../src/db/index.js';
import { createPgTestSchema, getTestDatabaseUrl, logPgSkip, type PgTestSchema } from '../pg/helpers.js';
import { futureClaims, generateTestKey, signJwt } from './jwt-helpers.js';

const ISS = 'https://idp.example.test';
const testDbUrl = getTestDatabaseUrl();

async function rows(client: DbClient): Promise<Array<Record<string, unknown>>> {
  const statement = 'SELECT * FROM users ORDER BY oidc_subject, issuer';
  if (client.backend === 'postgres') return (await client.pool.query(statement)).rows;
  return client.sqlite.prepare(statement).all() as Array<Record<string, unknown>>;
}

/** A client of the OIDC provider whose ID token carries `claims`; `signIn` runs login and callback. */
function handlersFor(options: Omit<OidcHandlersOptions, 'client' | 'sessions'>, claims: Record<string, unknown> = {}) {
  const key = generateTestKey('RS256');
  let nonce = '';
  const client = createOidcClient({
    issuer: ISS,
    clientId: 'client-1',
    redirectUri: 'https://app.example.test/cb',
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer: ISS, authorization_endpoint: `${ISS}/authorize`, token_endpoint: `${ISS}/token`, jwks_uri: `${ISS}/jwks` });
      }
      if (url === `${ISS}/jwks`) return Response.json({ keys: [key.publicJwk] });
      return Response.json({
        access_token: 'tok',
        token_type: 'Bearer',
        id_token: signJwt(futureClaims({ iss: ISS, aud: 'client-1', sub: 'sub-1', nonce, email: 'ada@example.test', name: 'Ada', groups: ['dev'], ...claims }), key),
      });
    }) as typeof fetch,
  });
  const sessions = createSessionManager({ service: 'test-app', secret: 'test-session-secret-at-least-32-chars!!' });
  const handlers = createOidcHandlers({ client, sessions, txSecret: 'test-tx-secret', ...options });
  return async function signIn(): Promise<Response> {
    const start = await handlers.login(new Request('https://app.example.test/login'));
    const authUrl = new URL(start.headers.get('location')!);
    nonce = authUrl.searchParams.get('nonce')!;
    return handlers.callback(new Request(`https://app.example.test/cb?code=c&state=${authUrl.searchParams.get('state')}`, {
      headers: { cookie: start.headers.get('set-cookie')!.split(';')[0]! },
    }));
  };
}

function suite(open: () => Promise<DbClient>): void {
  async function migrated(): Promise<DbClient> {
    const client = await open();
    await runAdvisoryMigrations(client, { migrations: coreMigrations });
    return client;
  }
  const identity = { issuer: ISS, subject: 'sub-1', email: 'ada@example.test', displayName: 'Ada', groups: ['dev'] };

  it('creates the row on first sign-in and updates profile and last login on the next', async () => {
    const client = await migrated();
    const first = await upsertOidcUser(client, { ...identity, role: 'admin', now: new Date(1_000_000) });
    expect(first).toMatchObject({
      issuer: ISS, oidcSubject: 'sub-1', email: 'ada@example.test', displayName: 'Ada', groups: ['dev'],
      role: 'admin', tenantId: 'default', isActive: true, created: true, emailConflict: false,
    });
    expect(first.lastLoginAt).toEqual(new Date(1_000_000));

    const second = await upsertOidcUser(client, {
      ...identity, email: 'ada@new.example.test', displayName: 'Ada L', groups: ['ops'], role: 'user', tenantId: 'other', now: new Date(2_000_000),
    });
    expect(second).toMatchObject({
      id: first.id, email: 'ada@new.example.test', displayName: 'Ada L', groups: ['ops'],
      role: 'admin', tenantId: 'default', created: false,
    });
    expect(second.lastLoginAt).toEqual(new Date(2_000_000));
    expect(second.createdAt).toEqual(first.createdAt);
    expect(await rows(client)).toHaveLength(1);
  });

  it('keeps stored values that a later sign-in does not carry', async () => {
    const client = await migrated();
    await upsertOidcUser(client, identity);
    const next = await upsertOidcUser(client, { issuer: ISS, subject: 'sub-1', email: ' ' });
    expect(next).toMatchObject({ email: 'ada@example.test', displayName: 'Ada', groups: ['dev'] });
  });

  it('keys on issuer and subject together', async () => {
    const client = await migrated();
    await upsertOidcUser(client, { issuer: ISS, subject: 'a' });
    await upsertOidcUser(client, { issuer: ISS, subject: 'b' });
    await upsertOidcUser(client, { issuer: 'https://other.example.test', subject: 'a' });
    expect(await rows(client)).toHaveLength(3);
  });

  it('resolves concurrent first sign-ins of one identity to a single row', async () => {
    const client = await migrated();
    for (let round = 0; round < 5; round += 1) {
      const input = { ...identity, subject: `race-${round}`, email: `race-${round}@example.test` };
      const users = await Promise.all(Array.from({ length: 10 }, () => upsertOidcUser(client, input)));
      expect(new Set(users.map((u) => u.id)).size).toBe(1);
      expect(users.filter((u) => u.created)).toHaveLength(1);
      expect(users.some((u) => u.emailConflict)).toBe(false);
    }
    expect(await rows(client)).toHaveLength(5);
  });

  it('never links or takes over another row by email', async () => {
    const client = await migrated();
    const owner = await upsertOidcUser(client, identity);
    const other = await upsertOidcUser(client, { ...identity, subject: 'sub-2' });
    expect(other).toMatchObject({ email: null, emailConflict: true, created: true });
    expect(other.id).not.toBe(owner.id);

    await upsertOidcUser(client, { ...identity, subject: 'sub-3', email: 'c@example.test' });
    const moved = await upsertOidcUser(client, { ...identity, subject: 'sub-3', displayName: 'C' });
    expect(moved).toMatchObject({ email: 'c@example.test', displayName: 'C', emailConflict: true, created: false });
    expect(await rows(client)).toHaveLength(3);
  });

  it('does not record a sign-in for a disabled user', async () => {
    const client = await migrated();
    await upsertOidcUser(client, { ...identity, now: new Date(1_000_000) });
    const off = 'UPDATE users SET is_active = ' + (client.backend === 'postgres' ? 'false' : '0');
    if (client.backend === 'postgres') await client.pool.query(off);
    else client.sqlite.exec(off);
    const user = await upsertOidcUser(client, { ...identity, now: new Date(2_000_000) });
    expect(user.isActive).toBe(false);
    expect(user.lastLoginAt).toEqual(new Date(1_000_000));
  });

  it('refuses an identity without issuer or subject', async () => {
    const client = await migrated();
    await expect(upsertOidcUser(client, { issuer: '', subject: 'a' })).rejects.toThrow(/issuer/);
    await expect(upsertOidcUser(client, { issuer: ISS, subject: ' ' })).rejects.toThrow(/subject/);
    expect(await rows(client)).toHaveLength(0);
  });

  it('createOidcHandlers with db records concurrent first sign-ins as one user', async () => {
    const client = await migrated();
    const signIns = [handlersFor({ db: client }), handlersFor({ db: client }), handlersFor({ db: client })];
    const results = await Promise.all(signIns.map((signIn) => signIn()));
    expect(results.map((r) => r.status)).toEqual([302, 302, 302]);
    const stored = await rows(client);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ issuer: ISS, oidc_subject: 'sub-1', email: 'ada@example.test', display_name: 'Ada' });
    expect(stored[0]!.last_login_at).toBeTruthy();
  });

  it('createOidcHandlers refuses a disabled user', async () => {
    const client = await migrated();
    const signIn = handlersFor({ db: client });
    expect((await signIn()).status).toBe(302);
    const off = 'UPDATE users SET is_active = ' + (client.backend === 'postgres' ? 'false' : '0');
    if (client.backend === 'postgres') await client.pool.query(off);
    else client.sqlite.exec(off);
    const refused = await signIn();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'access_denied' });
  });

  it('createOidcHandlers writes no row for a user that onUser rejects', async () => {
    const client = await migrated();
    expect((await handlersFor({ db: client, onUser: () => false })()).status).toBe(403);
    expect(await rows(client)).toHaveLength(0);
  });
}

describe('upsertOidcUser (sqlite)', () => {
  const clients: DbClient[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });
  suite(async () => {
    const client = await createDbClient({ backend: 'sqlite', sqlitePath: ':memory:' });
    clients.push(client);
    return client;
  });
});

describe.skipIf(!testDbUrl)('upsertOidcUser (postgres)', () => {
  let schema: PgTestSchema;
  beforeAll(async () => {
    schema = await createPgTestSchema(testDbUrl!, 'oidc_upsert');
  });
  afterEach(async () => {
    await schema.reset();
  });
  afterAll(async () => {
    await schema.drop();
  });
  suite(() => schema.createClient());
});
if (!testDbUrl) logPgSkip('upsertOidcUser');

describe('createOidcHandlers upsertUser', () => {
  it('receives the verified identity and takes precedence over db', async () => {
    const upsertUser = vi.fn(async () => ({ isActive: true }));
    expect((await handlersFor({ upsertUser })()).status).toBe(302);
    expect(upsertUser).toHaveBeenCalledWith(
      { issuer: ISS, subject: 'sub-1', email: 'ada@example.test', displayName: 'Ada', groups: ['dev'], tenantId: 'default', role: 'user' },
      expect.any(Request),
    );
  });

  it('answers 503 when the user cannot be stored', async () => {
    const res = await handlersFor({ upsertUser: async () => { throw new Error('db down'); } })();
    expect(res.status).toBe(503);
    expect(res.headers.getSetCookie().some((c) => c.startsWith('test-app_session='))).toBe(false);
  });
});
