import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import {
  WALK_STEPS,
  WalkSkip,
  checkWalkApiCoverage,
  formatWalkResults,
  noteApiRequest,
  runWalkSteps,
  startFakeServer,
  walkCheck,
  type WalkStep,
} from '../src/walk.js';

const run = { cwd: '.', timeoutMs: 5_000, verbose: false };

function step(id: string, writes: boolean, fn: () => void = () => {}): WalkStep<unknown> {
  return { id, title: `step ${id}`, writes, run: async () => fn() };
}

describe('walk arguments', () => {
  it('knows --only walk with --local and --write', () => {
    const { options, errors } = parseArgs(['--only', 'walk', '--local', '--write', 'template']);
    expect(errors).toEqual([]);
    expect(options).toMatchObject({ localBuild: true, write: true, dir: 'template' });
  });

  it('knows --api with --local', () => {
    const { options, errors } = parseArgs(['--only', 'walk', '--api', '--local', 'template']);
    expect(errors).toEqual([]);
    expect(options).toMatchObject({ api: true, localBuild: true });
  });

  it('refuses --api without the walk, or against a running service', () => {
    expect(parseArgs(['--api', 'template']).errors.join()).toContain('--only walk');
    expect(parseArgs(['--only', 'walk', '--api', '--url', 'http://x', 'template']).errors.join()).toContain('--api needs --local');
  });

  it('hands --api to the API walk, without a browser', async () => {
    const asked: unknown[] = [];
    const result = await walkCheck({
      dir: '.',
      localBuild: true,
      api: true,
      walkApi: async (options) => {
        asked.push(options);
        return {
          ok: false,
          steps: [
            { id: 'a', title: 'first', status: 'passed' },
            { id: 'b', title: 'second', status: 'failed', detail: 'no' },
          ],
          observedApiRequests: [],
          output: 'the lines',
        };
      },
    })(run);
    expect(asked).toEqual([expect.objectContaining({ dir: resolve('.') })]);
    expect(result).toMatchObject({ name: 'walk', ok: false, output: 'the lines' });
    expect(result.detail).toBe('1/2 steps passed, missing in step b');
  });

  it('refuses a walk with neither --url nor --local', async () => {
    const result = await walkCheck({ dir: '.' })(run);
    expect(result).toMatchObject({ name: 'walk', ok: false });
    expect(result.detail).toContain('--url');
  });
});

describe('walk steps', () => {
  it('are the steps of the brief, in order', () => {
    expect(WALK_STEPS.map((s) => s.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '8a', '9', '10', '11']);
    expect(WALK_STEPS.filter((s) => !s.writes).map((s) => s.id)).toEqual(['9', '10', '11']);
  });

  it('name what is missing and go on with the next', async () => {
    const results = await runWalkSteps([
      step('1', true, () => { throw new Error('no Sign out button'); }),
      step('2', true),
    ], {}, { write: true });
    expect(results).toEqual([
      { id: '1', title: 'step 1', status: 'missing', detail: 'no Sign out button' },
      { id: '2', title: 'step 2', status: 'passed' },
    ]);
    expect(formatWalkResults(results)).toContain('✗ 1 step 1: no Sign out button');
  });

  it('leave a live service alone without --write', async () => {
    let wrote = false;
    const results = await runWalkSteps([step('1', true, () => { wrote = true; }), step('11', false)], {}, { write: false });
    expect(wrote).toBe(false);
    expect(results.map((r) => r.status)).toEqual(['skipped', 'passed']);
  });
});

