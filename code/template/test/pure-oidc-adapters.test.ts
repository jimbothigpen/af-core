import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const path = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel: string) => readFileSync(path(rel), 'utf8');

describe('template uses the core sign-in adapters', () => {
  it('renders the canonical core LoginPage with no local login view', () => {
    expect(existsSync(path('src/components/login-view.tsx'))).toBe(false);
    expect(read('src/app/login/page.tsx')).toMatch(/LoginPage[^;]*from '@agent-fabric\/core\/ui'/);
  });

  it.each(['login', 'callback'])('keeps the OIDC %s route a thin adapter over core', (step) => {
    const source = read(`src/app/api/auth/oidc/${step}/route.ts`);
    expect(source).toContain('af-verify-adapter');
    expect(source).toContain(`templateOidcRoutes.${step}(request)`);
    expect(source).not.toContain('Response.redirect');
  });

  it('builds the routes with core createOidcRoutes', () => {
    expect(read('src/lib/auth.ts')).toContain('createOidcRoutes(');
  });
});
