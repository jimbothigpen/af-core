/**
 * `af-verify --only walk`: one walk through a finished service in a real browser
 * (optional `playwright-core`). Every step names what is missing and the walk
 * goes on with the next. What cannot be done counts as missing.
 *
 * `--url <running service> [--cookie-file <file>]` leaves nothing behind unless
 * `--write` is given. `--local <dir>` starts the built service in `<dir>` with an
 * empty database and runs every step. The steps are in docs/adoption/walk.md.
 *
 * The browser walk notes every `/api/` request and ends with one more result,
 * `api`: each is described in `/api/openapi.json` and accepts an API key.
 * `--api --local` runs the walk of `walk-api.ts` instead, without a browser.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CheckFn, CheckResult } from './exec.js';
import { checkApiRequestsCoverage, type ApiRequestRecord } from './http.js';
import type { WalkApiOptions, WalkApiResult } from './walk-api.js';
import { FAKE_CHAT_MODEL, FAKE_TOOL_NAME, startFakeServer, type FakeServer } from './walkFake.js';
import { parseCookieFile } from './shell.js';
import { NOT_READY, startArgs, watchOutput } from './walkStart.js';

export { startFakeServer } from './walkFake.js';

/** Runs one step; it throws what is missing. */
export interface WalkStep<Context = WalkContext> {
  id: string;
  title: string;
  /** Leaves something behind (a session, a row, a setting): needs `--write` against a live service. */
  writes: boolean;
  run(context: Context): Promise<void>;
}

export interface WalkStepResult {
  id: string;
  title: string;
  status: 'passed' | 'missing' | 'skipped';
  detail?: string;
}

/** A step that cannot be checked here, with the reason. */
export class WalkSkip extends Error {}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // The last lines of the service are part of this finding.
  if (message.startsWith(NOT_READY)) return message;
  // Playwright adds a call log; its first lines say what was waited for.
  const lines = message.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((line) => line.trim()).filter(Boolean);
  const waited = lines.find((line) => line.startsWith('- waiting for'));
  return [lines[0], waited].filter(Boolean).join(' ');
}

export async function runWalkSteps<Context>(
  steps: readonly WalkStep<Context>[],
  context: Context,
  options: { write: boolean; onResult?: (result: WalkStepResult) => void },
): Promise<WalkStepResult[]> {
  const results: WalkStepResult[] = [];
  for (const { id, title, writes, run } of steps) {
    let result: WalkStepResult;
    if (writes && !options.write) {
      result = { id, title, status: 'skipped', detail: 'leaves something behind; give --write' };
    } else {
      try {
        await run(context);
        result = { id, title, status: 'passed' };
      } catch (error) {
        result = { id, title, status: error instanceof WalkSkip ? 'skipped' : 'missing', detail: firstLine(error) };
      }
    }
    results.push(result);
    options.onResult?.(result);
  }
  return results;
}

export function formatWalkResults(results: readonly WalkStepResult[]): string {
  const icon = { passed: '\u2713', missing: '\u2717', skipped: '-' } as const;
  return results
    .map((result) => `${icon[result.status]} ${result.id} ${result.title}${result.detail ? `: ${result.detail}` : ''}`)
    .join('\n');
}

// --- The parts of playwright-core the walk uses ---------------------------

type Name = string | RegExp;
interface Locator {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  check(): Promise<void>;
  isChecked(): Promise<boolean>;
  selectOption(value: string): Promise<unknown>;
  inputValue(): Promise<string>;
  innerText(): Promise<string>;
  getAttribute(name: string): Promise<string | null>;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  waitFor(options?: { state?: 'visible' | 'attached' | 'hidden' | 'detached' }): Promise<void>;
  first(): Locator;
  last(): Locator;
  nth(index: number): Locator;
  filter(options: { hasText?: Name }): Locator;
  locator(selector: string): Locator;
  getByRole(role: string, options?: { name?: Name; exact?: boolean }): Locator;
  getByLabel(label: Name, options?: { exact?: boolean }): Locator;
}

interface Page extends Pick<Locator, 'locator' | 'getByRole' | 'getByLabel'> {
  goto(url: string, options?: { waitUntil?: 'domcontentloaded' }): Promise<{ status(): number } | null>;
  reload(options?: { waitUntil?: 'domcontentloaded' }): Promise<unknown>;
  waitForURL(url: (url: URL) => boolean): Promise<void>;
  waitForLoadState(state: 'load'): Promise<void>;
  url(): string;
  evaluate<T, Arg>(fn: (arg: Arg) => T | Promise<T>, arg: Arg): Promise<T>;
  on(event: 'console', listener: (message: { type(): string; text(): string; location(): { url: string } }) => void): void;
  on(event: 'pageerror', listener: (error: Error) => void): void;
  on(event: 'request', listener: (request: { method(): string; url(): string }) => void): void;
  setDefaultTimeout(ms: number): void;
  close(): Promise<void>;
}