describe('walk fake server', () => {
  it('answers models, chat, embeddings and MCP on a local port, and proposes the asked setting', async () => {
    const fake = await startFakeServer();
    try {
      const post = async (path: string, body: unknown) =>
        (await fetch(`${fake.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
      const models = await (await fetch(`${fake.url}/v1/models`)).json() as { data: { id: string }[] };
      expect(models.data.length).toBeGreaterThan(0);
      const embedded = await (await post('/v1/embeddings', { model: 'm', input: ['ping'] })).json() as { data: { embedding: number[] }[] };
      expect(embedded.data[0]!.embedding.length).toBeGreaterThan(0);
      const chat = await (await post('/v1/chat/completions', {
        model: 'm',
        tools: [{ type: 'function', function: { name: 'propose_config_diff' } }],
        messages: [{ role: 'user', content: 'Set agent.decisions.retentionDays to 33' }],
      })).json() as { choices: { message: { tool_calls?: { function: { arguments: string } }[] } }[] };
      expect(JSON.parse(chat.choices[0]!.message.tool_calls![0]!.function.arguments)).toMatchObject({
        diffs: [{ key: 'agent.decisions.retentionDays', after: '33' }],
      });
      const tools = await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json() as { result: { tools: unknown[] } };
      expect(tools.result.tools).toHaveLength(1);
    } finally {
      await fake.close();
    }
  });
});

describe('walk /api/ coverage', () => {
  async function service(): Promise<{ server: Server; base: string }> {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/openapi.json') {
        res.end(JSON.stringify({ openapi: '3.1.0', paths: { '/api/ok': { get: {} }, '/api/session-only/{id}': { get: {} } } }));
        return;
      }
      res.statusCode = req.url?.startsWith('/api/session-only') ? 401 : 200;
      res.end('{}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  it('notes the /api/ requests of the walked service only', () => {
    const noted: { method: string; path: string }[] = [];
    noteApiRequest(noted, 'http://a.test', 'get', 'http://a.test/api/ok?limit=1');
    noteApiRequest(noted, 'http://a.test', 'GET', 'http://a.test/settings');
    noteApiRequest(noted, 'http://a.test', 'GET', 'http://b.test/api/ok');
    expect(noted).toEqual([{ method: 'GET', path: '/api/ok' }]);
  });

  it('names what is not described and what refuses a key, and revokes the key', async () => {
    const { server, base } = await service();
    let revoked = false;
    const requests = [
      { method: 'GET', path: '/api/ok' },
      { method: 'GET', path: '/api/unknown' },
      { method: 'GET', path: '/api/session-only/1' },
    ];
    try {
      const failed = await checkWalkApiCoverage(
        { base, write: true, timeoutMs: 2_000, apiRequests: requests },
        async () => ({ key: 'k', revoke: async () => { revoked = true; } }),
      ).then(() => '', (error: Error) => error.message);
      expect(failed).toContain('GET /api/unknown: missing in /api/openapi.json');
      expect(failed).toContain('GET /api/session-only/1: rejected API key');
      expect(failed).not.toContain('/api/ok:');
      expect(revoked).toBe(true);
    } finally {
      server.close();
    }
  });

  it('makes no key without --write and says what is not checked', async () => {
    const { server, base } = await service();
    let minted = false;
    try {
      await expect(checkWalkApiCoverage(
        { base, write: false, timeoutMs: 2_000, apiRequests: [{ method: 'GET', path: '/api/ok' }] },
        async () => { minted = true; return { key: 'k', revoke: async () => {} }; },
      )).rejects.toBeInstanceOf(WalkSkip);
      expect(minted).toBe(false);
    } finally {
      server.close();
    }
  });
});

describe('walk step 11 login page', () => {
  interface LoginPageState {
    ssoButton: boolean;
    localButton: boolean;
    usernameField: boolean;
    passwordField: boolean;
    onLocalClick?: (state: LoginPageState) => void;
  }

  function fakeBrowser(makeLoginState: () => LoginPageState) {
    const makeLocator = (present: () => boolean, onClick?: () => void) => {
      const loc: any = {
        first: () => loc,
        count: async () => (present() ? 1 : 0),
        isVisible: async () => present(),
        waitFor: async () => {
          if (!present()) throw new Error('element not visible');
        },
        click: async () => {
          if (!present()) throw new Error('element not visible');
          onClick?.();
        },
      };
      return loc;
    };

    const makePage = (state: LoginPageState, isSettings: { value: boolean }) => ({
      setDefaultTimeout: () => {},
      on: () => {},
      goto: async (url: string) => {
        isSettings.value = new URL(url).pathname === '/settings';
        return { status: () => 200 };
      },
      waitForLoadState: async () => {},
      locator: (selector: string) =>
        selector === 'body'
          ? { innerText: async () => 'page' }
          : makeLocator(() => isSettings.value && selector === '[data-component="settings-page"]'),
      getByRole: (role: string, options?: { name?: string | RegExp }) => {
        if (role === 'button' && options?.name === 'Sign in with SSO') {
          return makeLocator(() => !isSettings.value && state.ssoButton);
        }
        if (role === 'button' && options?.name === 'Local admin sign in') {
          return makeLocator(
            () => !isSettings.value && state.localButton,
            () => state.onLocalClick?.(state),
          );
        }
        return makeLocator(() => false);
      },
      getByLabel: (label: string | RegExp) => {
        const text = String(label);
        if (text.includes('Username')) return makeLocator(() => !isSettings.value && state.usernameField);
        if (text.includes('Password')) return makeLocator(() => !isSettings.value && state.passwordField);
        return makeLocator(() => false);
      },
      close: async () => {},
    });

    const sessionPage = makePage(
      { ssoButton: false, localButton: false, usernameField: false, passwordField: false },
      { value: true },
    );

    return {
      sessionPage,
      browser: {
        newContext: async () => ({
          addCookies: async () => {},
          cookies: async () => [{ name: 'sid', value: '1' }],
          newPage: async () => makePage(makeLoginState(), { value: false }),
          close: async () => {},
        }),
        close: async () => {},
      },
    };
  }

  async function runStep11(
    capabilities: { local: boolean; oidc: boolean },
    makeLoginState: () => LoginPageState,
  ) {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/health') return res.end(JSON.stringify({ version: '1.0.0' }));
      if (req.url === '/api/ready') return res.end(JSON.stringify({ ok: true }));
      if (req.url === '/api/openapi.json') {
        return res.end(JSON.stringify({ openapi: '3.1.0', info: { version: '1.0.0' }, paths: { '/api/health': { get: {} } } }));
      }
      if (req.url === '/api/auth/capabilities') {
        return res.end(JSON.stringify({ ...capabilities, bootstrap: false }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { browser, sessionPage } = fakeBrowser(makeLoginState);
    const step11 = WALK_STEPS.find((s) => s.id === '11')!;
    try {
      const [result] = await runWalkSteps(
        [step11],
        {
          base,
          browser: browser as any,
          write: false,
          timeoutMs: 500,
          cookies: [],
          page: sessionPage as any,
          session: { cookies: async () => [{ name: 'sid', value: '1' }] } as any,
          created: [],
          undo: [],
          expected: [],
          apiRequests: [],
        },
        { write: false },
      );
      return result!;
    } finally {
      server.close();
    }
  }

  it('accepts local-only capabilities with an immediate two-field form', async () => {
    const result = await runStep11({ local: true, oidc: false }, () => ({
      ssoButton: false,
      localButton: false,
      usernameField: true,
      passwordField: true,
    }));
    expect(result.status).toBe('passed');
  });

  it('accepts SSO-only capabilities with the SSO button and no form', async () => {
    const result = await runStep11({ local: false, oidc: true }, () => ({
      ssoButton: true,
      localButton: false,
      usernameField: false,
      passwordField: false,
    }));
    expect(result.status).toBe('passed');
  });

  it('accepts both capabilities with the SSO button and a two-field form after clicking Local admin sign in', async () => {
    const result = await runStep11({ local: true, oidc: true }, () => ({
      ssoButton: true,
      localButton: true,
      usernameField: false,
      passwordField: false,
      onLocalClick: (state) => {
        state.usernameField = true;
        state.passwordField = true;
      },
    }));
    expect(result.status).toBe('passed');
  });

  it('fails when the login page has neither button nor form', async () => {
    const result = await runStep11({ local: true, oidc: true }, () => ({
      ssoButton: false,
      localButton: false,
      usernameField: false,
      passwordField: false,
    }));
    expect(result.status).toBe('missing');
  });

  it('fails when SSO-only capabilities show a sign-in form', async () => {
    const result = await runStep11({ local: false, oidc: true }, () => ({
      ssoButton: true,
      localButton: false,
      usernameField: true,
      passwordField: true,
    }));
    expect(result.status).toBe('missing');
  });

  it('fails when both capabilities are on and clicking Local admin sign in does not open two fields', async () => {
    const result = await runStep11({ local: true, oidc: true }, () => ({
      ssoButton: true,
      localButton: true,
      usernameField: false,
      passwordField: false,
      onLocalClick: (state) => {
        state.usernameField = true;
      },
    }));
    expect(result.status).toBe('missing');
  });
});

describe('walk with a long-lived connection (SSE)', () => {
  /**
   * A page that holds an open event stream: the network is never idle, so any
   * wait for `networkidle` times out as it does in Playwright. Its content comes
   * a moment after the load event, as on a client-rendered page.
   */
  function ssePage() {
    const late = 150;
    const state = { signedIn: false, path: '/', query: '', renderedAt: 0, waits: [] as string[] };
    const rendered = () => Date.now() >= state.renderedAt;
    const navigate = (waitUntil?: string) => {
      state.waits.push(waitUntil ?? 'load');
      if (waitUntil === 'networkidle') throw new Error('page.goto: Timeout 500ms exceeded.');
      state.renderedAt = Date.now() + late;
    };
    const locator = (name: string): any => {
      const present = () => {
        if (!rendered()) return false;
        if (name === 'Sign out') return state.signedIn;
        return true;
      };
      const loc: any = {
        first: () => loc,
        last: () => loc,
        filter: () => loc,
        locator: (selector: string) => locator(selector),
        getByRole: (role: string, options?: { name?: string }) => locator(options?.name ?? role),
        getByLabel: (label: RegExp) => locator(String(label)),
        count: async () => (present() ? 1 : 0),
        waitFor: async () => {
          const deadline = Date.now() + 500;
          while (!present()) {
            if (Date.now() > deadline) throw new Error('element not visible');
            await new Promise((done) => setTimeout(done, 20));
          }
        },
        click: async () => {
          if (name === 'Sign in') {
            state.signedIn = true;
            state.path = '/';
          }
          if (name === 'Sign out') state.signedIn = false;
        },
        fill: async (value: string) => {
          if (name === 'input[type="search"]') state.query = value;
        },
        selectOption: async () => {},
        inputValue: async () => (rendered() ? state.query : ''),
        innerText: async () => (rendered() ? 'Sign-in' : ''),
      };
      return loc;
    };
    const page: any = {
      setDefaultTimeout: () => {},
      on: () => {},
      goto: async (url: string, options?: { waitUntil?: string }) => {
        state.path = new URL(url).pathname;
        navigate(options?.waitUntil);
        return { status: () => 200 };
      },
      reload: async (options?: { waitUntil?: string }) => navigate(options?.waitUntil),
      waitForURL: async () => {},
      waitForLoadState: async (wait?: string) => {
        state.waits.push(wait ?? 'load');
        if (wait === 'networkidle') throw new Error('page.waitForLoadState: Timeout 500ms exceeded.');
      },
      url: () => `http://walk.test${state.path}${state.query ? `?q=${state.query}` : ''}`,
      evaluate: async () => ({ status: 200, body: state.signedIn ? { user: {} } : null }),
      locator: (selector: string) => locator(selector),
      getByRole: (role: string, options?: { name?: string }) => locator(options?.name ?? role),
      getByLabel: (label: RegExp) => locator(String(label)),
    };
    return { page, state };
  }

  async function runStep(id: string) {
    const { page, state } = ssePage();
    state.signedIn = true;
    const browserContext = { newPage: async () => page, close: async () => {}, cookies: async () => [], addCookies: async () => {} };
    const [result] = await runWalkSteps(
      [WALK_STEPS.find((s) => s.id === id)!],
      {
        base: 'http://walk.test',
        browser: { newContext: async () => browserContext, close: async () => {} } as any,
        write: true,
        timeoutMs: 1_000,
        cookies: [],
        page,
        session: browserContext as any,
        created: [],
        undo: [],
        expected: [],
        apiRequests: [],
      },
      { write: true },
    );
    return { result: result!, waits: state.waits };
  }

  it('signs in, out and in again without waiting for an idle network', async () => {
    const { result, waits } = await runStep('1');
    expect(result).toEqual({ id: '1', title: expect.any(String), status: 'passed' });
    expect(waits).not.toContain('networkidle');
    expect(waits).toContain('domcontentloaded');
  });

  it('navigates and reloads without waiting for an idle network', async () => {
    const { result, waits } = await runStep('10');
    expect(result).toEqual({ id: '10', title: expect.any(String), status: 'passed' });
    expect(waits).not.toContain('networkidle');
  });
});

describe('walk step 3 key scopes', () => {
  const offered = [
    'task:admin', 'task:mcp:run', 'task:preferences:read', 'task:preferences:write',
    'task:job:read', 'task:job:write', 'task:job:delete', 'task:job:approve',
    'task:config:write', 'other:job:read', '*',
  ];

  /** The API keys panel and a service that lists only the tools the chosen scopes allow. */
  async function runKeyStep(toolScopes: string[]) {
    const chosen: string[] = [];
    const state = { created: false, revoked: false };
    const server = createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      res.setHeader('content-type', 'application/json');
      res.statusCode = state.revoked ? 401 : 200;
      if (req.url !== '/api/mcp') return void res.end('{}');
      const tools = toolScopes
        .filter((scope) => chosen.includes('task:mcp:run') && chosen.includes(scope))
        .map((scope, index) => ({ name: `task_${index}`, annotations: { readOnlyHint: true }, scopes: [scope] }));
      res.end(JSON.stringify({ result: JSON.parse(text).method === 'tools/list' ? { tools } : { content: [] } }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const locator = (name: string): any => {
      const exact = /\[value="([^"]*)"\]/.exec(name)?.[1];
      const suffix = /\[value\$="([^"]*)"\]/.exec(name)?.[1];
      const values = offered.filter((value) => (exact ? value === exact : !suffix || value.endsWith(suffix)));
      const checkbox = name.startsWith('input[type="checkbox"]');
      const loc: any = {
        first: () => loc,
        last: () => loc,
        filter: () => loc,
        locator: (selector: string) => locator(selector),
        getByRole: (role: string, options?: { name?: string }) => locator(options?.name ?? role),
        getByLabel: (label: RegExp) => locator(String(label)),
        waitFor: async () => {
          if (checkbox && !values.length) throw new Error('element not visible');
        },
        check: async () => { if (!chosen.includes(values[0]!)) chosen.push(values[0]!); },
        getAttribute: async () => values[0] ?? null,
        count: async () => values.length,
        nth: (index: number) => locator(`input[type="checkbox"][value="${values[index]}"]`),
        click: async () => {
          if (name === 'Create') state.created = true;
          if (name === 'Revoke key') state.revoked = true;
        },
        fill: async () => {},
        innerText: async () => (name === '[data-secret-once]' ? 'the-key' : 'API keys'),
      };
      return loc;
    };
    const page: any = {
      goto: async () => ({ status: () => 200 }),
      waitForLoadState: async () => {},
      evaluate: async () => ({
        status: 200,
        body: { mcpTools: toolScopes.map((scope, index) => ({ name: `task_${index}`, scopes: [scope] })) },
      }),
      locator: (selector: string) => locator(selector),
      getByRole: (role: string) => locator(role),
    };
    try {
      const [result] = await runWalkSteps(
        [WALK_STEPS.find((s) => s.id === '3')!],
        { base, write: true, timeoutMs: 1_000, cookies: [], page, created: [], undo: [], expected: [], apiRequests: [] } as any,
        { write: true },
      );
      return { result: result!, chosen: [...chosen].sort(), created: state.created };
    } finally {
      server.close();
    }
  }

  it('gives the key the read scopes of the service, so its tools are listed, and no other scope', async () => {
    const { result, chosen } = await runKeyStep(['task:job:read']);
    expect(result).toEqual({ id: '3', title: expect.any(String), status: 'passed' });
    expect(chosen).toEqual(['task:job:read', 'task:mcp:run', 'task:preferences:read']);
  });

  it('makes no key when a read scope of a tool cannot be chosen', async () => {
    const { result, created } = await runKeyStep(['task:job:read', 'task:event:read']);
    expect(result).toMatchObject({ status: 'missing', detail: expect.stringContaining('no scope task:event:read to choose') });
    expect(created).toBe(false);
  });

  it('names the scopes of the key when it lists no tool', async () => {
    const { result } = await runKeyStep(['task:job:write']);
    expect(result).toMatchObject({ status: 'missing' });
    expect(result.detail).toContain('no tools');
    expect(result.detail).toContain('task:job:read');
  });
});
