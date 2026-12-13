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
    const mode = resolveAuthMode({
      oidcEnabled: false,
      bindHost: '127.0.0.1',
      env: { AUTH_MODE: 'open-dev' },
      warn: (m) => warnings.push(m),
    });
    expect(mode.mode).toBe('open-dev');
    expect(mode.reason).toBe('open-dev');
    expect(warnings[0]).toMatch(/authentication is DISABLED/);
    expect(isOpenDevMode({ AUTH_MODE: 'OPEN-DEV' })).toBe(true);
    expect(isOpenDevMode({ AUTH_MODE: 'open' })).toBe(false);
  });

  it('refuses AUTH_MODE=open-dev when the bind host is not stated', () => {
    expect(() => resolveAuthMode({ oidcEnabled: false, env: { AUTH_MODE: 'open-dev' } })).toThrow(
      /bind host not stated.*127\.0\.0\.1.*AUTH_OPEN_DEV_ALLOW_REMOTE/s,
    );
  });

  it('refuses AUTH_MODE=open-dev on a wildcard bind', () => {
    expect(() =>
      resolveAuthMode({ oidcEnabled: false, bindHost: '0.0.0.0', env: { AUTH_MODE: 'open-dev' } }),
    ).toThrow(AuthConfigurationError);
  });

  it.each(['127.0.0.1', '::1', 'localhost'])('accepts AUTH_MODE=open-dev on loopback %s', (bindHost) => {
    const mode = resolveAuthMode({ oidcEnabled: false, bindHost, env: { AUTH_MODE: 'open-dev' } });
    expect(mode.mode).toBe('open-dev');
    expect(mode.reason).toBe('open-dev');
  });

  it('allows AUTH_MODE=open-dev on a remote bind only with the escape hatch', () => {
    const warnings: string[] = [];
    const mode = resolveAuthMode({
      oidcEnabled: false,
      bindHost: '0.0.0.0',
      env: { AUTH_MODE: 'open-dev', AUTH_OPEN_DEV_ALLOW_REMOTE: '1' },
      warn: (m) => warnings.push(m),
    });
    expect(mode.mode).toBe('open-dev');
    expect(warnings[0]).toMatch(/non-loopback bind/);
  });

  it('leaves required auth unaffected by a wildcard bindHost', () => {
    const mode = resolveAuthMode({ oidcEnabled: true, bindHost: '0.0.0.0', env: {} });
    expect(mode.reason).toBe('oidc');
  });
});

describe('requireAuthConfigured (X1)', () => {
  it('throws when no auth is configured', () => {
    expect(() => requireAuthConfigured({ oidcEnabled: false, env: {} })).toThrow(AuthConfigurationError);
  });

  it('succeeds with OIDC, local admin, or open-dev', () => {
    expect(requireAuthConfigured({ oidcEnabled: true, env: {} }).configured).toBe(true);
    expect(requireAuthConfigured({ oidcEnabled: false, env: LOCAL_ADMIN }).configured).toBe(true);
    expect(
      requireAuthConfigured({ oidcEnabled: false, bindHost: '127.0.0.1', env: { AUTH_MODE: 'open-dev' }, warn: () => {} })
        .mode,
    ).toBe('open-dev');
  });

  it('propagates the open-dev non-loopback refusal', () => {
    expect(() =>
      requireAuthConfigured({ oidcEnabled: false, bindHost: '0.0.0.0', env: { AUTH_MODE: 'open-dev' } }),
    ).toThrow(AuthConfigurationError);
  });

  it('hasLocalAuth mirrors the resolver', () => {
    expect(hasLocalAuth(LOCAL_ADMIN)).toBe(true);
    expect(hasLocalAuth({})).toBe(false);
  });
});
