import { describe, expect, it } from 'vitest';
import {
  deriveKeyRole,
  resolveOidcAccess,
  type OidcAccessResult,
  type OidcAccessSettings,
} from '../../src/auth/access.js';

interface AccessCase {
  name: string;
  claims: Record<string, unknown>;
  settings: OidcAccessSettings;
  expected: OidcAccessResult;
}

const ACCESS_CASES: AccessCase[] = [
  {
    name: '1. no group, no mapping, no default role -> denied (no_role)',
    claims: {},
    settings: {},
    expected: { allowed: false, role: null, reason: 'no_role' },
  },
  {
    name: '2. no group, no mapping, with default role -> allowed with default role',
    claims: {},
    settings: { defaultRole: 'user' },
    expected: { allowed: true, role: 'user', reason: 'default_role' },
  },
  {
    name: '3. no group, allowedGroups configured -> denied (group_not_allowed)',
    claims: {},
    settings: { allowedGroups: ['staff'], defaultRole: 'user' },
    expected: { allowed: false, role: null, reason: 'group_not_allowed' },
  },
  {
    name: '4. no group (empty array), mapping configured, with default role -> allowed with default role',
    claims: { groups: [] },
    settings: { roleMapping: { admins: 'admin' }, defaultRole: 'user' },
    expected: { allowed: true, role: 'user', reason: 'default_role' },
  },
  {
    name: '5. single group matches mapping -> allowed with mapped role',
    claims: { groups: ['admins'] },
    settings: { roleMapping: { admins: 'admin' } },
    expected: { allowed: true, role: 'admin', reason: 'mapped_role' },
  },
  {
    name: '6. single group does not match mapping, with default role -> allowed with default role',
    claims: { groups: ['guests'] },
    settings: { roleMapping: { admins: 'admin' }, defaultRole: 'user' },
    expected: { allowed: true, role: 'user', reason: 'default_role' },
  },
  {
    name: '7. single group does not match mapping, no default role -> denied (no_role)',
    claims: { groups: ['guests'] },
    settings: { roleMapping: { admins: 'admin' } },
    expected: { allowed: false, role: null, reason: 'no_role' },
  },
  {
    name: '8. single group in allowedGroups, no mapping, no default role -> denied (no_role)',
    claims: { groups: ['staff'] },
    settings: { allowedGroups: ['staff'] },
    expected: { allowed: false, role: null, reason: 'no_role' },
  },
  {
    name: '9. single group in allowedGroups, no mapping, with default role -> allowed with default role',
    claims: { groups: ['staff'] },
    settings: { allowedGroups: ['staff'], defaultRole: 'member' },
    expected: { allowed: true, role: 'member', reason: 'default_role' },
  },
  {
    name: '10. single group in roleMapping but not in allowedGroups -> denied (group_not_allowed)',
    claims: { groups: ['admins'] },
    settings: { allowedGroups: ['staff'], roleMapping: { admins: 'admin' }, defaultRole: 'user' },
    expected: { allowed: false, role: null, reason: 'group_not_allowed' },
  },
  {
    name: '11. several groups, one in allowedGroups -> allowed with mapped role',
    claims: { groups: ['guest', 'staff'] },
    settings: { allowedGroups: ['staff'], roleMapping: { staff: 'user' } },
    expected: { allowed: true, role: 'user', reason: 'mapped_role' },
  },
  {
    name: '12. several groups, none in allowedGroups -> denied (group_not_allowed)',
    claims: { groups: ['alpha', 'beta'] },
    settings: { allowedGroups: ['gamma'], defaultRole: 'user' },
    expected: { allowed: false, role: null, reason: 'group_not_allowed' },
  },
  {
    name: '13. several groups, user then admin mapped -> admin wins',
    claims: { groups: ['staff', 'admins'] },
    settings: { roleMapping: { staff: 'user', admins: 'admin' } },
    expected: { allowed: true, role: 'admin', reason: 'mapped_role' },
  },
  {
    name: '14. several groups, admin then user mapped -> admin wins',
    claims: { groups: ['admins', 'staff'] },
    settings: { roleMapping: { staff: 'user', admins: 'admin' } },
    expected: { allowed: true, role: 'admin', reason: 'mapped_role' },
  },
  {
    name: '15. several groups, multiple non-admin mapped roles -> first mapped role wins',
    claims: { groups: ['readers', 'editors'] },
    settings: { roleMapping: { readers: 'viewer', editors: 'editor' } },
    expected: { allowed: true, role: 'viewer', reason: 'mapped_role' },
  },
  {
    name: '16. several groups as comma-separated string -> parsed and mapped',
    claims: { groups: 'staff, admins' },
    settings: { roleMapping: { staff: 'user', admins: 'admin' } },
    expected: { allowed: true, role: 'admin', reason: 'mapped_role' },
  },
  {
    name: '17. first user without OIDC_FIRST_USER_ADMIN -> not promoted, gets default role',
    claims: { groups: [] },
    settings: { isFirstUser: true, defaultRole: 'user' },
    expected: { allowed: true, role: 'user', reason: 'default_role' },
  },
  {
    name: '18. first user with firstUserAdmin=false and no default role -> denied (no_role)',
    claims: { groups: [] },
    settings: { isFirstUser: true, firstUserAdmin: false },
    expected: { allowed: false, role: null, reason: 'no_role' },
  },
  {
    name: '19. first user with firstUserAdmin=true -> promoted to admin',
    claims: { groups: [] },
    settings: { isFirstUser: true, firstUserAdmin: true },
    expected: { allowed: true, role: 'admin', reason: 'first_user_admin' },
  },
  {
    name: '20. first user with firstUserAdmin=true but not in allowedGroups -> denied (group_not_allowed)',
    claims: { groups: ['other'] },
    settings: { isFirstUser: true, firstUserAdmin: true, allowedGroups: ['staff'] },
    expected: { allowed: false, role: null, reason: 'group_not_allowed' },
  },
];

