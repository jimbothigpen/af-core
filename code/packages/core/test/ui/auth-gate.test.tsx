// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthGate, LoginScreen, useSession } from '../../src/ui/index.js';

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function click(element: Element | null): void {
  if (!(element instanceof HTMLElement)) throw new Error('element not found');
  act(() => element.click());
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function mockWindowLocation(pathname: string, search = ''): { assignSpy: ReturnType<typeof vi.fn>; restore: () => void } {
  const originalLocation = window.location;
  const assignSpy = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...originalLocation,
      pathname,
      search,
      href: `http://localhost${pathname}${search}`,
      assign: assignSpy,
    },
  });
  return {
    assignSpy,
    restore: () => {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    },
  };
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('AuthGate', () => {
  it('renders a neutral loading state without children or sign-in form while checking session', async () => {
    let resolveSession!: (res: Response) => void;
    const fetchSpy = vi.fn((url: RequestInfo | URL) => {
      const target = String(url);
      if (target === '/api/auth/session') {
        return new Promise<Response>((resolve) => {
          resolveSession = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ oidcEnabled: false, localEnabled: true }), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchSpy);

    const container = mount(
      <AuthGate>
        <div data-testid="protected">Protected content</div>
      </AuthGate>,
    );

    expect(container.querySelector('[role="status"]')).not.toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="protected"]')).toBeNull();
    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.textContent).not.toContain('Sign in');

    resolveSession(new Response(JSON.stringify({ authenticated: true, user: { displayName: 'Ada' } }), { status: 200 }));
    await flushEffects();

    expect(container.querySelector('[data-testid="protected"]')).not.toBeNull();
  });

  it('renders children and provides user and refresh via useSession when signed in', async () => {
    const fetchSpy = vi.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target === '/api/auth/capabilities') {
        return new Response(JSON.stringify({ oidcEnabled: true, localEnabled: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ authenticated: true, user: { displayName: 'Ada Lovelace', role: 'admin' } }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchSpy);

    let sessionValue: ReturnType<typeof useSession> | undefined;
    function Child() {
      sessionValue = useSession();
      return <span data-testid="user">{sessionValue.user?.label}</span>;
    }

    const container = mount(
      <AuthGate>
        <Child />
      </AuthGate>,
    );
    await flushEffects();

    expect(container.querySelector('[data-testid="user"]')?.textContent).toBe('Ada Lovelace');
    expect(sessionValue?.user).toEqual({ label: 'Ada Lovelace', role: 'admin' });
    expect(typeof sessionValue?.refresh).toBe('function');
  });

  it('redirects unauthenticated users to loginPath?return_to=<path and query> with no sign-in form flash', async () => {
    const { assignSpy, restore } = mockWindowLocation('/projects/42', '?tab=runs&filter=active');
    try {
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ authenticated: false, user: null }), { status: 200 }));
      vi.stubGlobal('fetch', fetchSpy);

      const container = mount(
        <AuthGate loginPath="/custom-login">
          <div data-testid="protected">Secret</div>
        </AuthGate>,
      );
      await flushEffects();

      expect(assignSpy).toHaveBeenCalledTimes(1);
      expect(assignSpy).toHaveBeenCalledWith(
        '/custom-login?return_to=%2Fprojects%2F42%3Ftab%3Druns%26filter%3Dactive',
      );
      expect(container.querySelector('[data-testid="protected"]')).toBeNull();
      expect(container.querySelector('form')).toBeNull();
      expect(container.querySelector('input[type="password"]')).toBeNull();
      expect(container.textContent).not.toContain('Sign in');
    } finally {
      restore();
    }
  });

  it('shows a network error message with retry and never redirects or shows sign-in on failure', async () => {
    const { assignSpy, restore } = mockWindowLocation('/dashboard', '?view=all');
    try {
      let attempt = 0;
      const fetchSpy = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url) === '/api/auth/capabilities') {
          return new Response(JSON.stringify({ oidcEnabled: false, localEnabled: true }), { status: 200 });
        }
        attempt += 1;
        if (attempt === 1) {
          throw new TypeError('NetworkError when attempting to fetch resource');
        }
        return new Response(JSON.stringify({ authenticated: true, user: { username: 'grace' } }), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchSpy);

      const container = mount(
        <AuthGate>
          <div data-testid="protected">Dashboard</div>
        </AuthGate>,
      );
      await flushEffects();

      expect(assignSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="protected"]')).toBeNull();
      expect(container.querySelector('form')).toBeNull();
      expect(container.querySelector('input[type="password"]')).toBeNull();

      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain('NetworkError');

      const retryButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Retry');
      expect(retryButton).not.toBeUndefined();

      click(retryButton ?? null);
      await flushEffects();

      expect(container.querySelector('[data-testid="protected"]')?.textContent).toBe('Dashboard');
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      restore();
    }
  });

  it('redirects to login with return_to when refresh detects sign-out', async () => {
    const { assignSpy, restore } = mockWindowLocation('/settings', '?section=security');
    try {
      let signedIn = true;
      const fetchSpy = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url) === '/api/auth/capabilities') {
          return new Response(JSON.stringify({ oidcEnabled: false, localEnabled: true }), { status: 200 });
        }
        if (signedIn) {
          return new Response(JSON.stringify({ authenticated: true, user: { username: 'ada' } }), { status: 200 });
        }
        return new Response('Unauthorized', { status: 401 });
      });
      vi.stubGlobal('fetch', fetchSpy);

      let sessionValue: ReturnType<typeof useSession> | undefined;
      function Child() {
        sessionValue = useSession();
        return <div data-testid="protected">Signed in as {sessionValue.user?.label}</div>;
      }

      const container = mount(
        <AuthGate>
          <Child />
        </AuthGate>,
      );
      await flushEffects();

      expect(container.querySelector('[data-testid="protected"]')?.textContent).toBe('Signed in as ada');
      expect(assignSpy).not.toHaveBeenCalled();

      signedIn = false;
      await act(async () => {
        await sessionValue?.refresh();
      });

      expect(assignSpy).toHaveBeenCalledTimes(1);
      expect(assignSpy).toHaveBeenCalledWith('/login?return_to=%2Fsettings%3Fsection%3Dsecurity');
      expect(container.querySelector('[data-testid="protected"]')).toBeNull();
      expect(container.querySelector('form')).toBeNull();
    } finally {
      restore();
    }
  });

  it('throws when useSession is called outside AuthGate', () => {
    function Orphan() {
      useSession();
      return null;
    }

    expect(() => mount(<Orphan />)).toThrow(/AuthGate/);
  });
});