interface BrowserContext {
  addCookies(cookies: unknown[]): Promise<void>;
  cookies(): Promise<unknown[]>;
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

interface Browser {
  newContext(options?: { viewport?: { width: number; height: number }; colorScheme?: 'light' | 'dark' }): Promise<BrowserContext>;
  close(): Promise<void>;
}

export interface WalkPlaywright {
  chromium: { launch(): Promise<Browser> };
}

// --- What the steps share ---------------------------------------------------

interface Account {
  username: string;
  password: string;
}

export interface WalkContext {
  base: string;
  browser: Browser;
  write: boolean;
  timeoutMs: number;
  /** The account given to the walk: the local break-glass admin. */
  operator?: Account;
  /** Cookies of a signed-in admin for a live service. */
  cookies: unknown[];
  /** The page of the signed-in admin who walks, and its browser context. */
  page?: Page;
  session?: BrowserContext;
  /** The account step 1 creates for the walk. */
  walker?: Account;
  fake?: FakeServer;
  fakeHost?: string;
  /** Stops and starts the service; only with `--local`. */
  restart?: () => Promise<void>;
  /** Accounts the walk created, to disable at the end. */
  created: string[];
  /** Puts back what the walk changed, last first. */
  undo: { what: string; run(): Promise<void> }[];
  /** Audit actions that the steps so far must have left. */
  expected: { step: string; action: RegExp }[];
  /** Every `/api/` request of the walk so far. */
  apiRequests: ApiRequestRecord[];
}

/** Notes the request when it goes to an `/api/` address of the walked service. */
export function noteApiRequest(requests: ApiRequestRecord[], base: string, method: string, url: string): void {
  const target = new URL(url, base);
  if (target.origin !== new URL(base).origin || !target.pathname.startsWith('/api/')) return;
  requests.push({ method: method.toUpperCase(), path: target.pathname });
}

const note = (context: WalkContext, method: string, path: string) =>
  noteApiRequest(context.apiRequests, context.base, method, `${context.base}${path}`);

const random = () => randomBytes(4).toString('hex');
const newPassword = () => `Walk-${randomBytes(12).toString('hex')}`;

function need(condition: unknown, missing: string): asserts condition {
  if (!condition) throw new Error(missing);
}

/** Waits until `test` answers true; else names what is missing. */
async function until(context: WalkContext, missing: string, test: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + context.timeoutMs;
  for (;;) {
    if (await test().catch(() => false)) return;
    need(Date.now() < deadline, missing);
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function appear(locator: Locator, missing: string): Promise<Locator> {
  try {
    await locator.first().waitFor({ state: 'visible' });
  } catch {
    throw new Error(missing);
  }
  return locator.first();
}

const click = async (locator: Locator, missing: string) => (await appear(locator, missing)).click();
const fill = async (locator: Locator, value: string, missing: string) => (await appear(locator, missing)).fill(value);
const button = (scope: Pick<Locator, 'getByRole'>, name: string) => scope.getByRole('button', { name, exact: true });
/** A form field by its label, with or without the mark of a required field. */
const field = (scope: Pick<Locator, 'getByLabel'>, label: string) => scope.getByLabel(new RegExp(`^\\s*${label}\\s*\\*?\\s*$`));

async function newPage(context: WalkContext, options?: Parameters<Browser['newContext']>[0]): Promise<{ browserContext: BrowserContext; page: Page }> {
  const browserContext = await context.browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  const page = await browserContext.newPage();
  page.setDefaultTimeout(context.timeoutMs);
  page.on('request', (request) => {
    lastRequest.set(page, Date.now());
    noteApiRequest(context.apiRequests, context.base, request.method(), request.url());
  });
  return { browserContext, page };
}

/** When each page last started a request. */
const lastRequest = new WeakMap<Page, number>();
const QUIET_MS = 500;
const SETTLE_MS = 5_000;

/**
 * Waits for the page's content: loaded, showing text, and starting no more
 * requests. An open event stream (SSE) does not hold this up, as it would hold
 * up an idle network. A page that keeps polling goes on after `SETTLE_MS`.
 */
async function ready(context: WalkContext, page: Page): Promise<void> {
  await page.waitForLoadState('load');
  await until(context, 'the page shows no content', async () => (await page.locator('body').innerText()).trim() !== '');
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() - (lastRequest.get(page) ?? 0) < QUIET_MS && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function open(context: WalkContext, page: Page, path: string): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await page.goto(`${context.base}${path}`, { waitUntil: 'domcontentloaded' });
      const status = response?.status() ?? 200;
      // An error answer may have an empty body; the caller reports its status.
      if (status < 400) await ready(context, page);
      return status;
    } catch (error) {
      // The app's own navigation after sign-in or sign-out may still be on its way.
      if (attempt === 3 || !/interrupted by another navigation|ERR_ABORTED/.test(String(error))) throw error;
      await page.waitForLoadState('load');
    }
  }
}

interface Answer {
  status: number;
  body: any;
}

/** A request from the page, with the page's session. */
function api(page: Page, path: string, method = 'GET', body?: unknown): Promise<Answer> {
  return page.evaluate(
    async (input: { path: string; method: string; body?: string }) => {
      const response = await fetch(input.path, {
        method: input.method,
        credentials: 'same-origin',
        headers: { accept: 'application/json', ...(input.body ? { 'content-type': 'application/json' } : {}) },
        body: input.body,
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    { path, method, body: body === undefined ? undefined : JSON.stringify(body) },
  );
}

async function signedIn(page: Page): Promise<boolean> {
  const { status, body } = await api(page, '/api/auth/session');
  return status === 200 && Boolean(body?.user || body?.authenticated === true);
}

async function signIn(context: WalkContext, page: Page, account: Account): Promise<void> {
  await open(context, page, '/login');
  const username = field(page, 'Username');
  const toggle = button(page, 'Local admin sign in');
  await until(context, 'the sign-in page has no Username field', async () => (await username.count()) + (await toggle.count()) > 0);
  if (!(await username.count())) {
    if (await toggle.count()) await toggle.click();
  }
  await fill(username, account.username, 'the sign-in page has no Username field');
  await fill(field(page, 'Password'), account.password, 'the sign-in page has no Password field');
  await click(button(page, 'Sign in'), 'the sign-in page has no Sign in button');
  await page.waitForURL((url) => !url.pathname.startsWith('/login')).catch(() => {
    throw new Error(`sign-in of ${account.username} stays on the sign-in page`);
  });
  await ready(context, page);
  need(await signedIn(page), `no session after sign-in of ${account.username}`);
}

/** The signed-in admin's page: the walk's own account, else what was given. */
async function admin(context: WalkContext): Promise<Page> {
  if (context.page) return context.page;
  const { browserContext, page } = await newPage(context);
  const account = context.walker ?? context.operator;
  if (account) {
    await signIn(context, page, account);
  } else {
    need(context.cookies.length, 'no signed-in admin: give --cookie-file');
    await browserContext.addCookies(context.cookies);
    await open(context, page, '/');
    need(await signedIn(page), 'the cookie file holds no valid session');
  }
  context.page = page;
  context.session = browserContext;
  return page;
}

/** Opens a Settings section and answers its panel. */
async function section(context: WalkContext, page: Page, id: string, title: string): Promise<Locator> {
  await open(context, page, `/settings?section=${id}`);
  const current = page.locator('nav[aria-label="Settings sections"] button[aria-current="page"]');
  await until(context, `Settings has no ${title} section`, async () => (await current.innerText()).trim().startsWith(title));
  return page.locator('[data-section-panel]');
}

async function createUser(context: WalkContext, page: Page, role: 'admin' | 'user'): Promise<Account> {
  const account = { username: `walk-${role}-${random()}`, password: newPassword() };
  const panel = await section(context, page, 'auth', 'Sign-in');
  await click(button(panel, 'Create user'), 'Sign-in has no Create user button');
  await fill(field(panel, 'Username'), account.username, 'the new user form has no Username');
  await fill(panel.locator('input[id$="-create-password"]'), account.password, 'the new user form has no Password');
  await (await appear(field(panel, 'Role'), 'the new user form has no Role')).selectOption(role);
  await click(button(panel, 'Save user'), 'the new user form cannot be saved');
  await appear(panel.getByRole('status').filter({ hasText: account.username }), `user ${account.username} was not created`);
  context.created.push(account.username);
  return account;
}

async function disableUsers(context: WalkContext, page: Page): Promise<void> {
  const { body } = await api(page, '/api/auth/local-users');
  for (const user of (body?.items ?? []) as { id: string; username: string }[]) {
    if (context.created.includes(user.username)) {
      await api(page, `/api/auth/local-users/${encodeURIComponent(user.id)}`, 'PATCH', { isActive: false });
    }
  }
}

interface SettingField {
  key: string;
  type: string;
  locked?: boolean;
}

/** An own setting of the service that the walk may change. */
async function changeableSetting(page: Page): Promise<{ key: string; value: string; next: string; saved: boolean }> {
  const { status, body } = await api(page, '/api/settings');
  need(status === 200, `GET /api/settings answers ${status}`);
  const found = (body.fields as SettingField[]).find((item) => !item.locked && ['int', 'number', 'string'].includes(item.type));
  need(found, 'the service has no own setting that can be changed');
  const value = String(body.values[found.key] ?? '');
  const next = found.type === 'string' ? `walk-${random()}` : String((Number(value) || 0) + 1);
  return { key: found.key, value, next, saved: body.sources?.[found.key] !== 'default' };
}

async function settingValue(context: WalkContext, page: Page, key: string): Promise<string> {
  const panel = await section(context, page, 'general', 'General');
  const input = await appear(panel.locator(`[name="${key}"]`), `General has no field for ${key}`);
  return input.inputValue();
}

/** A setting that was never saved goes back to its default, not to a saved copy of it. */
function restoreSetting(context: WalkContext, page: Page, { key, value, saved }: { key: string; value: string; saved: boolean }): void {
  context.undo.push({
    what: `setting ${key}`,
    run: async () => {
      await api(page, '/api/settings', 'PATCH', { [key]: !saved || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : value });
    },
  });
}

async function mcpCall(context: WalkContext, key: string, method: string, params: unknown = {}): Promise<Answer> {
  note(context, 'POST', '/api/mcp');
  const response = await fetch(`${context.base}/api/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  let body: unknown = null;
  try {
    body = JSON.parse(data);
  } catch {
    // Not JSON: the status says enough.
  }
  return { status: response.status, body };
}

async function restWithKey(context: WalkContext, key: string): Promise<number> {
  note(context, 'GET', '/api/user/preferences');
  return (await fetch(`${context.base}/api/user/preferences`, { headers: { authorization: `Bearer ${key}` } })).status;
}

async function fakeServer(context: WalkContext): Promise<FakeServer> {
  context.fake ??= await startFakeServer({ host: context.fakeHost });
  return context.fake;
}

const MODEL_ROLES = ['agent', 'utility', 'embedding', 'reranker', 'decision', 'stt', 'tts', 'ocr', 'pii_guard'] as const;

/** Adds the fake provider on the Providers page and answers its id. */
async function addProvider(context: WalkContext, page: Page): Promise<string> {
  const fake = await fakeServer(context);
  const name = `walk-fake-${random()}`;
  const panel = await section(context, page, 'providers', 'Providers');
  await click(button(panel, 'Add provider'), 'Providers has no Add provider button');
  const dialog = page.getByRole('dialog').filter({ hasText: 'Add provider' });
  const type = dialog.locator('select[name="provider-type"]');
  if (await type.count()) await type.selectOption('openai');
  await fill(dialog.locator('[name="provider-name"]'), name, 'the provider form has no Name');
  await fill(dialog.locator('[name="apiKey"]'), 'walk-key', 'the provider form has no API key');
  await fill(dialog.locator('[name="baseUrl"], [name="baseURL"]'), `${fake.url}/v1`, 'the provider form has no Base URL');
  await click(button(dialog, 'Save provider'), 'the provider form cannot be saved');
  await appear(panel.locator(`text=${name}`), 'the added provider is not listed');
  const { body } = await api(page, '/api/providers');
  const provider = ((body?.providers ?? body?.items ?? []) as { id: string; name: string }[]).find((item) => item.name === name);
  need(provider, 'GET /api/providers does not list the added provider');
  context.undo.push({
    what: `provider ${name}`,
    run: async () => {
      await api(page, `/api/providers/${encodeURIComponent(provider.id)}`, 'DELETE');
    },
  });
  return provider.id;
}

async function chooseModels(context: WalkContext, page: Page, providerId: string): Promise<void> {
  const before = await api(page, '/api/model-roles');
  need(before.status === 200, `GET /api/model-roles answers ${before.status}`);
  const panel = await section(context, page, 'models', 'Models');
  const row = (role: string) => panel.locator(`[data-role-key="${role}"]`);
  await appear(panel.locator('[data-role-key]'), 'Models lists no roles');
  const absent: string[] = [];
  const locked: string[] = [];
  const chosen: string[] = [];
  for (const role of MODEL_ROLES) {
    if (!(await row(role).count())) absent.push(role);
    else if (before.body.roles?.[role]?.source === 'environment') locked.push(role);
    else {
      const modelSelect = row(role).locator(`select[name="${role}.model"]`);
      if (role === 'agent' || role === 'utility') {
        // A chat model must be one the provider lists: take it from the list, as a user does.
        await modelSelect.selectOption(`${providerId}::${FAKE_CHAT_MODEL}`);
      } else {
        await modelSelect.selectOption('__other__');
        await fill(
          row(role).locator(`input[name="${role}.otherModel"]`),
          `${providerId}::walk-${role}`,
          `the role ${role} has no Other model input`,
        );
      }
      const enabled = row(role).getByRole('switch', { name: /^Enable / });
      if ((await enabled.getAttribute('aria-checked')) === 'false') await enabled.click();
      chosen.push(role);
    }
  }
  // Put the saved choices back before the provider goes.
  context.undo.push({
    what: 'model roles',
    run: async () => {
      const roles = Object.fromEntries(chosen.map((role) => {
        const slot = before.body.roles[role];
        return [role, { enabled: slot.enabled, targets: slot.targets, failOpen: slot.failOpen }];
      }));
      await api(page, '/api/model-roles', 'PUT', { roles });
    },
  });
  await click(button(panel, 'Save'), 'Models has no Save button');
  await appear(panel.locator('text=Saved'), 'the chosen models were not saved');
  const failed: string[] = [];
  for (const role of chosen) {
    await click(button(row(role), 'Test'), `the role ${role} has no Test button`);
    const answer = row(role).locator('[aria-live="polite"]');
    await appear(answer, `the test of ${role} gives no answer`);
    const text = (await answer.innerText()).replace(/\s+/g, ' ');
    if (!text.startsWith('OK')) failed.push(`${role} (${text})`);
  }
  const problems = [
    absent.length ? `no role ${absent.join(', ')}` : '',
    failed.length ? `failed test: ${failed.join(', ')}` : '',
    locked.length ? `set by the environment, not chosen: ${locked.join(', ')}` : '',
  ].filter(Boolean);
  need(problems.length === 0, problems.join('; '));
}

/** Asks the assistant for a change and answers the card of its proposal. */
async function propose(context: WalkContext, page: Page, key: string, value: string): Promise<Locator> {
  await open(context, page, '/assistant');
  const chat = page.locator('[data-component="assistant-chat"]');
  await appear(chat, 'there is no assistant page');
  await fill(chat.getByLabel('Message', { exact: true }), `Set ${key} to ${value}`, 'the assistant has no message field');
  await click(button(chat, 'Send'), 'the assistant has no Send button');
  return appear(page.locator('article[data-proposal]').filter({ hasText: key }), 'the assistant made no proposal');
}

async function decide(context: WalkContext, card: Locator, action: 'Apply' | 'Reject', state: string): Promise<void> {
  await click(button(card, action), `the proposal has no ${action} button`);
  await until(context, `${action} did not leave the proposal ${state}`, async () => (await card.getAttribute('data-state')) === state);
}

const expect = (context: WalkContext, step: string, ...actions: RegExp[]) =>
  context.expected.push(...actions.map((action) => ({ step, action })));

async function auditActions(page: Page): Promise<string[]> {
  const actions: string[] = [];
  let cursor = '';
  for (let pages = 0; pages < 10; pages += 1) {
    const { status, body } = await api(page, `/api/audit?limit=100${cursor}`);
    need(status === 200 && Array.isArray(body?.items), `GET /api/audit answers ${status}`);
    actions.push(...(body.items as { action: string }[]).map((item) => item.action));
    if (!body.nextCursor) break;
    cursor = `&cursor=${encodeURIComponent(body.nextCursor)}`;
  }
  return actions;
}

interface AuthCapabilities {
  local: boolean;
  oidc: boolean;
}

/** Verifies `/login` against `/api/auth/capabilities` (local only, SSO only, or both). */
async function checkLoginPage(page: Page, where: string, authCaps: AuthCapabilities): Promise<void> {
  const { local: hasLocal, oidc: hasOidc } = authCaps;
  const ssoButton = button(page, 'Sign in with SSO');
  const localButton = button(page, 'Local admin sign in');
  const username = field(page, 'Username');
  const password = field(page, 'Password');

  if (hasLocal && !hasOidc) {
    await appear(username, `${where}: no sign-in form`);
    await appear(password, `${where}: no sign-in form`);
    need((await ssoButton.count()) === 0, `${where}: unexpected SSO sign-in button`);
    return;
  }

  if (!hasLocal && hasOidc) {
    await appear(ssoButton, `${where}: no SSO sign-in button`);
    need((await username.count()) === 0 && (await password.count()) === 0, `${where}: unexpected sign-in form`);
    need((await localButton.count()) === 0, `${where}: unexpected Local admin sign in button`);
    return;
  }

  await appear(ssoButton, `${where}: no SSO sign-in button`);
  await click(localButton, `${where}: no Local admin sign in button`);
  await appear(username, `${where}: no sign-in form`);
  await appear(password, `${where}: no sign-in form`);
}

/** The pages as a visitor and as the admin see them, with every console error. */
async function lookAt(
  context: WalkContext,
  cookies: unknown[],
  path: string,
  problems: string[],
  capabilities?: AuthCapabilities,
): Promise<void> {
  for (const width of [1440, 390]) {
    for (const colorScheme of ['light', 'dark'] as const) {
      const { browserContext, page } = await newPage(context, { viewport: { width, height: 900 }, colorScheme });
      const where = `${path} at ${width} px ${colorScheme}`;
      page.on('console', (message) => {
        if (message.type() === 'error') problems.push(`${where}: ${message.text()} ${message.location().url}`.trim());
      });
      page.on('pageerror', (error) => problems.push(`${where}: ${error.message}`));
      try {
        if (cookies.length) await browserContext.addCookies(cookies);
        const status = await open(context, page, path);
        if (status !== 200) problems.push(`${where}: HTTP ${status}`);
        else if (cookies.length) {
          await appear(page.locator('[data-component="settings-page"]'), `${where}: no settings page`);
        } else {
          await checkLoginPage(page, where, capabilities!);
        }
      } finally {
        await browserContext.close();
      }
    }
  }
}

/**
 * Ticks the rights of the key of step 3 and answers them: `<service>:mcp:run`,
 * `<service>:preferences:read` and every other `<service>:…:read` the form offers.
 * A read right that an MCP tool names and the form does not offer fails the step.
 */
async function chooseKeyScopes(page: Page, panel: Locator): Promise<string[]> {
  const checkboxes = (match = '') => panel.locator(`input[type="checkbox"]${match}`);
  const run = await appear(checkboxes('[value$=":mcp:run"]'), 'no scope :mcp:run to choose');
  await appear(checkboxes('[value$=":preferences:read"]'), 'no scope :preferences:read to choose');
  const service = (await run.getAttribute('value'))!.slice(0, -':mcp:run'.length);
  const reads = (right: string) => right.startsWith(`${service}:`) && right.endsWith(':read');
  const offered: string[] = [];
  for (let index = 0, count = await checkboxes().count(); index < count; index += 1) {
    offered.push((await checkboxes().nth(index).getAttribute('value')) ?? '');
  }
  const { body } = await api(page, '/api/capabilities');
  const asked = ((body?.mcpTools ?? []) as { scopes?: string[] }[]).flatMap((tool) => tool.scopes ?? []);
  const scopes = [...new Set([`${service}:mcp:run`, ...offered.filter(reads), ...asked.filter(reads)])];
  for (const right of scopes) {
    await (await appear(checkboxes(`[value="${right}"]`), `no scope ${right} to choose, but an MCP tool needs it`)).check();
  }
  return scopes;
}

// --- The steps ----------------------------------------------------------------

export const WALK_STEPS: readonly WalkStep[] = [
  {
    id: '1',
    title: 'sign in locally, sign out, sign in',
    writes: true,
    async run(context) {
      // The walk gets an admin account of its own, so that step 2 changes nobody's password.
      const operator = await admin(context);
      const walker = await createUser(context, operator, 'admin');
      expect(context, '1', /^local_user\.create/);
      const { browserContext, page } = await newPage(context);
      await signIn(context, page, walker);
      context.walker = walker;
      context.page = page;
      context.session = browserContext;
      await click(button(page, 'Sign out'), 'there is no Sign out button');
      await until(context, 'Sign out leaves the session', async () => !(await signedIn(page)));
      await until(context, 'the page still offers Sign out after signing out', async () => (await button(page, 'Sign out').count()) === 0);
      await ready(context, page);
      await signIn(context, page, walker);
      expect(context, '1', /login|sign_?in/, /logout|sign_?out/);
    },
  },
  {
    id: '2',
    title: 'change the own password',
    writes: true,
    async run(context) {
      const walker = context.walker;
      need(walker, 'no account of the walk (step 1)');
      const page = await admin(context);
      const panel = await section(context, page, 'auth', 'Sign-in');
      const next = newPassword();
      await fill(panel.locator('input[id$="-self-current-password"]'), walker.password, 'there is no form to change the own password');
      await fill(panel.locator('input[id$="-self-new-password"]'), next, 'there is no New password field');
      await fill(panel.locator('input[id$="-self-confirm-password"]'), next, 'there is no Confirm new password field');
      await click(button(panel, 'Change password'), 'there is no Change password button');
      await until(context, 'the password change did not end the session', async () => !(await signedIn(page)));
      const old = await api(page, '/api/auth/login', 'POST', { username: walker.username, password: walker.password });
      need(old.status === 401, `the old password still answers ${old.status}`);
      walker.password = next;
      context.page = undefined;
      await admin(context);
      expect(context, '2', /password/);
    },
  },
  {
    id: '3',
    title: 'make an API key, call MCP and REST with it, revoke it, refused',
    writes: true,
    async run(context) {
      const page = await admin(context);
      const panel = await section(context, page, 'api-keys', 'API keys');
      const name = `walk-${random()}`;
      await click(button(panel, 'Create key'), 'API keys has no Create key button');
      await fill(field(panel, 'Key name'), name, 'the key form has no name');
      const scopes = await chooseKeyScopes(page, panel);
      await click(button(panel, 'Create'), 'the key cannot be created');
      const secret = await appear(page.locator('[data-secret-once]'), 'the new key is not shown');
      const key = (await secret.innerText()).trim();
      const row = panel.locator('tr').filter({ hasText: name });
      let revoked = false;
      context.undo.push({
        what: `API key ${name}`,
        run: async () => {
          if (revoked) return;
          const { body } = await api(page, '/api/keys?limit=100');
          const found = (body?.items as { id: string; name: string }[] | undefined)?.find((item) => item.name === name);
          if (found) await api(page, `/api/keys/${found.id}`, 'DELETE');
        },
      });
      await click(page.getByRole('dialog').filter({ hasText: key }).getByRole('button').last(), 'the key dialog cannot be closed');

      const listed = await mcpCall(context, key, 'tools/list');
      const tools = (listed.body as any)?.result?.tools as
        | { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema?: { required?: string[] } }[]
        | undefined;
      need(listed.status === 200, `MCP tools/list with the key answers ${listed.status}`);
      need(tools?.length, `MCP tools/list with the key answers no tools; the key holds ${scopes.join(', ')}`);
      const tool = tools.find((item) => item.annotations?.readOnlyHint);
      need(tool, 'MCP offers no read-only tool to call');
      const args = Object.fromEntries((tool.inputSchema?.required ?? []).map((argument) => [argument, 'walk']));
      const called = await mcpCall(context, key, 'tools/call', { name: tool.name, arguments: args });
      need(called.status === 200 && (called.body as any)?.result && !(called.body as any).result.isError, `MCP tools/call ${tool.name} fails`);
      const rest = await restWithKey(context, key);
      need(rest === 200, `REST with the key answers ${rest}`);

      await click(button(row, 'Revoke'), 'the key has no Revoke button');
      await click(button(page.getByRole('dialog'), 'Revoke key'), 'the revocation cannot be confirmed');
      await appear(row.filter({ hasText: 'Revoked' }), 'the key is not shown as revoked');
      revoked = true;
      const after = [(await mcpCall(context, key, 'tools/list')).status, await restWithKey(context, key)];
      need(after.every((status) => status === 401), `the revoked key still answers MCP ${after[0]}, REST ${after[1]}`);
      expect(context, '3', /^api_key\.create/, /^api_key\.revoke/, /^mcp\.tool\.call$/);
    },
  },
  {
    id: '4',
    title: 'add a provider, choose and test a model for each of the nine roles',
    writes: true,
    async run(context) {
      const page = await admin(context);
      const providerId = await addProvider(context, page);
      expect(context, '4', /^provider\.create/);
      await chooseModels(context, page, providerId);
      expect(context, '4', /^model_roles\./);
    },
  },
  {
    id: '5',
    title: 'change a setting, restart, still there',
    writes: true,
    async run(context) {
      const page = await admin(context);
      const setting = await changeableSetting(page);
      const { key, next } = setting;
      const panel = await section(context, page, 'general', 'General');
      restoreSetting(context, page, setting);
      await fill(panel.locator(`[name="${key}"]`), next, `General has no field for ${key}`);
      await click(button(panel, 'Save'), 'General has no Save button');
      await until(context, `${key} was not saved`, async () => String((await api(page, '/api/settings')).body.values[key]) === next);
      expect(context, '5', /^settings\./);
      await context.restart?.();
      need((await settingValue(context, page, key)) === next, `${key} lost its value`);
      if (!context.restart) throw new WalkSkip('saved, but a live service is not restarted by the walk');
    },
  },
  {
    id: '6',
    title: 'add an MCP server and test it',
    writes: true,
    async run(context) {
      const page = await admin(context);
      const fake = await fakeServer(context);
      const panel = await section(context, page, 'mcp-servers', 'MCP servers');
      const name = `walk-${random()}`;
      await click(button(panel, 'Add server'), 'MCP servers has no Add server button');
      await fill(field(panel, 'Name'), name, 'the server form has no Name');
      await fill(field(panel, 'URL'), `${fake.url}/mcp`, 'the server form has no URL');
      context.undo.push({
        what: `MCP server ${name}`,
        run: async () => {
          const { body } = await api(page, '/api/mcp-servers');
          const found = ((body?.servers ?? body?.items ?? []) as { id: string; name: string }[]).find((item) => item.name === name);
          if (found) await api(page, `/api/mcp-servers/${found.id}`, 'DELETE');
        },
      });
      await click(button(panel, 'Save server'), 'the server cannot be saved');
      const row = panel.locator('li').filter({ hasText: name });
      await click(button(row, 'Test'), 'the added server is not listed with a Test button');
      await appear(row.locator(`text=${FAKE_TOOL_NAME}`), 'the test of the server does not show its tool');
      expect(context, '6', /^mcp_server\.create/);
    },
  },
  {
    id: '7',
    title: 'save preferences and theme, sign in from a second browser',
    writes: true,
    async run(context) {
      const walker = context.walker;
      need(walker, 'no account of the walk (step 1)');
      const page = await admin(context);
      const panel = await section(context, page, 'preferences', 'Preferences');
      await (await appear(panel.locator('[name="theme"]'), 'Preferences has no Theme')).selectOption('dark');
      await (await appear(panel.locator('[name="density"]'), 'Preferences has no Density')).selectOption('compact');
      const language = `de-CH`;
      await fill(panel.locator('[name="language"]'), language, 'Preferences has no Language');
      await click(button(panel, 'Save preferences'), 'Preferences cannot be saved');
      await appear(panel.getByRole('status').filter({ hasText: 'Saved' }), 'the preferences were not saved');
      const second = (await newPage(context, { colorScheme: 'light' })).page;
      await signIn(context, second, walker);
      const there = await section(context, second, 'preferences', 'Preferences');
      await until(context, 'the second browser does not show the saved preferences', async () =>
        (await there.locator('[name="theme"]').inputValue()) === 'dark' &&
        (await there.locator('[name="density"]').inputValue()) === 'compact' &&
        (await there.locator('[name="language"]').inputValue()) === language);
      await until(context, 'the second browser does not use the saved theme', async () =>
        (await second.locator('html').getAttribute('data-theme')) === 'dark' ||
        /(^|\s)dark(\s|$)/.test((await second.locator('html').getAttribute('class')) ?? ''));
      expect(context, '7', /^preferences\./);
    },
  },
  {
    id: '8',
    title: 'a local user without admin rights may not see or do what needs the right',
    writes: true,
    async run(context) {
      const page = await admin(context);
      const user = await createUser(context, page, 'user');
      const other = (await newPage(context)).page;
      await signIn(context, other, user);
      await open(context, other, '/settings');
      const nav = other.locator('nav[aria-label="Settings sections"]');
      await appear(nav, 'the user has no settings page');
      const seen = (await nav.innerText()).split('\n').map((line) => line.trim());
      const shown = ['General', 'Providers', 'Models', 'Agents', 'Audit log'].filter((title) => seen.includes(title));
      need(shown.length === 0, `a user without admin rights sees ${shown.join(', ')}`);
      const allowed: string[] = [];
      const forbidden: [string, string, unknown?][] = [
        ['GET', '/api/settings'],
        ['PATCH', '/api/settings', {}],
        ['GET', '/api/providers'],
        ['POST', '/api/providers', { type: 'openai', name: 'walk-refused', config: {} }],
        ['GET', '/api/model-roles'],
        ['GET', '/api/audit'],
        ['GET', '/api/auth/local-users'],
        ['POST', '/api/auth/local-users', { username: `walk-refused-${random()}`, password: newPassword(), role: 'admin' }],
      ];
      for (const [method, path, body] of forbidden) {
        const { status } = await api(other, path, method, body);
        if (status !== 401 && status !== 403) allowed.push(`${method} ${path} (${status})`);
      }
      need(allowed.length === 0, `not refused for a user without admin rights: ${allowed.join(', ')}`);
    },
  },
  {
    id: '8a',
    title: 'the assistant proposes a setting change; apply one, reject a second one',
    writes: true,
    async run(context) {
      const page = await admin(context);
      const setting = await changeableSetting(page);
      const { key, next } = setting;
      // Step 4 gave the agent role the fake model; without it, choose it here.
      const roles = await api(page, '/api/model-roles');
      const targets = roles.body?.roles?.agent?.targets as { modelKey?: string }[] | undefined;
      need(targets?.[0]?.modelKey === FAKE_CHAT_MODEL, 'the assistant has no fake model (step 4)');
      restoreSetting(context, page, setting);
      await decide(context, await propose(context, page, key, next), 'Apply', 'applied');
      need((await settingValue(context, page, key)) === next, `the applied proposal did not set ${key}`);
      const refused = /^\d+$/.test(next) ? String(Number(next) + 1) : `walk-${random()}`;
      await decide(context, await propose(context, page, key, refused), 'Reject', 'rejected');
      need((await settingValue(context, page, key)) === next, `the rejected proposal changed ${key}`);
      expect(context, '8a', /apply|approve/, /reject/);
    },
  },
  {
    id: '9',
    title: 'every step stands in the audit log',
    writes: false,
    async run(context) {
      const page = await admin(context);
      const panel = await section(context, page, 'audit', 'Audit log');
      await appear(panel.locator('[data-component="audit-panel"]'), 'the audit log is not shown');
      const actions = await auditActions(page);
      if (context.write) await appear(panel.locator('tbody tr'), 'the audit log shows no entry');
      const lost = context.expected.filter(({ action }) => !actions.some((found) => action.test(found)));
      need(lost.length === 0, `no audit entry for ${lost.map(({ step, action }) => `step ${step} ${action.source}`).join(', ')}`);
    },
  },
  {
    id: '10',
    title: 'search on the page',
    writes: false,
    async run(context) {
      const page = await admin(context);
      await open(context, page, '/users');
      const search = page.locator('[data-component="search-field"]');
      const input = await appear(search.locator('input[type="search"]'), '/users has no search field');
      const nothing = `walk-none-${random()}`;
      await input.fill(nothing);
      await until(context, 'the search is not in the address', async () => new URL(page.url()).searchParams.get('q') === nothing);
      await appear(search.getByRole('status').filter({ hasText: /^0 results/ }), 'the search does not narrow the list');
      if (context.walker) {
        await input.fill(context.walker.username);
        await appear(search.getByRole('status').filter({ hasText: /^1 result/ }), 'the search does not find the user');
      }
      const typed = await input.inputValue();
      await until(context, 'the search is not in the address', async () => new URL(page.url()).searchParams.get('q') === typed);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready(context, page);
      await until(context, 'the search is lost on reload', async () => (await input.inputValue()) === typed);
    },
  },
  {
    id: '11',
    title: 'health, ready, version, OpenAPI; sign-in page and settings without console errors',
    writes: false,
    async run(context) {
      const get = async (path: string) => {
        note(context, 'GET', path);
        const response = await fetch(`${context.base}${path}`);
        need(response.status === 200, `GET ${path} answers ${response.status}`);
        return (await response.json()) as Record<string, any>;
      };
      const health = await get('/api/health');
      await get('/api/ready');
      need(typeof health.version === 'string' && health.version, '/api/health names no version');
      const spec = await get('/api/openapi.json');
      need(spec.openapi && Object.keys(spec.paths ?? {}).length, '/api/openapi.json describes no path');
      need(spec.info?.version === health.version, 'OpenAPI and health name different versions');
      const { local: hasLocal, oidc: hasOidc } = await get('/api/auth/capabilities');
      need(
        typeof hasLocal === 'boolean' && typeof hasOidc === 'boolean',
        '/api/auth/capabilities answers no local/oidc flags',
      );
      need(hasLocal || hasOidc, '/api/auth/capabilities enables neither local nor SSO sign-in');
      const problems: string[] = [];
      await lookAt(context, [], '/login', problems, { local: hasLocal, oidc: hasOidc });
      await admin(context);
      await lookAt(context, await context.session!.cookies(), '/settings', problems);
      need(problems.length === 0, [...new Set(problems)].slice(0, 5).join('; '));
    },
  },
];

// --- The /api/ addresses the walk called ----------------------------------------

interface WalkKey {
  key: string;
  revoke(): Promise<void>;
}

/**
 * Throws what is missing of the noted `/api/` requests. The probe of a key sends
 * the requests again (with an empty body), so only a walk that writes makes one.
 */
export async function checkWalkApiCoverage(
  context: Pick<WalkContext, 'base' | 'write' | 'timeoutMs' | 'apiRequests'>,
  makeKey: () => Promise<WalkKey>,
): Promise<void> {
  const requests = [...context.apiRequests];
  need(requests.length, 'the walk noted no /api/ request');
  const made = context.write ? await makeKey() : undefined;
  let items;
  try {
    items = await checkApiRequestsCoverage({ baseUrl: context.base, apiKey: made?.key, requests, timeoutMs: context.timeoutMs });
  } finally {
    await made?.revoke();
  }
  const failures = items.flatMap((item) => (item.message ? [item.message] : []));
  need(failures.length === 0, failures.join('; '));
  if (!made) throw new WalkSkip('all described in /api/openapi.json; whether they accept an API key needs --write');
}

/** A key with every right the service names, made with the admin's session. */
async function adminKey(context: WalkContext): Promise<WalkKey> {
  const page = await admin(context);
  const capabilities = await api(page, '/api/capabilities');
  const scopes = ((capabilities.body?.scopes ?? []) as (string | { name: string })[])
    .map((scope) => (typeof scope === 'string' ? scope : scope.name));
  const made = await api(page, '/api/keys', 'POST', { name: `walk-api-${random()}`, scopes });
  need(typeof made.body?.key === 'string', `POST /api/keys answers ${made.status}`);
  return {
    key: made.body.key,
    revoke: async () => {
      const { status } = await api(page, `/api/keys/${encodeURIComponent(made.body.id)}`, 'DELETE');
      need(status === 200, `the key of the coverage check was not revoked (${status})`);
    },
  };
}

const API_COVERAGE_STEP: WalkStep = {
  id: 'api',
  title: 'every /api/ request of the walk is described and accepts an API key',
  writes: false,
  run: (context) => checkWalkApiCoverage(context, () => adminKey(context)),
};

// --- The check -----------------------------------------------------------------

export interface WalkCheckOptions {
  dir: string;
  baseUrl?: string;
  cookieFile?: string;
  /** Start the built service in `dir` with an empty database. */
  localBuild?: boolean;
  /** Also run the steps that leave something behind (implied by `local`). */
  write?: boolean;
  /** Name under which the walked service reaches this machine (default `127.0.0.1`). */
  fakeHost?: string;
  /** Time to wait for one thing on a page (default 15 s). */
  timeoutMs?: number;
  /** Optional `playwright-core` module override (used by tests). */
  playwright?: WalkPlaywright;
  /** With `localBuild`: run the walk over the API alone, without a browser. */
  api?: boolean;
  /** Optional API walk override (used by tests). */
  walkApi?: (options: WalkApiOptions) => Promise<WalkApiResult>;
}

async function runApiOnly(options: WalkCheckOptions): Promise<{ ok: boolean; detail: string; output: string }> {
  const dir = resolve(options.dir);
  let walk = options.walkApi;
  if (!walk) {
    if (!existsSync(join(dir, '.next'))) throw new Error(`no build in ${dir}: run npm run build first`);
    // Loaded here, so that the other commands of the built CLI need no core.
    ({ runWalkApi: walk } = await import('./walk-api.js'));
  }
  const databaseUrl = process.env.DB_BACKEND === 'postgres' ? process.env.DATABASE_URL : undefined;
  const { ok, steps, output } = await walk({ dir, databaseUrl, timeoutMs: options.timeoutMs });
  const failed = steps.filter((step) => step.status === 'failed');
  const detail = [
    `${steps.length - failed.length}/${steps.length} steps passed`,
    failed.length ? `missing in step ${failed.map((step) => step.id).join(', ')}` : '',
  ].filter(Boolean).join(', ');
  return { ok, detail, output };
}

interface LocalService {
  base: string;
  operator: Account;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}

export async function startLocal(dir: string, fakeHost = '127.0.0.1'): Promise<LocalService> {
  // Loaded here, so that the other commands of the built CLI need no core.
  const { hashPassword } = await import('@agent-fabric/core/auth');
  const root = resolve(dir);
  const port = await freePort();
  const args = startArgs(root, port);
  if (!existsSync(join(root, '.next'))) throw new Error(`no build in ${root}: run npm run build first`);
  const base = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'af-walk-'));
  const operator = { username: 'walk-operator', password: newPassword() };
  // Only what the service needs, so that no real model or provider of this shell is reached.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    // A walk is a test: SQLite and local blobs in its temporary DATA_DIR.
    AF_TEST_ALLOW_LOCAL_STATE: 'true',
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    PUBLIC_URL: base,
    AF_TEMPLATE_AUTH_COOKIE_SECURE: 'false',
    AUTH_SESSION_SECRET: randomBytes(32).toString('hex'),
    APP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    DATA_DIR: dataDir,
    // The fake server is on this machine; list it for a service that blocks private addresses.
    OUTBOUND_ALLOWED_HOSTS: fakeHost,
    LOCAL_ADMIN_USERNAME: operator.username,
    LOCAL_ADMIN_PASSWORD_HASH: await hashPassword(operator.password),
  };
  for (const name of ['DB_BACKEND', 'DATABASE_URL']) if (process.env[name]) env[name] = process.env[name];

  let child: ChildProcess | undefined;
  const start = async () => {
    const started = spawn(process.execPath, args, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = started;
    const notReady = watchOutput(started);
    const deadline = Date.now() + 60_000;
    let last = 0;
    while (Date.now() < deadline && started.exitCode === null) {
      const status = await fetch(`${base}/api/ready`).then((response) => response.status, () => 0);
      if (status === 200) return;
      last = status;
      await new Promise((done) => setTimeout(done, 200));
    }
    const reason = started.exitCode !== null ? `exited with code ${started.exitCode}` : last ? `HTTP ${last}` : 'no answer';
    throw await notReady(reason);
  };
  const halt = async () => {
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) return;
    const exited = new Promise<void>((done) => running.once('exit', () => done()));
    running.kill('SIGTERM');
    const timer = setTimeout(() => running.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(timer);
  };
  // A walk that runs out of time must not leave the service running.
  const kill = () => child?.kill('SIGKILL');
  process.once('exit', kill);
  const stop = async () => {
    process.removeListener('exit', kill);
    await halt();
    rmSync(dataDir, { recursive: true, force: true });
  };
  try {
    await start();
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    base,
    operator,
    stop,
    restart: async () => {
      await halt();
      await start();
    },
  };
}

async function loadPlaywright(): Promise<WalkPlaywright> {
  const name = 'playwright-core';
  try {
    return (await import(name)) as WalkPlaywright;
  } catch (error) {
    throw new Error(`playwright-core is not installed (${firstLine(error)}); --only walk needs it and a Chromium browser`);
  }
}

export function walkCheck(options: WalkCheckOptions): CheckFn {
  return async (): Promise<CheckResult> => {
    const started = Date.now();
    const done = (ok: boolean, detail: string, output?: string): CheckResult => ({
      name: 'walk',
      ok,
      detail,
      output,
      durationMs: Date.now() - started,
    });
    if (!options.localBuild && !options.baseUrl) return done(false, 'needs --url <base-url> or --local');
    let local: LocalService | undefined;
    let context: WalkContext | undefined;
    try {
      if (options.api) {
        if (!options.localBuild) return done(false, '--api needs --local');
        const result = await runApiOnly(options);
        return done(result.ok, result.detail, result.output);
      }
      const playwright = options.playwright ?? (await loadPlaywright());
      let cookies: unknown[] = [];
      if (options.localBuild) local = await startLocal(options.dir, options.fakeHost);
      const base = (local?.base ?? options.baseUrl!).replace(/\/+$/, '');
      if (!local && options.cookieFile) cookies = parseCookieFile(options.cookieFile, base);
      const write = Boolean(options.localBuild || options.write);
      const browser = await playwright.chromium.launch();
      context = {
        base,
        browser,
        write,
        timeoutMs: options.timeoutMs ?? 15_000,
        operator: local?.operator,
        restart: local?.restart,
        cookies,
        fakeHost: options.fakeHost,
        created: [],
        undo: [],
        expected: [],
        apiRequests: [],
      };
      const results = await runWalkSteps([...WALK_STEPS, API_COVERAGE_STEP], context, { write });
      const left = local ? [] : await cleanUp(context);
      const missing = results.filter((result) => result.status === 'missing');
      const skipped = results.filter((result) => result.status === 'skipped');
      const detail = [
        `${results.length - missing.length - skipped.length}/${results.length} steps passed`,
        missing.length ? `missing in step ${missing.map((result) => result.id).join(', ')}` : '',
        skipped.length ? `${skipped.length} not checked` : '',
        left.length ? `not put back: ${left.join(', ')}` : '',
      ].filter(Boolean).join(', ');
      return done(missing.length === 0 && left.length === 0, detail, formatWalkResults(results));
    } catch (error) {
      return done(false, firstLine(error));
    } finally {
      await context?.browser.close().catch(() => undefined);
      await context?.fake?.close();
      await local?.stop();
    }
  };
}

/** Puts a live service back as it was; the walk's accounts are disabled, not deleted. */
async function cleanUp(context: WalkContext): Promise<string[]> {
  if (!context.write) return [];
  const left: string[] = [];
  for (const { what, run } of context.undo.reverse()) await run().catch(() => left.push(what));
  if (context.created.length) {
    try {
      // The walk's own session cannot disable itself, so the given one does.
      context.page = undefined;
      context.walker = undefined;
      await disableUsers(context, await admin(context));
    } catch {
      left.push(`accounts ${context.created.join(', ')}`);
    }
  }
  return left;
}