describe('resolveOidcAccess', () => {
  it.each(ACCESS_CASES)('$name', ({ claims, settings, expected }) => {
    expect(resolveOidcAccess(claims, settings)).toEqual(expected);
  });

  it('reads OIDC_ALLOWED_GROUPS, OIDC_ROLE_MAPPING, OIDC_DEFAULT_ROLE, OIDC_GROUPS_CLAIM, and OIDC_FIRST_USER_ADMIN from env', () => {
    const env = {
      OIDC_GROUPS_CLAIM: 'roles',
      OIDC_ALLOWED_GROUPS: 'admins, staff',
      OIDC_ROLE_MAPPING: 'admins=admin,staff=user',
      OIDC_DEFAULT_ROLE: 'viewer',
      OIDC_FIRST_USER_ADMIN: 'true',
    };

    expect(resolveOidcAccess({ roles: ['staff'] }, { env })).toEqual({
      allowed: true,
      role: 'user',
      reason: 'mapped_role',
    });

    expect(resolveOidcAccess({ roles: ['staff'] }, { env, isFirstUser: true })).toEqual({
      allowed: true,
      role: 'admin',
      reason: 'first_user_admin',
    });

    expect(resolveOidcAccess({ roles: ['other'] }, { env, isFirstUser: true })).toEqual({
      allowed: false,
      role: null,
      reason: 'group_not_allowed',
    });
  });

  it('does not promote first user when OIDC_FIRST_USER_ADMIN is not "true"', () => {
    expect(
      resolveOidcAccess({}, { env: { OIDC_FIRST_USER_ADMIN: 'false', OIDC_DEFAULT_ROLE: 'user' }, isFirstUser: true }),
    ).toEqual({
      allowed: true,
      role: 'user',
      reason: 'default_role',
    });

    expect(
      resolveOidcAccess({}, { env: { OIDC_FIRST_USER_ADMIN: '1', OIDC_DEFAULT_ROLE: 'user' }, isFirstUser: true }),
    ).toEqual({
      allowed: true,
      role: 'user',
      reason: 'default_role',
    });
  });
});

describe('deriveKeyRole', () => {
  it.each([
    { scopes: ['wiki:admin'], service: 'wiki', expected: 'admin' },
    { scopes: ['wiki:read', 'wiki:admin'], service: 'wiki', expected: 'admin' },
    { scopes: ['wiki:read', 'wiki:write'], service: 'wiki', expected: 'user' },
    { scopes: ['other:admin'], service: 'wiki', expected: 'user' },
    { scopes: ['admin'], service: 'wiki', expected: 'user' },
    { scopes: ['*'], service: 'wiki', expected: 'user' },
    { scopes: ['*:admin'], service: 'wiki', expected: 'user' },
    { scopes: [], service: 'wiki', expected: 'user' },
    { scopes: undefined, service: 'wiki', expected: 'user' },
    { scopes: [':admin'], service: '', expected: 'user' },
  ])('deriveKeyRole($scopes, $service) -> $expected', ({ scopes, service, expected }) => {
    expect(deriveKeyRole(scopes, service)).toBe(expected);
  });
});
