// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { LoginPage, loginErrorMessage } from '../../src/ui/index.js';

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
  vi.unstubAllGlobals();
});

const button = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent === label)!;

async function submit(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

describe('LoginPage', () => {
  it('maps error codes to messages', () => {
    expect(loginErrorMessage(undefined)).toBeUndefined();
    expect(loginErrorMessage('group_not_allowed')).toMatch(/allowed group/);
    expect(loginErrorMessage(['invalid_state'])).toMatch(/expired/);
    expect(loginErrorMessage('<script>')).toBe('Sign-in failed. Please try again.');
    expect(loginErrorMessage('toString')).toBe('Sign-in failed. Please try again.');
    const el = mount(<LoginPage service="Svc" localEnabled oidcEnabled={false} errorCode="no_role" />);
    expect(el.querySelector('[role="alert"]')!.textContent).toMatch(/assigned role/);
  });

  it('starts OIDC at the login route with the return path', () => {
    const onNavigate = vi.fn();
    const el = mount(
      <LoginPage service="Svc" localEnabled={false} oidcEnabled returnTo="/settings" onNavigate={onNavigate} />,
    );
    act(() => button(el, 'Sign in with SSO').click());
    expect(onNavigate).toHaveBeenCalledWith('/api/auth/oidc/login?return_to=%2Fsettings');
  });

  it('posts local credentials and navigates to the return path', async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const onNavigate = vi.fn();
    const el = mount(<LoginPage service="Svc" localEnabled oidcEnabled={false} returnTo="/a" onNavigate={onNavigate} />);
    await submit(el);
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/login', expect.objectContaining({ method: 'POST' }));
    expect(onNavigate).toHaveBeenCalledWith('/a');
  });

  it('shows the server message when local sign-in fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ message: 'Bad credentials' }, { status: 401 })));
    const onNavigate = vi.fn();
    const el = mount(<LoginPage service="Svc" localEnabled oidcEnabled={false} onNavigate={onNavigate} />);
    await submit(el);
    expect(el.querySelector('[role="alert"]')!.textContent).toBe('Bad credentials');
    expect(onNavigate).not.toHaveBeenCalled();
  });
});
