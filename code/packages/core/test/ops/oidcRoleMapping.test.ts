import { describe, expect, it } from 'vitest';
import { resolveOidcAccess } from '../../src/auth/index.js';
import { createReadyHandler, type ReadyHandlerOptions } from '../../src/ops/index.js';

const OIDC = { OIDC_ISSUER: 'https://idp.example.test', OIDC_CLIENT_ID: 'svc' };

async function ready(env: Record<string, string>, extra: Partial<ReadyHandlerOptions> = {}) {
  const handler = createReadyHandler({ service: 'svc', checks: [], env: env as NodeJS.ProcessEnv, errorDetail: 'full', ...extra });
  const response = await handler();
  return { status: response.status, body: await response.json() };
}

describe('OIDC without a role mapping', () => {
  it('gives an administrator of the provider the role user (the effect being reported)', () => {
    expect(resolveOidcAccess({ groups: ['admins'] }, { env: OIDC as unknown as NodeJS.ProcessEnv }))
      .toEqual({ allowed: true, role: 'user', reason: 'default_role' });
  });

  it.each([
    ['unset', {}, "'user'"],
    ['empty', { OIDC_ROLE_MAPPING: '  ' }, "'user'"],
    ['unset, default role none', { OIDC_DEFAULT_ROLE: 'none' }, 'refused'],
    ['not parseable', { OIDC_ROLE_MAPPING: '{' }, 'OIDC_ROLE_MAPPING'],
  ])('reports readiness as degraded when the mapping is %s', async (_case, env, text) => {
    const { status, body } = await ready({ ...OIDC, ...env });
    expect(status).toBe(200);
    expect(body.status).toBe('degraded');
    expect(body.checks.oidc_role_mapping).toMatchObject({ status: 'error', critical: false });
    expect(body.checks.oidc_role_mapping.error).toContain(text);
  });

  it.each([
    ['a mapping is set', { ...OIDC, OIDC_ROLE_MAPPING: 'admins=admin' }, {}],
    ['the service passes its own mapping', OIDC, { oidcRoleMapping: { admins: 'admin' } }],
    ['OIDC is switched off', { ...OIDC, OIDC_ENABLED: 'false' }, {}],
    ['OIDC is not configured', {}, {}],
  ])('adds no check when %s', async (_case, env, extra) => {
    const { body } = await ready(env, extra);
    expect(body.status).toBe('ready');
    expect(body.checks).toEqual({});
  });
});
