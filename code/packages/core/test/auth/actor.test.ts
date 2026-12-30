import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TENANT_ID,
  SYSTEM_ADMIN_ACTOR,
  actorFromAuth,
  type SessionActor,
  type SessionAuthInput,
} from '../../src/auth/index.js';

describe('SYSTEM_ADMIN_ACTOR', () => {
  it('is an admin in the default tenant with no user', () => {
    const expected: SessionActor = {
      userId: null,
      groups: [],
      role: 'admin',
      oidcEnabled: false,
      tenantId: DEFAULT_TENANT_ID,
    };
    expect(SYSTEM_ADMIN_ACTOR).toEqual(expected);
  });
});

describe('actorFromAuth', () => {
  it('copies the user fields and oidcEnabled', () => {
    const auth: SessionAuthInput = {
      user: { id: 'u1', groups: ['ops', 'dev'], role: 'admin', tenantId: 'acme' },
      oidcEnabled: true,
    };
    expect(actorFromAuth(auth)).toEqual({
      userId: 'u1',
      groups: ['ops', 'dev'],
      role: 'admin',
      oidcEnabled: true,
      tenantId: 'acme',
    });
  });

  it.each<[string, SessionAuthInput]>([
    ['null', { user: null, oidcEnabled: false }],
    ['missing', { oidcEnabled: false }],
    ['empty', { user: {}, oidcEnabled: false }],
  ])('applies defaults when user is %s', (_label, auth) => {
    expect(actorFromAuth(auth)).toEqual({
      userId: null,
      groups: [],
      role: 'user',
      oidcEnabled: false,
      tenantId: DEFAULT_TENANT_ID,
    });
  });

  it.each<[string, string | null | undefined, string | null | undefined, string]>([
    ['prefers auth.tenantId', 'from-auth', 'from-user', 'from-auth'],
    ['falls back to user.tenantId when auth.tenantId is null', null, 'from-user', 'from-user'],
    ['falls back to user.tenantId when auth.tenantId is undefined', undefined, 'from-user', 'from-user'],
    ['defaults when neither is set', null, null, DEFAULT_TENANT_ID],
    ['trims auth.tenantId', '  from-auth  ', 'from-user', 'from-auth'],
    ['trims user.tenantId', null, '  from-user  ', 'from-user'],
    ['normalizes a blank auth.tenantId without falling through', '   ', 'from-user', DEFAULT_TENANT_ID],
    ['normalizes a blank user.tenantId', null, '', DEFAULT_TENANT_ID],
  ])('%s', (_label, authTenant, userTenant, expected) => {
    const actor = actorFromAuth({
      user: { id: 'u1', tenantId: userTenant },
      oidcEnabled: false,
      tenantId: authTenant,
    });
    expect(actor.tenantId).toBe(expected);
  });
});
