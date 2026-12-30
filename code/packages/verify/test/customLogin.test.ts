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

// Trimmed from af-msgs 718d7fd, src/components/settings/: the attributes and texts the check reads are unchanged.
const msgsAdaptersSection = `export function AdaptersSection() {
  return (
    <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
      <Input label="Name" required value={form.name} />
      {fieldsFor(form.type).map((field) => (
        <Input
          key={field.path}
          label={field.label}
          type={field.type === 'password' ? 'password' : field.type === 'number' ? 'number' : 'text'}
          autoComplete={field.secret ? 'new-password' : undefined}
          value={value}
        />
      ))}
      <Input label="External ID" placeholder="Telegram user id" value={form.pairingExternal} />
      <Input label="Human username" placeholder="alice" value={form.pairingUsername} />
      <Button type="submit">{form.adapter ? 'Save adapter' : 'Create adapter'}</Button>
    </form>
  );
}`;
const msgsSinksSection = `export function SinksSection() {
  return (
    <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
      <p>{form.kind === 'webhook' ? 'HMAC secret' : 'Username and password'}</p>
      {form.kind === 'webhook' ? (
        <Input label="HMAC secret (optional)" type="password" autoComplete="new-password" {...field('secret')} />
      ) : (
        <>
          <Input label="Username (optional)" autoComplete="off" {...field('user')} />
          <Input label="Password (optional)" type="password" autoComplete="new-password" {...field('pass')} />
        </>
      )}
      <Button type="submit">{form.sink ? 'Save sink' : 'Create sink'}</Button>
    </form>
  );
}`;

describe('ui: custom login views, settings credential forms', () => {
  it.each([
    ['src/components/settings/AdaptersSection.tsx', msgsAdaptersSection],
    ['src/components/settings/SinksSection.tsx', msgsSinksSection],
  ])('accepts af-msgs %s', (file, body) => {
    expect(loginFindings(scratch({ [file]: body }), true)).toEqual([]);
  });

  const userForm = (autoComplete: string, extra = '') =>
    `export function F() { return <form${extra}><input name="username" /><input type="password" autoComplete="${autoComplete}" /></form>; }`;

  it.each([
    ['a current password', 'src/components/settings/AccountSection.tsx', userForm('current-password')],
    ['the sign-in route', 'src/components/settings/AccountSection.tsx', userForm('new-password', ' action="/api/auth/login"')],
    [
      'the sign-in route outside the form',
      'src/components/settings/AccountSection.tsx',
      `export const send = () => fetch('/api/auth/login');\n${userForm('new-password')}`,
    ],
    ['a sign-in file name', 'src/components/settings/login.tsx', userForm('new-password')],
    ['a sign-in component name', 'src/components/settings/Gate.tsx', userForm('new-password').replace('F()', 'SignInForm()')],
    ['a place outside settings', 'src/components/Gate.tsx', userForm('new-password')],
  ])('still flags a form with %s', (_name, file, body) => {
    expect(loginFindings(scratch({ [file]: body }))).toMatchObject([{ file }]);
  });
});
