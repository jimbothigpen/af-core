/** Every step of a user stands in the audit log, on SQLite and (with `TEST_DATABASE_URL`) PostgreSQL. */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SCRYPT_PARAMS, hashPassword } from '@agent-fabric/core/auth';

const BASE = 'http://localhost:3000';
let tempDir: string;
const password = randomBytes(12).toString('hex');

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'af-template-audit-'));
  process.env.DATA_DIR = tempDir;
  if (process.env.TEST_DATABASE_URL) {
    process.env.DB_BACKEND = 'postgres';
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  }
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
  process.env.LOCAL_ADMIN_USERNAME = 'audit-admin';
  process.env.LOCAL_ADMIN_PASSWORD_HASH = await hashPassword(password, { ...DEFAULT_SCRYPT_PARAMS, N: 1024 });
});

afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

function send(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, ...headers },
    body: JSON.stringify(body),
  });
}

async function signIn(username: string, pass: string): Promise<string> {
  const { POST } = await import('../src/app/api/auth/login/route');
  const response = await POST(send('/api/auth/login', { username, password: pass }));
  expect(response.status).toBe(200);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

describe('audit trail', () => {
  it('records sign-in, sign-out, user changes and MCP tool calls', async () => {
    const { POST: createUser } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { POST: changePassword } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { POST: logout } = await import('../src/app/api/auth/logout/route');
    const { POST: mcp } = await import('../src/app/api/mcp/route');
    const { GET: audit } = await import('../src/app/api/audit/route');
    const { getApiKeyStore } = await import('../src/lib/auth');

    const admin = await signIn('audit-admin', password);
    const username = `audit-${randomBytes(4).toString('hex')}`;
    const created = await createUser(send('/api/auth/local-users', { username, password, role: 'user' }, { cookie: admin }));
    expect(created.status).toBe(201);
    const user = await signIn(username, password);
    const changed = await changePassword(
      send('/api/auth/local-users/password', { currentPassword: password, newPassword: `${password}-2` }, { cookie: user }),
    );
    expect(changed.status).toBe(200);
    const key = await (await getApiKeyStore()).create({ name: 'audit', scopes: ['template:mcp:run'] });
    const called = await mcp(send('/api/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'template_echo', arguments: { message: 'hi' } },
    }, { authorization: `Bearer ${key.key}`, accept: 'application/json, text/event-stream' }));
    expect(called.status).toBe(200);
    expect((await logout(send('/api/auth/logout', {}, { cookie: admin, accept: 'application/json' }))).status).toBeLessThan(400);

    const reader = await signIn('audit-admin', password);
    const response = await audit(new Request(`${BASE}/api/audit?limit=100`, { headers: { cookie: reader } }));
    const { items } = await response.json() as { items: { action: string; resourceId?: string | null }[] };
    const actions = items.map((item) => item.action);
    expect(actions).toEqual(expect.arrayContaining([
      'session.login', 'session.logout', 'local_user.created', 'local_user.password_changed', 'mcp.tool.call',
    ]));
    expect(items.find((item) => item.action === 'mcp.tool.call')?.resourceId).toBe('template_echo');
  });

  it('serves API keys, the audit log and local users to an admin key, and refuses another key', async () => {
    const keys = await import('../src/app/api/keys/route');
    const { DELETE: revoke } = await import('../src/app/api/keys/[id]/route');
    const { GET: audit } = await import('../src/app/api/audit/route');
    const { GET: users } = await import('../src/app/api/auth/local-users/[[...path]]/route');
    const { getApiKeyStore } = await import('../src/lib/auth');
    const store = await getApiKeyStore();
    const bearer = async (scopes: string[]) => ({
      authorization: `Bearer ${(await store.create({ name: 'routes', scopes })).key}`,
    });
    const get = (path: string, headers: Record<string, string>) => new Request(`${BASE}${path}`, { headers });
    // A key request carries no Origin and no cookie.
    const create = (headers: Record<string, string>) => new Request(`${BASE}/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ name: 'made-by-key', scopes: ['template:mcp:run'] }),
    });

    const admin = await bearer(['template:admin']);
    expect((await keys.GET(get('/api/keys', admin))).status).toBe(200);
    const created = await keys.POST(create(admin));
    expect(created.status).toBe(201);
    const { id } = await created.json() as { id: string };
    expect((await revoke(new Request(`${BASE}/api/keys/${id}`, { method: 'DELETE', headers: admin }))).status).toBe(200);
    expect((await audit(get('/api/audit', admin))).status).toBe(200);
    expect((await users(get('/api/auth/local-users', admin))).status).toBe(200);

    const configWrite = await bearer(['template:config:write']);
    expect((await keys.GET(get('/api/keys', configWrite))).status).toBe(403);
    expect((await keys.POST(create(configWrite))).status).toBe(403);
    expect((await audit(get('/api/audit', configWrite))).status).toBe(403);
    expect((await users(get('/api/auth/local-users', configWrite))).status).toBe(403);

    const other = await bearer(['template:mcp:run']);
    expect((await keys.GET(get('/api/keys', other))).status).toBe(403);
    expect((await keys.POST(create(other))).status).toBe(403);
    expect((await audit(get('/api/audit', other))).status).toBe(403);
    expect((await users(get('/api/auth/local-users', other))).status).toBe(403);

    const wrong = { authorization: 'Bearer not-a-key' };
    expect((await keys.GET(get('/api/keys', wrong))).status).toBe(401);
    expect((await audit(get('/api/audit', wrong))).status).toBe(401);
  });
});
