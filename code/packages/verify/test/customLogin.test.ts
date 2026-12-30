import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findAdapterViolations } from '../src/adapters.js';
import { findUiViolations } from '../src/ui.js';

const roots: string[] = [];
function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'af-verify-login-'));
  roots.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const oidcFindings = (dir: string, strictAdapters = false) =>
  findAdapterViolations(dir, { strictAdapters }).filter((f) => f.topic === 'R26');
const loginFindings = (dir: string, strictUi = false) =>
  findUiViolations(dir, { strictUi }).filter((f) => f.kind === 'custom-login-view');

describe('adapters: custom OIDC code (R26)', () => {
  it.each([
    ['template literal discovery', 'export const d = (i: string) => fetch(`${i}/.well-known/openid-configuration`);'],
    ['string discovery', "export const path = '/.well-known/openid-configuration';"],
    ['openid-client import', "import * as client from 'openid-client';\nexport const c = client;"],
    ['next-auth import', "import NextAuth from 'next-auth/next';\nexport default NextAuth({});"],
  ])('flags %s', (_name, body) => {
    const dir = scratch({ 'src/lib/sso.ts': body });
    expect(oidcFindings(dir)).toMatchObject([{ file: 'src/lib/sso.ts', severity: 'warning' }]);
    expect(oidcFindings(dir, true)).toMatchObject([{ severity: 'error' }]);
  });

  it('ignores comments, core calls and excepted files', () => {
    const dir = scratch({
      'src/lib/a.ts': "// see /.well-known/openid-configuration\nimport { createOidcClient } from '@agent-fabric/core/auth';\nexport const c = createOidcClient;",
      'src/lib/b.ts': "export const p = '/.well-known/openid-configuration';",
      'af-verify.json': JSON.stringify({ adapters: { exceptions: [{ file: 'src/lib/b.ts', reason: 'serves it' }] } }),
    });
    expect(oidcFindings(dir)).toEqual([]);
  });
});

describe('ui: custom login views', () => {
  const form = 'export function F() { return <form><input type="password" /></form>; }';
  const dynamicForm =
    "export function F({ show }: { show: boolean }) { return <form><input type={show ? 'text' : 'password'} /></form>; }";
  const wrapper = `'use client';
import { LoginScreen } from '@agent-fabric/core/ui';
export const V = () => <LoginScreen service="x" onLocalLogin={() => { void fetch('/api/auth/login'); }} />;`;

  it.each([
    ['src/app/login/page.tsx', form],
    ['src/app/auth/page.tsx', form],
    ['src/app/auth/page.tsx', dynamicForm],
    ['src/components/signin-form.tsx', form],
    ['src/components/login-view.tsx', wrapper],
    ['src/components/Gate.tsx', 'export function Gate() { return <form><input type="email" /><input type="password" /></form>; }'],
  ])('flags %s', (file, body) => {
    const dir = scratch({ [file]: body });
    expect(loginFindings(dir)).toMatchObject([{ file, severity: 'warning' }]);
    expect(loginFindings(dir, true)).toMatchObject([{ severity: 'error' }]);
  });

  it('accepts the core LoginPage, other password fields, secret/token forms, and exceptions', () => {
    const dir = scratch({
      'src/app/login/page.tsx': "import { LoginPage } from '@agent-fabric/core/ui';\nexport default () => <LoginPage service=\"x\" localEnabled oidcEnabled />;",
      'src/components/change-password.tsx': form,
      'src/components/SinksSection.tsx':
        'export function SinksSection() { return <form><input type="password" name="hmacSecret" placeholder="HMAC secret" /><input type="password" name="password" /></form>; }',
      'src/components/identities-view.tsx':
        "export function IdentitiesView({ show }: { show: boolean }) { return <form><label>External token<input type={show ? 'text' : 'password'} name=\"externalToken\" /></label></form>; }",
      'src/components/login-legacy.tsx': form,
      'af-verify.json': JSON.stringify({ ui: { exceptions: [{ file: 'src/components/login-legacy.tsx', reason: 'kiosk' }] } }),
    });
    expect(loginFindings(dir)).toEqual([]);
  });
});
