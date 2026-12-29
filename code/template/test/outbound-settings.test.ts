/** Private outgoing addresses: allowed by default, blocked and listed from `/api/settings`. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const BASE = 'http://localhost';
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-outbound-'));
  for (const name of ['OUTBOUND_ALLOW_PRIVATE', 'OUTBOUND_ALLOWED_HOSTS', 'SCRAPER_ALLOW_INTERNAL_URLS', 'SCRAPER_ALLOWED_INTERNAL_HOSTS', 'DATABASE_URL']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('LOCAL_ADMIN_USERNAME', 'breakglass-admin');
  vi.stubEnv('LOCAL_ADMIN_PASSWORD', 'admin-password-123');
  vi.stubEnv('APP_ENCRYPTION_KEY', 'k'.repeat(48));
  vi.stubEnv('SESSION_SECRET', 's'.repeat(48));
});

afterAll(async () => {
  const { setOutboundSettingsProvider } = await import('@agent-fabric/core/config');
  setOutboundSettingsProvider(undefined);
  await (await (await import('../src/lib/server')).getDb()).close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('outbound settings of a copy of the template', () => {
  it('applies what an authorized caller saves to later outgoing calls', async () => {
    const { runBoot } = await import('../src/lib/boot');
    await runBoot();
    const { isDeliverableUrl } = await import('@agent-fabric/core/net');
    const { POST: login } = await import('../src/app/api/auth/login/route');
    const signedIn = await login(new Request(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'breakglass-admin', password: 'admin-password-123' }),
    }));
    const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
    const settings = await import('../src/app/api/settings/route');
    const save = async (body: unknown) => {
      const response = await settings.PATCH(new Request(`${BASE}/api/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie, origin: BASE },
        body: JSON.stringify(body),
      }));
      expect(response.status, await response.clone().text()).toBe(200);
    };

    await expect(isDeliverableUrl('http://192.168.1.10/')).resolves.toBe(true);
    await save({ 'outbound.allowPrivate': false });
    await expect(isDeliverableUrl('http://192.168.1.10/')).resolves.toBe(false);
    await save({ 'outbound.allowedHosts': '192.168.1.10' });
    await expect(isDeliverableUrl('http://192.168.1.10/')).resolves.toBe(true);
    await expect(isDeliverableUrl('http://192.168.1.11/')).resolves.toBe(false);
  });
});