describe('LoginScreen return_to handling', () => {
  it('reads return_to from the query string through safeReturnPath', () => {
    const { restore } = mockWindowLocation('/login', '?return_to=%2Fprojects%2F42%3Ftab%3Druns');
    try {
      const onLocalLogin = vi.fn();
      const onOidcLogin = vi.fn();

      const container = mount(
        <LoginScreen
          service="af-test"
          oidcEnabled
          localEnabled
          onLocalLogin={onLocalLogin}
          onOidcLogin={onOidcLogin}
        />,
      );

      const ssoButton = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === 'Sign in with SSO',
      );
      click(ssoButton ?? null);
      expect(onOidcLogin).toHaveBeenCalledWith('/projects/42?tab=runs');

      const disclosure = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === 'Local admin sign in',
      );
      click(disclosure ?? null);

      const form = container.querySelector('form');
      expect(form).not.toBeNull();
      act(() => {
        form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onLocalLogin).toHaveBeenCalledWith({
        username: '',
        password: '',
        returnTo: '/projects/42?tab=runs',
      });
    } finally {
      restore();
    }
  });

  it('sanitizes unsafe return_to values to / via safeReturnPath', () => {
    const { restore } = mockWindowLocation('/login', '?return_to=https%3A%2F%2Fevil.example%2Fphish');
    try {
      const onOidcLogin = vi.fn();
      const container = mount(
        <LoginScreen service="af-test" oidcEnabled onOidcLogin={onOidcLogin} />,
      );

      const ssoButton = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === 'Sign in with SSO',
      );
      click(ssoButton ?? null);
      expect(onOidcLogin).toHaveBeenCalledWith('/');
    } finally {
      restore();
    }
  });

  it('reads { local, oidc, bootstrap } from real core-328 handlers, exposes full user fields, keeps onRedirect in ref, and handles refresh/timeouts/loginPath', async () => {
    const {
      createLoginCapabilitiesHandler,
      createSessionInfoHandler,
    } = await import('../../src/auth/routes.js');
    const sessionHandler = createSessionInfoHandler({
      authenticate: async () => ({
        id: 'u-99',
        displayName: 'Grace Hopper',
        role: 'admin',
        tenantId: 'acme',
        authMethod: 'oidc',
      }),
    });
    const capsHandler = createLoginCapabilitiesHandler({
      env: { OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'cid' },
      local: true,
      bootstrap: false,
    });

    let sessionCalls = 0;
    let failNextRefresh = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/capabilities')) {
          return capsHandler(new Request('https://app.example/api/auth/capabilities'));
        }
        sessionCalls += 1;
        if (failNextRefresh) {
          throw new Error('temporary network blip');
        }
        return sessionHandler(new Request('https://app.example/api/auth/session'));
      }),
    );

    let capturedSession: ReturnType<typeof useSession> | undefined;
    function Reader() {
      capturedSession = useSession();
      return <div data-testid="protected">Protected:{capturedSession.user?.id}</div>;
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <AuthGate onRedirect={() => {}}>
          <Reader />
        </AuthGate>,
      );
    });
    await flushAsync();

    expect(container.textContent).toContain('Protected:u-99');
    expect(capturedSession?.user).toEqual({
      id: 'u-99',
      label: 'Grace Hopper',
      role: 'admin',
      tenantId: 'acme',
      authMethod: 'oidc',
    });
    expect(capturedSession?.capabilities).toMatchObject({
      local: true,
      oidc: true,
      bootstrap: false,
      localEnabled: true,
      oidcEnabled: true,
    });
    expect(sessionCalls).toBe(1);

    // Re-render with inline onRedirect -> must NOT re-fetch
    await act(async () => {
      root.render(
        <AuthGate onRedirect={() => {}}>
          <Reader />
        </AuthGate>,
      );
    });
    await flushAsync();
    expect(sessionCalls).toBe(1);

    // Failed refresh keeps children mounted and puts error in useSession()
    failNextRefresh = true;
    await act(async () => {
      await capturedSession?.refresh();
    });
    await flushAsync();
    expect(container.textContent).toContain('Protected:u-99');
    expect(capturedSession?.error).toContain('temporary network blip');

    // Hanging capabilities does not block page; hanging session times out
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/auth/capabilities')) {
          return new Promise<Response>(() => {});
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }),
    );
    const timeoutContainer = mount(
      <AuthGate sessionTimeoutMs={25}>
        <div>Never</div>
      </AuthGate>,
    );
    await new Promise((r) => setTimeout(r, 60));
    await flushAsync();
    expect(timeoutContainer.textContent).toContain('Retry');

    // On loginPath itself -> no redirect
    const { restore } = mockWindowLocation('/login', '');
    try {
      const onRedirect = vi.fn();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ authenticated: false, user: null }), { status: 200 })),
      );
      mount(
        <AuthGate loginPath="/login" onRedirect={onRedirect}>
          <div>App</div>
        </AuthGate>,
      );
      await flushAsync();
      expect(onRedirect).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('flows end-to-end: AuthGate -> LoginScreen -> createOidcHandlers login (return_to) -> callback -> deep path', async () => {
    const { fakeOidcProvider } = await import('../../src/testing/oidc.js');
    const { createOidcClient, createOidcHandlers, createSessionManager } = await import('../../src/auth/index.js');
    const provider = fakeOidcProvider();
    const client = createOidcClient({ ...provider, env: {} });
    const sessions = createSessionManager({ service: 'e2e', secret: 's'.repeat(32) });
    const oidcHandlers = createOidcHandlers({ client, sessions, txSecret: 'tx-secret-e2e' });

    // Step 1: AuthGate redirects /projects/42?tab=runs -> /login?return_to=...
    const { restore } = mockWindowLocation('/projects/42', '?tab=runs');
    let loginRedirectUrl = '';
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/api/auth/capabilities')) {
            return new Response(JSON.stringify({ local: false, oidc: true, bootstrap: false }), { status: 200 });
          }
          return new Response(JSON.stringify({ authenticated: false, user: null }), { status: 200 });
        }),
      );
      mount(
        <AuthGate onRedirect={(url) => { loginRedirectUrl = url; }}>
          <div>Deep</div>
        </AuthGate>,
      );
      await flushAsync();
    } finally {
      restore();
    }
    expect(loginRedirectUrl).toBe('/login?return_to=%2Fprojects%2F42%3Ftab%3Druns');

    // Step 2: LoginScreen reads return_to and triggers OIDC login handler with return_to
    const loginUrl = new URL(loginRedirectUrl, 'https://app.example.test');
    const { restore: restoreLogin } = mockWindowLocation(loginUrl.pathname, loginUrl.search);
    let capturedReturnTo = '';
    try {
      const container = mount(
        <LoginScreen
          service="e2e"
          oidcEnabled
          onOidcLogin={(rt) => { capturedReturnTo = rt; }}
        />,
      );
      const ssoButton = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === 'Sign in with SSO',
      );
      click(ssoButton ?? null);
    } finally {
      restoreLogin();
    }
    expect(capturedReturnTo).toBe('/projects/42?tab=runs');

    // Step 3: OIDC login + callback redirects back to /projects/42?tab=runs
    const oidcLoginRes = await oidcHandlers.login(
      new Request(`https://app.example.test/api/auth/oidc/login?return_to=${encodeURIComponent(capturedReturnTo)}`),
    );
    const authUrl = new URL(oidcLoginRes.headers.get('location')!);
    const txCookie = oidcLoginRes.headers.getSetCookie()[0]!.split(';')[0]!;
    const code = provider.issueCode({
      nonce: authUrl.searchParams.get('nonce')!,
      codeChallenge: authUrl.searchParams.get('code_challenge')!,
      claims: { sub: 'u-deep' },
    });
    const cbRes = await oidcHandlers.callback(
      new Request(
        `https://app.example.test/api/auth/oidc/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`,
        { headers: { cookie: txCookie } },
      ),
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/projects/42?tab=runs');
  });
});
