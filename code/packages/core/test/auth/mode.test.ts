import { describe, expect, it } from 'vitest';
import {
  AuthConfigurationError,
  hasLocalAuth,
  isOpenDevMode,
  requireAuthConfigured,
  resolveAuthMode,
} from '../../src/auth/mode.js';

const LOCAL_ADMIN = {
  LOCAL_ADMIN_USERNAME: 'admin',
  LOCAL_ADMIN_PASSWORD_HASH: 'scrypt$16384$8$1$c2FsdA$aGFzaA',
};

describe('resolveAuthMode (X1)', () => {
  it('requires auth when OIDC is enabled', () => {
    const mode = resolveAuthMode({ oidcEnabled: true, env: {} });
    expect(mode.mode).toBe('required');
    expect(mode.configured).toBe(true);
    expect(mode.reason).toBe('oidc');
  });

  it('requires auth with a local admin even when OIDC is off', () => {
    const mode = resolveAuthMode({ oidcEnabled: false, env: LOCAL_ADMIN });
    expect(mode.mode).toBe('required');
    expect(mode.configured).toBe(true);
    expect(mode.reason).toBe('local-user');
    expect(mode.localAdminConfigured).toBe(true);
  });

  it('honours a service-owned local user store', () => {
    const mode = resolveAuthMode({ oidcEnabled: false, localUserSource: true, env: {} });
    expect(mode.configured).toBe(true);
    expect(mode.reason).toBe('local-user');
  });

  it('reports unconfigured when nothing can authenticate', () => {
    const mode = resolveAuthMode({ oidcEnabled: false, env: { LOCAL_LOGIN_ENABLED: 'false' } });
    expect(mode.mode).toBe('required');
    expect(mode.configured).toBe(false);
    expect(mode.reason).toBe('unconfigured');
  });

  it('treats local creds as absent when local login is disabled', () => {
    const mode = resolveAuthMode({ oidcEnabled: false, env: { ...LOCAL_ADMIN, LOCAL_LOGIN_ENABLED: 'false' } });
    expect(mode.configured).toBe(false);
  });

  it('only opens up with an explicit AUTH_MODE=open-dev', () => {
    const warnings: string[] = [];
    const mode = resolveAuthMode({ oidcEnabled: false, env: { AUTH_MODE: 'open-dev' }, warn: (m) => warnings.push(m) });
    expect(mode.mode).toBe('open-dev');
    expect(mode.reason).toBe('open-dev');
    expect(warnings[0]).toMatch(/authentication is DISABLED/);
    expect(isOpenDevMode({ AUTH_MODE: 'OPEN-DEV' })).toBe(true);
    expect(isOpenDevMode({ AUTH_MODE: 'open' })).toBe(false);
  });
});

describe('requireAuthConfigured (X1)', () => {
  it('throws when no auth is configured', () => {
    expect(() => requireAuthConfigured({ oidcEnabled: false, env: {} })).toThrow(AuthConfigurationError);
  });

  it('succeeds with OIDC, local admin, or open-dev', () => {
    expect(requireAuthConfigured({ oidcEnabled: true, env: {} }).configured).toBe(true);
    expect(requireAuthConfigured({ oidcEnabled: false, env: LOCAL_ADMIN }).configured).toBe(true);
    expect(requireAuthConfigured({ oidcEnabled: false, env: { AUTH_MODE: 'open-dev' }, warn: () => {} }).mode).toBe(
      'open-dev',
    );
  });

  it('hasLocalAuth mirrors the resolver', () => {
    expect(hasLocalAuth(LOCAL_ADMIN)).toBe(true);
    expect(hasLocalAuth({})).toBe(false);
  });
});
