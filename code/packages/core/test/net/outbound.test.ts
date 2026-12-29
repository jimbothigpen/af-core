import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOutboundSettingsProvider } from '../../src/config/outbound.js';
import { createGuardedFetch, isDeliverableUrl, resolveTarget } from '../../src/net/index.js';

const BLOCKED = { code: 'blocked_address' };
const LAN = 'http://192.168.1.10/'; // af-verify-scrub-ignore: synthetic RFC1918 test fixture
const ULA = 'http://[fd12::1]/';
const METADATA = 'http://169.254.169.254/';
const reach = (url: string, options: Parameters<typeof resolveTarget>[1] = {}) => resolveTarget(new URL(url), options);

const NAMES = ['OUTBOUND_ALLOW_PRIVATE', 'OUTBOUND_ALLOWED_HOSTS', 'SCRAPER_ALLOW_INTERNAL_URLS', 'SCRAPER_ALLOWED_INTERNAL_HOSTS'];
beforeEach(() => { for (const name of NAMES) vi.stubEnv(name, undefined); });
afterEach(() => {
  setOutboundSettingsProvider(undefined);
  vi.unstubAllEnvs();
});

describe('outbound defaults', () => {
  it('allows private addresses when nothing is set', async () => {
    for (const url of [LAN, ULA, 'http://127.0.0.1/']) await expect(reach(url, { env: {} })).resolves.toBeDefined();
    await expect(isDeliverableUrl(LAN, { env: {} })).resolves.toBe(true);
    await expect(isDeliverableUrl(LAN)).resolves.toBe(true);
  });

  it('keeps metadata and link-local addresses refused', async () => {
    await expect(reach(METADATA, { env: {} })).rejects.toMatchObject(BLOCKED);
    await expect(reach('http://[fe80::1]/', { env: {} })).rejects.toMatchObject(BLOCKED);
  });
});

describe('outbound blocking by environment', () => {
  const env = { OUTBOUND_ALLOW_PRIVATE: 'false' };

  it('refuses private addresses', async () => {
    await expect(reach(LAN, { env })).rejects.toMatchObject(BLOCKED);
    await expect(createGuardedFetch({ env })('http://127.0.0.1/')).rejects.toMatchObject(BLOCKED);
    await expect(isDeliverableUrl(LAN, { env })).resolves.toBe(false);
  });

  it('allows hosts of OUTBOUND_ALLOWED_HOSTS only', async () => {
    const listed = { ...env, OUTBOUND_ALLOWED_HOSTS: '192.168.1.10' }; // af-verify-scrub-ignore: synthetic RFC1918 test fixture
    await expect(reach(LAN, { env: listed })).resolves.toBeDefined();
    await expect(reach('http://192.168.1.11/', { env: listed })).rejects.toMatchObject(BLOCKED); // af-verify-scrub-ignore: synthetic RFC1918 test fixture
  });

  it('honours the SCRAPER_ aliases when the OUTBOUND_ names are unset', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const legacy = { SCRAPER_ALLOW_INTERNAL_URLS: 'false', SCRAPER_ALLOWED_INTERNAL_HOSTS: '192.168.1.10' }; // af-verify-scrub-ignore: synthetic RFC1918 test fixture
    await expect(reach(LAN, { env: legacy })).resolves.toBeDefined();
    await expect(reach('http://192.168.1.11/', { env: legacy })).rejects.toMatchObject(BLOCKED); // af-verify-scrub-ignore: synthetic RFC1918 test fixture
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SCRAPER_ALLOW_INTERNAL_URLS is deprecated'));
    await expect(reach(LAN, { env: { SCRAPER_ALLOW_INTERNAL_URLS: 'false', OUTBOUND_ALLOW_PRIVATE: 'true' } })).resolves.toBeDefined();
    warn.mockRestore();
  });
});

describe('outbound runtime settings', () => {
  it('applies changes without a restart, for every helper', async () => {
    let saved: { allowPrivate?: boolean; allowedHosts?: string } = {};
    setOutboundSettingsProvider(async () => saved);
    const guarded = createGuardedFetch({ env: {} });
    await expect(reach(LAN, { env: {} })).resolves.toBeDefined();

    saved = { allowPrivate: false };
    await expect(reach(LAN, { env: {} })).rejects.toMatchObject(BLOCKED);
    await expect(guarded('http://127.0.0.1/')).rejects.toMatchObject(BLOCKED);
    await expect(isDeliverableUrl(LAN, { env: {} })).resolves.toBe(false);

    saved = { allowPrivate: false, allowedHosts: '192.168.1.10' }; // af-verify-scrub-ignore: synthetic RFC1918 test fixture
    await expect(reach(LAN, { env: {} })).resolves.toBeDefined();
    await expect(reach('http://192.168.1.11/', { env: {} })).rejects.toMatchObject(BLOCKED); // af-verify-scrub-ignore: synthetic RFC1918 test fixture
  });

  it('wins over the environment, and explicit options win over both', async () => {
    setOutboundSettingsProvider(() => ({ allowPrivate: false, allowedHosts: '' }));
    const env = { OUTBOUND_ALLOW_PRIVATE: 'true', OUTBOUND_ALLOWED_HOSTS: '192.168.1.10' }; // af-verify-scrub-ignore: synthetic RFC1918 test fixture
    await expect(reach(LAN, { env })).rejects.toMatchObject(BLOCKED);
    await expect(reach(LAN, { env, egress: 'private' })).resolves.toBeDefined();
    await expect(reach(LAN, { env, allowedHosts: ['192.168.1.10'] })).resolves.toBeDefined(); // af-verify-scrub-ignore: synthetic RFC1918 test fixture
  });

  it('refuses the call when the saved settings cannot be read without leaking internal text', async () => {
    setOutboundSettingsProvider(async () => { throw new Error('database down'); });
    const err = await reach(LAN, { env: {} }).catch((e) => e);
    expect(err).toMatchObject({ name: 'SafeFetchError', code: 'settings_unavailable' });
    expect(err.message).not.toContain('database down');
  });
});
