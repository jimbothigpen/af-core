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
});
